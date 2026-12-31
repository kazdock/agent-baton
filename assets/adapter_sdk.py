"""Optional Python SDK for v1 desktop packages. Executed inside the adapter process."""

import argparse
import contextlib
import dataclasses
import hashlib
import json
import os
import re
from pathlib import Path
from typing import Optional
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import uuid


from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import cache
from urllib.parse import urlsplit


from baton_common import Adapter, NATIVE, REVIEW_PROMPT_PREFIX, parse_timestamp_ms
from providers import REGISTRY
import external
import diagnostics
from external import BatonError, ComposerOccupied, DeliveryUnknown, SnapshotChanged, TargetWindowChanged

HOME = Path.home()
native_trace = ContextVar("native_trace", default=None)


@dataclass(frozen=True)
class Session:
    provider: str
    id: str
    title: str
    cwd: str
    log: Optional[Path] = None
    origin_cwd: str = ""


def read_jsonl(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if line.endswith("\n"):
                record = json.loads(line)
                if not isinstance(record, dict):
                    raise ValueError("会話ログの行がオブジェクトではありません。")
                yield record


def text_blocks(blocks):
    if isinstance(blocks, str):
        return blocks
    return "\n".join(b["text"] for b in blocks if b.get("type", "").lower() == "text")


@dataclasses.dataclass(frozen=True)
class LogReader:
    # Resolve the log once, outside the receipt write transaction.
    owner: "LogAdapter"
    path: Path

    def revision(self):
        st = self.path.stat()
        fingerprint = [str(self.path), st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns]
        return hashlib.sha256(json.dumps(fingerprint).encode()).hexdigest()

    def messages(self):
        return self.owner.extract(read_jsonl(self.path))

    def inspect(self):
        try:
            mtime_ms = self.path.stat().st_mtime_ns // 1_000_000
        except OSError:
            mtime_ms = None
        info = self.owner.inspect_rows(read_jsonl(self.path))
        if info["last_event_ms"] is None:
            info["last_event_ms"] = mtime_ms
        info["completeness"] = "full"
        return info


class LogAdapter(Adapter):
    """Helpers for packages backed by desktop logs and the shared AX binary."""

    def message_detail(self, text):
        return {}

    def prepare_delivery(self, sid, cwd, **options):
        return prepare_native_target(self.provider, sid, cwd, **options)

    def foreground(self, pid):
        return native("current", self.provider) if pid is None else native("current", self.provider, str(pid), timeout=2.5)

    def focused_target(self, sid):
        return sid if native("current", self.provider, probe=True) == sid else None

    def paste(self, action, token, extra, payload):
        return native(action, self.provider, token, *extra, body=payload)

    @property
    def bundle(self):
        return REGISTRY[self.provider]["bundleIds"][0]

    def validate(self, value):
        name = value.removeprefix(self.id_prefix)
        if value != self.id_prefix + str(uuid.UUID(name)):
            raise BatonError("会話 ID の形式が不正です。")
        return value

    def archive_desktop(self, sid):
        archived, title = self.archive_state(sid)
        if archived:
            return "alreadyArchived"
        # Keep the foreground app and physical input counters across helper calls.
        context = native("archive-open", self.provider, self.open_url + sid, body=title, timeout=3)
        expected = self.archive_identity(sid)
        already, current_title = self.archive_state(sid)
        if not already and title != current_title:
            raise BatonError("会話名が変更されたため、アーカイブを中止しました。")
        if not already:
            native("archive", self.provider, expected, body=context, timeout=9 if self.provider == "Claude" else 5)
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                with contextlib.suppress(*READ_ERRORS):
                    if self.archive_state(sid)[0]:
                        break
                time.sleep(0.15)
            else:
                raise BatonError(f"{self.provider} でアーカイブを確認できません。追加の確認画面や会話の状態を確認してください。")
        with contextlib.suppress(*READ_ERRORS):
            native("archive-return", self.provider, body=context, timeout=1)
        return "alreadyArchived" if already else "archived"

    def deep_link(self, sid):
        subprocess.run(["/usr/bin/open", "-b", self.bundle, self.open_url + sid], check=True, timeout=15)

    def log_path(self, sid, hint=None):
        return hint if hint is not None else session(self.provider, sid).log

    def reader(self, sid, hint=None):
        return LogReader(self, self.log_path(sid, hint))


def valid_id(provider, value):
    return adapter(provider).validate(value)


def session(provider, value):
    return adapter(provider).lookup(valid_id(provider, value))


def ax_inspect(bundle_id, *, pid=None, max_depth=8, redact=True):
    """Return a bounded AX snapshot. The caller interprets conversation identity."""
    args = [NATIVE, "ax-inspect", "--bundle-id", bundle_id, "--max-depth", str(max_depth)]
    if pid is not None:
        args.extend(["--pid", str(pid)])
    if redact:
        args.append("--redact")
    return json.loads(subprocess.check_output(args, timeout=15))


def ax_paste(bundle_id, pid, window_id, path, body, previous=()):
    """Return None on a verified field match, or the v1 error code. Recheck conversation ID separately."""
    args = [NATIVE, "ax-paste", "--bundle-id", bundle_id, "--pid", str(pid),
            "--window-id", str(window_id), "--path", path]
    draft = json.dumps(dict(body=body, previous=list(previous), format="plain"))
    result = subprocess.run(args, input=draft, text=True, capture_output=True)
    if result.returncode == 0:
        return None
    if result.stderr.strip() == "permission_denied":
        return "permission_denied"
    return {2: "paste_unverified", 3: "composer_occupied", 4: "target_changed",
            5: "harness_mismatch"}.get(result.returncode, "unavailable")


def native(*args, body=None, timeout=None, probe=False):
    if args[0] == "select":
        timeout = 65
    try:
        proc = subprocess.run(
            [str(NATIVE), *args], input=body or "", text=True, capture_output=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        if args[0] == "select":
            raise BatonError("会話の選択がタイムアウトしました。") from exc
        raise BatonError("デスクトップ操作がタイムアウトしました。") from exc
    trace = native_trace.get()
    if trace is not None and not probe:
        trace["exit"] = proc.returncode
        if proc.stderr.startswith("BATON_PASTE "):
            line, _, proc.stderr = proc.stderr.partition("\n")
            with contextlib.suppress(ValueError):
                trace.update(json.loads(line.removeprefix("BATON_PASTE ")))
    return native_result(args, proc, probe=probe)


def native_result(args, proc, *, probe=False):
    operation, provider = args[:2]
    feature = {"select": "open_session", "current": "foreground", "board-current": "foreground",
               "focus-snapshot": "open_session", "snapshot": "foreground", "paste": "composer_paste", "resume": "composer_paste",
               "new": "new_session", "archive": "archive"}.get(operation)
    if operation in ("ready", "ready-existing", "ready-now"):
        feature = "new_session" if args[2].startswith("new:") else "open_session"
    if feature and proc.returncode in (2, 5) and proc.stderr.strip():
        try:
            raw = json.loads(proc.stderr)["diagnostic"]
            message = raw["message"]
        except (ValueError, KeyError, TypeError):
            if proc.returncode == 5:
                raise BatonError(f"{provider} の画面構造を確認できません。")
        else:
            if proc.returncode == 2:
                error = DeliveryUnknown(message + adapter(provider).paste_hint)
            else:
                error = BatonError(message)
                error.mismatch_stage = raw.get("stage")
            if probe:
                error.raw_diagnostic = raw
            else:
                error.diagnostic = diagnostics.record(provider, feature, operation, raw)
            raise error
    if proc.returncode < 0 or proc.returncode == 2:
        raise DeliveryUnknown(adapter(provider).paste_error)
    if proc.returncode == 6 and operation in ("paste", "resume"):
        raise SnapshotChanged(f"貼り付け前に {provider} の会話表示が変わりました。")
    if proc.returncode == 4:
        raise TargetWindowChanged(f"{provider} の対象ウィンドウからフォーカスが移動しました。")
    if proc.returncode == 3:
        raise ComposerOccupied("入力欄には別の下書きがあります。")
    if proc.returncode:
        raise BatonError(proc.stderr.strip() or "デスクトップ操作に失敗しました。")
    if feature and not probe:
        diagnostics.resolved(provider, feature)
    return proc.stdout.strip()


def verify(provider, sid):
    return adapter(provider).verify(sid)


def open_chat(provider, sid):
    adapter(provider).open(valid_id(provider, sid))


def prepare_native_target(destination, sid, cwd, *, project=None, existing_only=False, refocus=False):
    target = adapter(destination)
    if sid:
        # Routing an already open chat through a deep link can remount its editor.
        # The native paste focuses and verifies the selected window again.
        try:
            token = adapter(destination).focused_target(sid)
            if token is not None:
                return token, []
        except (BatonError, OSError, ValueError):
            pass
        open_chat(destination, sid)
        return verify(destination, sid), []
    cwd, extra, params = target.new_target(cwd, project)
    token = "new:" + cwd
    try:
        window = native("ready-existing" if refocus else "ready-now", destination, token, *extra)
        if destination in ("Antigravity", "Claude"):
            extra.extend(window.splitlines())
        return token, extra
    except TargetWindowChanged:
        raise
    except BatonError as error:
        if existing_only:
            if getattr(error, "diagnostic", None):
                raise
            raise BatonError(
                "初回の送信先をまだ特定できません。元の下書きを表示するか、転送履歴から貼り直してください。"
            ) from None
    target.start(cwd, token, extra, params)
    timing = native("ready", destination, token, *extra)
    if destination == "Claude" and timing.startswith("started="):
        extra.append(timing)
    return token, extra


def is_review_prompt(prompt):
    return (prompt or "").lstrip().startswith(REVIEW_PROMPT_PREFIX)


def starts_with_review_prompt(target, parse):
    try:
        with contextlib.closing(read_jsonl(target.log)) as rows:
            first_prompt = next((text for role, text in parse(rows) if role == "user"), "")
            return is_review_prompt(first_prompt)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Keep the candidate when the first user message cannot be verified.
        return False


def verify_new_composer_guard(destination, token, extra):
    if not isinstance(token, str) or not token.startswith("new:"):
        raise BatonError("新規会話の入力欄を確認できないため、誤貼り付け防止のため中断しました。")
    guard_extra = extra[:1] + extra[2:] if adapter(destination).window_guard else extra
    result = native("ready-now", destination, token, *guard_extra)
    if adapter(destination).window_guard and len(extra) >= 2 and result and result.splitlines()[0] != extra[1]:
        raise TargetWindowChanged(f"{destination} の対象ウィンドウからフォーカスが移動しました。")


READ_ERRORS = (OSError, ValueError, sqlite3.Error, KeyError, TypeError, BatonError)
TAIL_BYTES = 256 * 1024


def repository_name(remote):
    if "://" in remote:
        try:
            parsed = urlsplit(remote)
        except ValueError:
            return None
        if parsed.scheme not in {"https", "http", "ssh", "git"}:
            return None
        host, path = parsed.hostname, parsed.path
    else:
        match = re.fullmatch(r"(?:(?:[^@]+)@)?([^:/]+):(.+)", remote)
        if not match:
            return None
        host, path = match.groups()
    path = path.strip("/").removesuffix(".git")
    if not host or not re.fullmatch(r"[a-zA-Z0-9.-]+", host):
        return None
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)+", path):
        return None
    return path if host.lower() == "github.com" else f"{host}/{path}"


@dataclass
class ArchiveListing:
    endpoint_key: tuple
    metadata: dict
    expires: float = field(default_factory=lambda: time.monotonic() + 60)
    checked_absent: set = field(default_factory=set)


class WorkerState:
    def __init__(self):
        self.read_status = threading.local()
        self.files = {}
        self.seen = set()
        self.last_completed_at = time.monotonic()
        self.git = {}
        self.account = None
        self.call = None
        self.identity_stamp = None
        self.account_expires = 0
        self.live_listing = None
        self.ag_archived = None
        self.ag_approval_start = 0
        self.archive_retry_at = {}

    def file(self, kind, path, read, extra=None):
        key = kind, path
        self.seen.add(key)
        try:
            signature = fingerprint(path), extra
        except OSError:
            self.files.pop(key, None)
            return read()
        item = self.files.get(key)
        if item and item[0] == signature:
            return item[1]
        self.files.pop(key, None)
        for _ in range(2):
            self.read_status.failed = False
            value = read()
            if self.read_status.failed:
                return value
            try:
                after = fingerprint(path), extra
            except OSError:
                return value
            if after == signature:
                self.files[key] = signature, value
                return value
            signature = after
        # The latest read remains usable during an append, but cannot be cached.
        return value

    def finish(self):
        for key in self.files.keys() - self.seen:
            del self.files[key]
        self.seen.clear()
        self.last_completed_at = time.monotonic()
        now = time.monotonic()
        self.git = {k: v for k, v in self.git.items() if v[0] > now}
        self.archive_retry_at = {key: due for key, due in self.archive_retry_at.items() if due > now}

    def reset_account(self):
        if self.account is not None:
            self.account.__exit__(None, None, None)
            self.account = None
        self.call = None
        self.identity_stamp = None
        self.account_expires = 0


worker = None


def fingerprint(path):
    st = os.stat(path)
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def git_folder_value(folder, *args):
    key = folder, args
    now = time.monotonic()
    # A single config mtime misses shared worktree settings and included files.
    cached = worker.git.get(key) if worker else None
    if cached and now < cached[0]:
        return cached[1]
    if worker is None:
        return single_git_value(folder, *args)
    value, ttl = lookup_git(folder, *args)
    if ttl:
        worker.git[key] = now + ttl, value
    return value


@cache
def single_git_value(folder, *args):
    return lookup_git(folder, *args)[0]


def lookup_git(folder, *args):
    if not Path(folder).is_absolute():
        return None, 10
    try:
        mode = os.stat(folder).st_mode
    except (FileNotFoundError, NotADirectoryError):
        return None, 10
    except OSError:
        return None, 0
    value = None
    if stat.S_ISDIR(mode):
        try:
            result = subprocess.run(
                ["/usr/bin/git", "-C", folder, *args], capture_output=True, text=True,
                timeout=2, env={**os.environ, "LC_ALL": "C"},
            )
        except (OSError, ValueError, subprocess.SubprocessError):
            return None, 0
        if result.returncode == 0:
            value = result.stdout.strip() or None
        elif not ("not a git repository" in result.stderr or "No such remote" in result.stderr):
            return None, 0
    return value, 30 if value else 10


def folder_repository(folder):
    remote = git_folder_value(folder, "remote", "get-url", "origin")
    return repository_name(remote) if remote else None


def side_entry(sid, updated):
    return dict(id=sid, updatedAtMs=parse_timestamp_ms(updated), status="unknown",
                statusSource=None, lastTurn=None, lastTurnSource=None)


def include_log_activity(row, log):
    try:
        mtime = Path(log).stat().st_mtime_ns // 1_000_000
    except OSError:
        return
    row["updatedAtMs"] = max(row["updatedAtMs"] or 0, mtime)


def entry(sid, title, folders, updated, archived, *, project_id=None, project_name=None):
    repositories = list(dict.fromkeys(filter(None, map(folder_repository, folders))))
    local_repo = None
    if not repositories:
        for folder in folders:
            local_repo = git_folder_value(folder, "rev-parse", "--path-format=absolute", "--git-common-dir")
            if local_repo:
                break
    return dict(
        id=sid, title=title or None, projectId=project_id or None,
        projectName=project_name or None, folders=folders,
        repositories=repositories, localGitDir=local_repo,
        updatedAtMs=parse_timestamp_ms(updated), requestAtMs=None, archived=archived,
        status="unknown", statusSource=None, rawStatus=None, lastTurn=None, lastTurnSource=None,
        unread=None, unreadSource=None, pinned=None,
    )


def side_finished_at(provider, log, finished):
    # Session metadata can change when a chat is reopened. Use the terminal event itself.
    def read():
        for event in log_tail(log, since=0):
            timestamp = finished(event)
            if timestamp is not None:
                return timestamp
        return None
    return worker.file("side-finish-" + provider, Path(log), read) if worker else read()


def attach_sides(sessions, sides):
    parents = {row["id"]: row for row in sessions if not row["archived"]}
    ancestry = {side["id"]: parent for parent, side in sides}
    fields = ("id", "snapshot", "readReceipt", "liveQuestion", "alsoWaitingForUser", "sideTabKey", "finishedAtMs", "unread", "unreadSource", "status", "statusSource", "lastTurn",
              "lastTurnSource", "updatedAtMs", "requestAtMs", "subagentActivityAtMs")
    for parent, side in sides:
        seen = {side["id"]}
        while parent in ancestry and parent not in seen:
            seen.add(parent)
            parent = ancestry[parent]
        if parent in parents:
            parents[parent].setdefault("sideSessions", []).append({k: side[k] for k in fields if k in side})


def set_status(row, status, source, raw_status):
    row.update(status=status, statusSource=source, rawStatus=raw_status)


def log_tail(path, *, since=None, stream=None, end=None):
    """Read complete JSONL records backwards, stopping at a known record boundary if supplied."""
    try:
        with (Path(path).open("rb") if stream is None else nullcontext(stream)) as stream:
            if end is None:
                end = stream.seek(0, os.SEEK_END)
            start = max(0, end - TAIL_BYTES) if since is None else since
            if not 0 <= start <= end:
                start = 0
            fragments = []
            complete = False
            while end > start:
                size = min(TAIL_BYTES, end - start)
                end -= size
                stream.seek(end)
                lines = stream.read(size).split(b"\n")
                for line in reversed(lines[1:]):
                    if complete:
                        record = line + b"".join(reversed(fragments))
                        try:
                            row = json.loads(record)
                        except ValueError:
                            pass
                        else:
                            if isinstance(row, dict):
                                yield row
                    fragments.clear()
                    complete = True
                if complete:
                    fragments.append(lines[0])
            if complete and (start == 0 or since is not None):
                row = json.loads(b"".join(reversed(fragments)))
                if isinstance(row, dict):
                    yield row
    except OSError:
        if worker:
            worker.read_status.failed = True
    except ValueError:
        return


class UnexpectedShape(ValueError):
    def __init__(self, stage, message, expected, value, known_keys=()):
        observed = {"type": type(value).__name__}
        if isinstance(value, dict):
            observed.update(keyCount=len(value), knownKeys=sorted(set(known_keys).intersection(value)))
        self.raw = dict(stage=stage, message=message, expected=expected, observed=observed)
        super().__init__(message)


class InventoryAdapter:
    """Per-refresh state. Group reconciliation may run concurrently with unread enrichment."""

    ambiguous_titles = False
    foreground_id = None
    sidebar = False
    provisional = False

    def __init__(self, args, deadline, paths):
        self.args = args
        self.deadline = deadline
        self.paths = paths
        self.offlist = {}

    def live_check(self, warnings, running):
        return dict(status="unsupported")

    def observe_visible(self, ids):
        pass

    @staticmethod
    def sidebar_rows(result, states):
        return states


def update_sidebar_diagnostic(provider, result, snapshot):
    observation = snapshot.get("observation")
    states = snapshot["states"]
    raw = snapshot.get("diagnostic") if observation == "unrecognized" else None
    relevant = states
    if observation == "ok":
        relevant = inventory_type.sidebar_rows(result, states)
        samples = snapshot.get("rowDiagnostics", {})
        for sid, value in relevant.items():
            if sid in samples and value is None:
                raw = samples[sid]
                break
    if raw and snapshot.get("complete", True):
        diagnostics.record(provider, "sidebar_unread", "sidebar-read-states", raw)
    elif observation == "ok" and snapshot.get("complete", True):
        # A visible container verifies its contract even when every row is off screen.
        diagnostics.resolved(provider, "sidebar_unread", provider.lower() + ".sidebar_container")
        # Claude reports ambiguous titles as null even after recognizing other rows.
        recognized = (isinstance(value, bool) for value in relevant.values())
        if relevant and (any(recognized) if inventory_type.ambiguous_titles else all(recognized)):
            diagnostics.resolved(provider, "sidebar_unread", provider.lower() + ".sidebar_row")


def read_sidebar_unread(provider, deadline):
    try:
        timeout = min(2, deadline - time.monotonic())
        if timeout <= 0:
            raise ValueError("No time left for sidebar read state")
        states = json.loads(native("sidebar-read-states", provider, str(time.time() + timeout), timeout=timeout))
        if not isinstance(states, dict) or ("states" in states and not isinstance(states["states"], dict)):
            raise ValueError("Invalid sidebar snapshot")
        return states
    except READ_ERRORS:
        return None


def require_columns(db, provider, table, columns, required):
    stage = provider.lower() + "." + table
    missing = required - columns
    if missing:
        diagnostics.record(provider, "local_store", "inventory", dict(stage=stage,
            message=f"{provider} の {table} から必要な項目を読み取れませんでした。",
            expected=sorted(required), observed=dict(present=sorted(required & columns), missing=sorted(missing),
                                                    columnCount=len(columns))))
        raise sqlite3.OperationalError("missing required columns")
    diagnostics.resolved(provider, "local_store", stage)


def adapter(provider):
    if provider != target.provider:
        raise BatonError("Unexpected provider")
    return target


def metadata(chat, archived=False):
    updated = None
    if chat.log:
        with contextlib.suppress(OSError):
            updated = chat.log.stat().st_mtime_ns // 1000000
    return dict(id=chat.id, title=chat.title or chat.id, cwd=chat.cwd or None, updatedAtMs=updated,
                originCwd=chat.origin_cwd, archived=archived)


def listing(params):
    global inventory, sidebar, column
    archived = params.get("includeArchived", False)
    args = argparse.Namespace(include_archived=archived, baton=params.get("groups", False),
                              codex_socket=params.get("socket"))
    if worker:
        worker.finish()
        if params.get("fresh"):
            worker.live_listing = None
        if params.get("fresh") or (params.get("awayMs") or 0) >= 30000:
            worker.ag_archived = None
            worker.archive_retry_at.clear()
        if (params.get("awayMs") or 0) >= 15000:
            worker.reset_account()
    inventory = inventory_type(args, time.monotonic() + 17, {})
    # A plain listing (including a phone refresh) must never read the Mac UI.
    sidebar = None
    if inventory.sidebar and params.get("prefetchUnread"):
        sidebar = pool.submit(read_sidebar_unread, target.provider, inventory.deadline)
    rows, warnings = inventory.load(archived)
    inventory.observe_visible(row["id"] for row in rows)
    column = dict(sessions=rows, warnings=warnings, elapsedMs=0)
    return dict(sessions=[dict(row, title=row["title"] or row["id"], archived=bool(row["archived"]),
                               archiveUnknown=row["archived"] is None, untitled=not row["title"]) for row in rows],
                completeness="partial", warnings=warnings, provisional=inventory.provisional and
                (not worker or worker.account is None))


def unread(params):
    if column is None:
        listing({})
    snapshot = None
    if inventory.sidebar:
        snapshot = sidebar.result() if sidebar else read_sidebar_unread(target.provider, inventory.deadline)
    if snapshot is not None and "states" not in snapshot:
        snapshot = dict(observation="ok", states=snapshot)
    inventory.foreground_id = snapshot.get("foregroundId") if snapshot else None
    inventory.unread(column, snapshot["states"] if snapshot else None)
    if snapshot:
        update_sidebar_diagnostic(target.provider, column, snapshot)
    ids = set(params["ids"])
    rows = [row for row in column["sessions"] if row["id"] in ids]
    return dict(states={row["id"]: row["unread"] for row in rows},
                details={row["id"]: {k: row[k] for k in ("unreadSource", "sideSessions") if k in row}
                         for row in rows}, warnings=column["warnings"])


# Isolate malformed harness data at each diagnostic boundary without changing
# error handling for ordinary board and transfer requests.
DIAGNOSTIC_ERRORS = (*READ_ERRORS, external.ProtocolError, subprocess.SubprocessError,
                     AttributeError, IndexError, OverflowError, RecursionError)


class HistoryChanged(BatonError):
    """The log grew while we were reading it."""


def diagnose_history(rows):
    # Prefer idle conversations. Do not ship history back through the diagnostic channel.
    def priority(row):
        finished = row["status"] == "idle" or row.get("lastTurn") == "completed"
        return not finished, -(row["updatedAtMs"] or 0)

    candidates = sorted(rows, key=priority)
    if not candidates:
        return dict(status="unknown", reason="empty")
    # A readable sample supersedes incomplete or changing candidates, but
    # a real read failure must remain visible even if a later sample works.
    failed = False
    sample = None
    for index, row in enumerate(candidates[:3], 1):
        params = {"id": row["id"]}
        try:
            info = dispatch("read_messages", params)
            external.validate("read_messages", params, info)
            sample = {role: sum(m["role"] == role and bool(m["text"].strip()) for m in info["messages"])
                      for role in ("user", "assistant")}
            if all(sample.values()):
                break
        except HistoryChanged:
            continue
        except DIAGNOSTIC_ERRORS:
            failed = True
    if failed:
        return dict(status="warn", reason="unavailable", attempts=index, **(sample or {}))
    if sample is None:
        return dict(status="unknown", reason="changed", attempts=index)
    if not all(sample.values()):
        return dict(status="warn", reason="sample", attempts=index, **sample)
    return dict(status="pass", attempts=index, **sample)


def diagnose_unread(rows):
    snapshot = read_sidebar_unread(target.provider, inventory.deadline) if inventory.sidebar else None
    states = snapshot.get("states", snapshot) if snapshot else {}
    before = len(column["warnings"])
    inventory.unread(column, states if snapshot else None)
    known = sum(isinstance(row.get("unread"), bool) for row in rows)
    counts = dict(total=len(rows), known=known)
    if inventory.sidebar:
        counts["rows"] = len(states)
        if snapshot and snapshot.get("observation") == "unrecognized" and snapshot.get("complete", True):
            return dict(status="warn", reason="missing", **counts)
        if not states:
            return dict(status="unknown", reason="sidebar", **counts)
        if not known and not inventory.sidebar_rows(column, states):
            return dict(status="unknown", reason="sidebar", **counts)
    if not rows:
        return dict(status="unknown", reason="empty", **counts)
    if len(column["warnings"]) > before:
        return dict(status="warn", reason="fallback", **counts)
    if not known:
        return dict(status="warn", reason="missing", **counts)
    return dict(status="pass", **counts)


def diagnose():
    checks = {}
    ax = pool.submit(native, "diagnose", target.provider, timeout=5, probe=True)
    warnings = None
    try:
        listing_result = listing({})
        external.validate("list_sessions", {}, listing_result)
    except DIAGNOSTIC_ERRORS:
        checks["list_sessions"] = dict(status="fail", reason="unavailable")
        rows = []
    else:
        rows = column["sessions"]
        warnings = list(column["warnings"])
        labels = REGISTRY[target.provider].get("warnings", {})
        visible = [w for w in warnings if labels.get(w.partition(":")[0], True) is not None]
        statuses = {"idle", "running", "cancelling", "waiting_for_user", "waiting_for_approval", "stopped", "error"}
        turns = {"completed", "unfinished", "waiting_for_user", "interrupted", "failed"}
        known = sum(row["status"] in statuses or row.get("lastTurn") in turns for row in rows)
        checks["status"] = dict(status="pass" if known else "warn" if rows else "unknown",
                                known=known, total=len(rows))
        checks["list_sessions"] = dict(status="warn" if visible else "pass" if rows else "unknown",
                                       total=len(rows), warnings=len(visible))
        if not rows:
            checks["list_sessions"]["reason"] = "empty"
        try:
            checks["unread"] = diagnose_unread(rows)
        except DIAGNOSTIC_ERRORS:
            checks["unread"] = dict(status="warn", reason="unavailable")
        checks["read_messages"] = diagnose_history(rows)
    try:
        view = json.loads(ax.result())
        external.require(isinstance(view, dict) and view.get("state") in ("permission", "inactive", "window"))
    except DIAGNOSTIC_ERRORS as exc:
        view = dict(state="timeout" if isinstance(exc.__cause__, subprocess.TimeoutExpired) else "unavailable")
    if warnings is not None:
        checks["live"] = inventory.live_check(warnings, view.get("running"))
        if REGISTRY[target.provider].get("archiveUnknownWarning") in warnings:
            checks["list_sessions"]["reason"] = "fallback"
    checks.update(diagnose_window(view, rows))
    return dict(checks=checks)


def diagnose_window(view, rows):
    state = view["state"]
    if state != "window":
        status = "unknown" if state in ("inactive", "permission") else "warn"
        return {key: dict(status=status if key == "window" else "unknown", reason=state)
                for key in ("window", "current", "composer")}
    sid = view.get("id")
    if view.get("snapshot"):
        with contextlib.suppress(*DIAGNOSTIC_ERRORS):
            sid = target.captured_id(view["snapshot"], False)
    current = dict(status="unknown", reason="conversation")
    if view.get("missingChrome"):
        current = dict(status="warn", reason="missing")
    elif sid and rows:
        current = (dict(status="pass") if any(row["id"] == sid for row in rows)
                   else dict(status="warn", reason="mismatch"))
    elif view.get("snapshot") and not sid:
        current = dict(status="warn", reason="mismatch")
    if view.get("composer"):
        composer = dict(status="pass")
    elif sid or view.get("snapshot"):
        composer = dict(status="warn", reason="missing")
    else:
        composer = dict(status="unknown", reason="conversation")
    return dict(window=dict(status="pass"), current=current, composer=composer)


def dispatch(op, p):
    if op == "diagnose":
        token = diagnostics.read_only.set(True)
        try:
            return diagnose()
        finally:
            diagnostics.read_only.reset(token)
    sid = target.validate(p["id"]) if "id" in p else None
    if op == "list_sessions":
        return listing(p)
    if op == "unread":
        return unread(p)
    if op == "resolve_many":
        ids = [target.validate(k) for k in p["ids"]]
        rows = inventory.resolve(ids) if inventory and p.get("board") else target.resolve_offlist(ids)
        return dict(entries={k: v for (_, k), v in rows.items()})
    if op == "linked_title":
        return dict(id=sid, title=inventory_type.linked_title(sid, p.get("confirmed", [])))
    if op == "recent_sessions":
        return dict(sessions=[metadata(chat) for chat in target.recent()])
    if op == "receipt_candidates":
        scope = dict(cwd=p["cwd"], target_cwd=p.get("targetCwd"))
        ids = (target.broad_candidates(scope, p["since"], p["limit"]) if "limit" in p
               else target.candidates(scope, p["packet"], p["since"]))
        return dict(ids=ids)
    if op == "project_workspace":
        cwd, project = target.project_workspace(p["cwd"])
        return dict(cwd=cwd, project=project)
    if op == "resolve_session":
        if p.get("recent"):
            active = set()
            chat = target.load_recent(sid, active)
            if not chat:
                raise external.SessionNotFound("対象外の会話です。")
            return dict(metadata(chat), confirmed=sid in active)
        return metadata(target.lookup(sid), False if p.get("lookupOnly") else target.is_archived(sid))
    if op in ("read_messages", "revision"):
        reader = target.reader(sid, inventory.paths.get((target.provider, sid)) if inventory else None)
        version = reader.revision()
        if op == "revision":
            return dict(id=sid, revision=version)
        info = reader.inspect()
        if version != reader.revision():
            raise HistoryChanged("読み取り中に会話が更新されました。")
        return dict(id=sid, revision=version, completeness="full", updatedAtMs=info["last_event_ms"],
                    activeSinceMs=info.get("active_since_ms"), inProgress=info["in_progress"],
                    cacheMiss=info.get("cache_miss", True),
                    messages=[dict(role=role, text=text, timestampMs=info["times"][index],
                                   abbreviated=isinstance(text, Abbreviated),
                                   **(target.message_detail(text) if role == "user" else {}))
                              for index, (role, text) in enumerate(info["messages"])])
    if op == "foreground_session":
        if p.get("board"):
            capture = REGISTRY[target.provider]["desktopCapture"]
            if capture == "board-current" and p.get("sessionOnly"):
                capture = "current"
            if "capture" in p:
                raw = p["capture"]
                if raw["operation"] != capture:
                    raise BatonError("前面情報の取得方法が一致しません。")
                args = [capture, target.provider]
                raw = native_result(args, subprocess.CompletedProcess(args, raw["status"], raw["out"], raw["err"]))
            else:
                raw = native(capture, target.provider, str(p["pid"]), timeout=2.5)
            if capture == "board-current":
                return json.loads(raw)
            return dict(id=target.captured_id(raw, p.get("sessionOnly")))
        return dict(id=target.foreground(p.get("pid")))
    if op == "open_session":
        board = p.get("board") is True
        reached = target.open(sid, board=board, title=p.get("title"))
        if not board:
            target.verify(sid)
        elif reached is False:
            return dict(id=sid, launched=True, verified=False)
    elif op in ("prepare_composer", "new_session"):
        token, extra = target.prepare_delivery(sid, p["cwd"], project=p.get("project"),
                                                existing_only=p.get("existingOnly"), refocus=p.get("refocus"))
        return dict(id=sid, token=token, extra=extra)
    elif op == "check_composer":
        verify_new_composer_guard(target.provider, p["token"], p["extra"])
    elif op == "recover_composer":
        token, visible = target.recover_paste(sid, p)
        return dict(id=sid, token=token, extra=[], visible=visible)
    elif op == "paste":
        token, extra = p.get("token"), p.get("extra", [])
        if "token" not in p:
            # A standalone probe has no prepared delivery. Never navigate to
            # another conversation here. Codex needs the visible snapshot token.
            token = target.focused_target(sid) if sid else None
            if not token:
                raise TargetWindowChanged("検証対象の会話を表示してください。")
        resume = p.get("previous") or p.get("retry")
        payload = json.dumps({k: p[k] for k in ("body","previous","retry")}, ensure_ascii=False) if resume else p["body"]
        outcome = target.paste("resume" if resume else "paste", token, extra, payload)
        if outcome.startswith("{"):
            identity = json.loads(outcome)
            outcome = json.dumps(dict(status=identity["status"], session=target.pasted_session(identity)))
        return dict(id=sid, verified=True, outcome=outcome)
    elif op == "archive" and archive:
        return dict(id=sid, verified=True, status=archive(sid))
    else:
        raise BatonError("unsupported")
    return dict(id=sid, verified=True)


class Abbreviated(str):
    """An explicitly marked prefix in an otherwise complete event stream."""


@cache
def english_messages():
    # The CLI and the packaged SDK use the same messages as the webviews.
    path = Path(__file__).resolve().parents[1] / "shared" / "backend-en.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def serve(implementation, loader, archive_action=None):
    global worker, inventory_type, target, inventory, column, pool, archive
    inventory_type, target, archive = loader, implementation, archive_action
    inventory = column = None
    persistent = "--worker" in sys.argv
    worker = WorkerState() if persistent else None
    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            for line in sys.stdin if persistent else [sys.stdin.read()]:
                request = json.loads(line)
                trace = {}
                native_trace.set(trace if request["operation"] in (
                    "prepare_composer", "new_session", "check_composer", "recover_composer", "paste"
                ) else None)
                try:
                    if request["protocolVersion"] != 1 or request["operation"] not in REGISTRY[target.provider]["capabilities"]:
                        response = dict(error="unsupported")
                    else:
                        response = dict(result=dispatch(request["operation"], request["params"]))
                except (*READ_ERRORS, subprocess.SubprocessError) as exc:
                    code = ("not_found" if isinstance(exc, external.SessionNotFound) else
                            "composer_occupied" if isinstance(exc, ComposerOccupied) else
                            "target_changed" if isinstance(exc, (SnapshotChanged, TargetWindowChanged)) else
                            "paste_unverified" if isinstance(exc, DeliveryUnknown) else "unavailable")
                    response = dict(error=code, message=str(exc) if isinstance(exc, BatonError) else type(exc).__name__,
                                    diagnostic=getattr(exc, "diagnostic", None))
                    if os.environ.get("BATON_LANGUAGE") == "en":
                        messages = english_messages()
                        response["message"] = messages.get(response["message"], response["message"])
                    if isinstance(exc, TargetWindowChanged):
                        response["windowChanged"] = True
                    if getattr(exc, "mismatch_stage", None):
                        trace["mismatchStage"] = exc.mismatch_stage
                if trace:
                    response["pasteTrace"] = trace
                print(json.dumps(dict(protocolVersion=1, **response), ensure_ascii=False), flush=True)
        finally:
            if worker:
                worker.reset_account()
