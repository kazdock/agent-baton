"""Read the local session inventory without opening or resuming conversations."""

import argparse
import copy
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack, closing
from functools import cache
import json
import os
from pathlib import Path
import re
import select
import sys
import sqlite3
import stat
import subprocess
import threading
import time
from urllib.parse import urlsplit


import diagnostics
import external
import baton

READ_ERRORS = (OSError, ValueError, sqlite3.Error, KeyError, TypeError, baton.BatonError)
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


def git_folder_value(folder, *args):
    key = folder, args
    now = time.monotonic()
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
        updatedAtMs=baton.parse_timestamp_ms(updated), requestAtMs=None, archived=archived,
        status="unknown", statusSource=None, rawStatus=None, lastTurn=None, lastTurnSource=None,
        unread=None, unreadSource=None, pinned=None,
    )


def load_provider(load, archived):
    start = time.monotonic()
    try:
        sessions, warnings = load(archived)
        sessions.sort(key=lambda row: (-(row["updatedAtMs"] or 0), row["id"]))
        result = dict(sessions=sessions, warnings=warnings)
    except READ_ERRORS as error:
        # Exception text can contain local paths or application data.
        result = dict(sessions=[], error=type(error).__name__)
    result["elapsedMs"] = round((time.monotonic() - start) * 1000, 1)
    return result


worker = None


class Inventory:
    def __init__(self, args, target):
        self.args = args
        self.target = target
        self.provisional = False

    def load(self, archived):
        options = {}
        if self.target.spec.get("worker"):
            options.update(groups=self.args.baton, socket=self.args.codex_socket,
                           fresh=getattr(self.args, "fresh", False), awayMs=getattr(self.args, "away", None))
        if getattr(self.args, "mobile", False):
            # The phone receives one response, not streamed columns. Leave time
            # for receipt reconciliation within the shared worker's 20s limit.
            options["timeout"] = min(8, external.operation_timeout(self.target.spec, "list_sessions"))
        elif self.target.spec["bundled"] and self.target.spec.get("sidebar"):
            options["prefetchUnread"] = True
        data = self.target.call("list_sessions", includeArchived=archived, **options)
        self.provisional = data.get("provisional", False)
        sessions = []
        for row in data["sessions"]:
            if row["archived"] and not archived:
                continue
            if "folders" in row:
                if row.pop("archiveUnknown", False):
                    row["archived"] = None
                if row.pop("untitled", False):
                    row["title"] = None
                sessions.append(row)
            else:
                sessions.append(entry(row["id"], row["title"], [row["cwd"]] if row.get("cwd") else [],
                                      row.get("updatedAtMs"), row["archived"]))
        return sessions, data.get("warnings", [] if data["completeness"] == "full" else ["一覧は一部のみです。"])

    def resolve(self, sids):
        return self.target.resolve_offlist(sids, board=True)

    def unread(self, result):
        rows = result["sessions"]
        if "unread" in self.target.caps and (rows or self.target.spec.get("sidebar") and "error" not in result):
            try:
                data = self.target.call("unread", ids=[r["id"] for r in rows])
            except baton.BatonError:
                return
            result["warnings"] = data.get("warnings", result["warnings"])
            for row in rows:
                row["unread"] = data["states"].get(row["id"])
                row.update(data.get("details", {}).get(row["id"], {}))


class BoardReader:
    """A single read-only change detector for the live worker.

    PRAGMA data_version is comparable only on the same connection. Use it
    under a lock and never share the connections used for form writes.
    """

    def __init__(self):
        self.path = baton.STATE / "baton.sqlite"
        self.lock = threading.Lock()
        self.changed = threading.Event()
        self.db = self.identity = self.version = self.state = None

    def close(self):
        if self.db is not None:
            self.db.close()
            self.db = None

    def read(self):
        with self.lock:
            try:
                info = self.path.stat()
                identity = info.st_dev, info.st_ino
            except FileNotFoundError:
                identity = None
            if identity != self.identity:
                self.close()
                self.identity = self.version = None
                if identity:
                    self.db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True,
                                              timeout=0.05, check_same_thread=False)
                self.identity = identity
            version = self.db.execute("PRAGMA data_version").fetchone()[0] if self.db else 0
            if version != self.version:
                state = baton.board_snapshot(lightweight=True)
                # An autosave that only changed the note is invisible on the board.
                if self.state is None or any(state[key] != self.state[key] for key in ("groups", "draftTargets")):
                    self.state = state
                    changed, self.changed = self.changed, threading.Event()
                    changed.set()
                self.version = version
            return self.state


def prioritize_receipts(provider, result, board):
    """New conversation ids are hints, never evidence for binding a slot."""
    if result.get("error"):
        return
    previous = worker.seen.get(provider)
    rows = result["sessions"]
    worker.seen[provider] = {row["id"]: row.get("requestAtMs") for row in rows}
    pending = []
    bound = set()
    for group in board.get("groups", ()):
        bound.update(m["id"] for m in group["members"] if m["provider"] == provider)
        slots = {s["memberId"] for s in group["pendingSlots"] if s["provider"] == provider}
        pending.extend(d for d in group["unconfirmed"] if d["recipientId"] in slots)
    if not pending:
        return
    # A new thread can exist before its first user message is recorded.
    candidates = [row for row in rows if row["id"] not in bound and
                  (previous is None or row["id"] not in previous or
                   (row.get("requestAtMs") and previous[row["id"]] != row["requestAtMs"]))]
    if not candidates:
        return
    latest = max((row.get("updatedAtMs") or 0) for row in candidates)
    if previous is None:
        pending = [d for d in pending if latest >= (d["createdMs"] or 0) - 5000]
    if not pending:
        return
    # Wake only matching transfer jobs. The watcher still checks *all* plausible
    # receipts for ambiguity and claims one under the normal send lock.
    change = worker.board.changed
    notified = False
    for draft in pending:
        seq = int(draft["token"].split(":", 1)[0])
        notified |= baton.wake_receipt_watcher(seq)
    if notified:
        change.wait(0.12)


def inventory(args, deadline, publish=None):
    loaders = {key: Inventory(args, baton.adapter(key)) for key in baton.PROVIDERS
               if "list_sessions" in baton.REGISTRY[key]["capabilities"]
               and (not args.worker or baton.REGISTRY[key]["state"] == "visible")}

    board = None

    def publish_column(payload):
        nonlocal board
        # A commit can land while an adapter is running. Keep the new
        # membership ahead of its column on the *same* ordered channel.
        if args.live and args.baton:
            try:
                latest = worker.board.read()
                if latest is not board:
                    publish(dict(baton=latest))
                    board = latest
            except READ_ERRORS:
                pass  # A locked DB must not hold up unrelated columns.
        publish(payload)

    def with_unread(provider, job):
        result = job.result()
        if args.live and args.baton:
            prioritize_receipts(provider, result, board)
        if loaders[provider].provisional and publish and result.get("sessions"):
            publish_column(dict(provider=provider, data=result, provisional=True))
            result = copy.deepcopy(result)
        started = time.monotonic()
        if not getattr(args, "mobile", False):
            loaders[provider].unread(result)
        result["elapsedMs"] += round((time.monotonic() - started) * 1000, 1)
        if baton.REGISTRY[provider].get("archiveUnknownWarning") in result.get("warnings", []):
            result["archiveUnknown"] = True
        result["diagnostics"] = diagnostics.outstanding(provider)
        return result

    def groups(col_results):
        try:
            visible = {(provider, row["id"]) for provider, res in col_results.items()
                       for row in res["sessions"]}
            failed_providers = {provider for provider, res in col_results.items() if res.get("error")}

            def resolve_offlist(offlist_by_provider):
                resolved = {}
                for provider, sids in offlist_by_provider.items():
                    if sids and provider in col_results and provider not in failed_providers:
                        resolved.update(loaders[provider].resolve(sids))
                return resolved

            cache = worker.digests if worker else baton.BoardDigests(baton.STATE / "board-digests-cache.sqlite")
            try:
                with external.budget(min(4, deadline - time.monotonic())):
                    return baton.board_snapshot(visible_sessions=visible, offlist_resolver=resolve_offlist,
                                                cache=cache, paths={})
            finally:
                cache.flush()
        except READ_ERRORS as error:
            return dict(groups=[], error=type(error).__name__)

    results = {}
    with ThreadPoolExecutor(max_workers=len(loaders) + 4) as pool:
        columns = {provider: pool.submit(load_provider, loader.load, args.include_archived)
                   for provider, loader in loaders.items() if not args.provider or provider == args.provider}
        if args.baton and publish:
            # Start independent listings first. Publish the matching membership
            # before even the provisional columns, without waiting for unread.
            try:
                board = worker.board.read() if args.live else baton.board_snapshot(lightweight=True)
            except READ_ERRORS as error:
                board = dict(groups=[], error=type(error).__name__)
            publish(dict(baton=board))
        jobs = {}
        for provider, job in columns.items():
            job = pool.submit(with_unread, provider, job)
            jobs[job] = provider
        for job in as_completed(jobs):
            provider = jobs[job]
            results[provider] = job.result()
            if publish:
                publish_column(dict(provider=provider, data=results[provider]))
            elif args.stream:
                print(json.dumps(dict(provider=provider, data=results[provider])), flush=True)
        ordered = {provider: results[provider] for provider in columns}
        # The same sequential adapter channels serve unread and group lookups.
        # Stream each column first, then start the shared group budget.
        if args.baton:
            ordered["baton"] = groups(ordered)
        return ordered


def watch_board_changes(stop, write):
    """Use directory notifications as hints, and SQLite to detect actual commits."""
    path = baton.STATE / "baton.sqlite"
    baton.STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    previous = None
    with ExitStack() as stack:
        events = None
        if hasattr(select, "kqueue"):
            try:
                folder = os.open(baton.STATE, os.O_RDONLY)
                stack.callback(os.close, folder)
                events = stack.enter_context(closing(select.kqueue()))
                change = select.kevent(folder, filter=select.KQ_FILTER_VNODE,
                                       flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
                                       fflags=select.KQ_NOTE_WRITE)
                events.control([change], 0, 0)
            except OSError:
                events = None
        while not stop.is_set():
            try:
                current = worker.board.read()
                if current is not previous:
                    write(dict(change=current))
                    previous = current
            except READ_ERRORS:
                pass  # Retry after the journal lock or migration completes.
            if events is None:
                stop.wait(0.4)
            elif events.control(None, 1, 1):
                stop.wait(0.025)


def run_worker(args):
    global worker
    if args.prepare and args.prepare in baton.REGISTRY:
        external.prepare_worker(baton.REGISTRY[args.prepare])
    worker = argparse.Namespace(git={}, seen={}, board=BoardReader(),
                                digests=baton.BoardDigests(baton.STATE / "board-digests-cache.sqlite"))
    output_lock = threading.Lock()
    last = time.monotonic()
    stop = threading.Event()
    lookups = {}

    def write(payload):
        with output_lock:
            print(json.dumps(payload, ensure_ascii=False), flush=True)

    def refresh(request):
        nonlocal last
        args.mobile = request.get("mobile", False)
        args.fresh = request.get("fresh", False)
        args.away = request.get("awayMs") if request.get("focus") else None
        if request.get("focus") and args.away is None:
            args.away = (time.monotonic() - last) * 1000

        def publish(payload):
            write(dict(id=request["id"], **payload))

        try:
            snapshot = inventory(args, time.monotonic() + 18, publish)
            publish(dict(snapshot=snapshot))
        except Exception as error:
            publish(dict(error=type(error).__name__))
        last = time.monotonic()
        worker.git = {k: v for k, v in worker.git.items() if v[0] > last}

    def lookup(request, canceled):
        key = request["lookup"]

        def progress(form):
            if canceled.is_set():
                raise InterruptedError()
            write(dict(lookup=key, progress=form))

        try:
            if canceled.is_set():
                return
            provider = request["provider"]
            with external.budget(10):
                if request["operation"] == "focus":
                    result = baton.board_focus(provider, request["pid"], True, request["capture"])
                elif request["operation"] in ("session_preview","packet_preview"):
                    progress({})
                    with closing(baton.database()) as con:
                        result = baton.preview(con, request)
                elif request["operation"] == "form":
                    with closing(baton.database()) as con:
                        result = baton.current_form(con, provider, request["session"], board=True,
                                                    confirmed=set(request["confirmed"]), listed=request["listed"],
                                                    publish=progress)
                else:
                    raise ValueError("Unknown board operation")
            if not canceled.is_set():
                write(dict(lookup=key, result=result))
        except Exception as error:
            if not canceled.is_set():
                write(dict(lookup=key, error=diagnostics.error_output(error)))
        finally:
            lookups.pop(key, None)

    observer = None
    if args.live:
        observer = threading.Thread(target=watch_board_changes, args=(stop, write), daemon=True)
        observer.start()
    # Inventory cycles remain serial. Lookups may run beside them, using the
    # same bounded, single-request-per-adapter channels and their own SQLite connection.
    with ThreadPoolExecutor(max_workers=1) as cycles, ThreadPoolExecutor(max_workers=2) as tasks:
        for line in sys.stdin:
            request = json.loads(line)
            if "cancel" in request:
                canceled = lookups.get(request["cancel"])
                if canceled:
                    canceled.set()
            elif "lookup" in request:
                canceled = lookups[request["lookup"]] = threading.Event()
                tasks.submit(lookup, request, canceled)
            else:
                cycles.submit(refresh, request)
        stop.set()
    if observer:
        observer.join()
    worker.board.close()
    return 0


def linked_title(provider, sid, confirmed_archives=()):
    baton.valid_id(provider, sid)
    target = baton.adapter(provider)
    if "linked_title" in target.caps:
        return target.call("linked_title", id=sid, confirmed=[key.split(":", 1)[1] for key in confirmed_archives if key.startswith(provider + ":")])["title"]
    chat = target.load_recent(sid, None)
    return chat.title if chat else None


def linked_target(provider, source_id, confirmed_archives=()):
    path = baton.STATE / "baton.sqlite"
    if not path.exists():
        return None
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version != baton.SCHEMA_VERSION:
            db.close()
            with closing(baton.database()) as rw:
                rw.execute("BEGIN")
                pair = baton.find_pair(rw, provider, source_id)
                if not pair:
                    return None
                last = rw.execute(
                    "SELECT sender_id, recipient_id FROM edges WHERE sender_id=?1 OR recipient_id=?1 "
                    "ORDER BY seq DESC LIMIT 1",
                    (pair["id"],),
                ).fetchone()
        else:
            pair = baton.find_pair(db, provider, source_id)
            if not pair:
                return None
            last = db.execute(
                "SELECT sender_id, recipient_id FROM edges WHERE sender_id=?1 OR recipient_id=?1 "
                "ORDER BY seq DESC LIMIT 1",
                (pair["id"],),
            ).fetchone()
    bound = pair["bound"]
    source_member = baton.member_of_session(pair, provider, source_id)
    if not source_member:
        return None
    by_id = {member["id"]: member for member in bound}
    order = list(
        dict.fromkeys(
            [
                *(mid for mid in (last or ()) if mid in by_id),
                *(member["id"] for member in bound),
            ]
        )
    )
    index = order.index(source_member["id"])
    errors = []
    for other_id in order[index + 1:] + order[:index]:
        other = by_id[other_id]
        if other["provider"] not in baton.PROVIDERS:
            continue
        try:
            title = linked_title(other["provider"], other["session_id"], confirmed_archives)
        except READ_ERRORS as error:
            errors.append(f"{other['provider']} の会話を確認できませんでした（{type(error).__name__}）。")
            continue
        if title is not None:
            return other["provider"], other["session_id"], title
    if errors:
        raise baton.BatonError(" ".join(errors))
    return None


def foreground_linked_target(provider, pid, confirmed_archives=(), expected_source=None):
    source_id = baton.valid_id(provider, baton.foreground_session_id(provider, pid))
    if expected_source is not None and source_id != expected_source:
        return None
    target = linked_target(provider, source_id, confirmed_archives)
    if not target:
        raise baton.BatonError("この会話には開ける連携先がありません。")
    if baton.foreground_session_id(provider, pid) != source_id:
        return None
    return source_id, target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", choices=baton.PROVIDERS)
    parser.add_argument("--include-archived", action="store_true")
    parser.add_argument("--codex-socket", help="Control socket of a running Codex App Server")
    parser.add_argument("--stream", action="store_true", help="Emit completed columns as JSON lines before the final snapshot")
    parser.add_argument("--baton", action="store_true", help="Include Baton groups for the desktop board")
    parser.add_argument("--archive-external", metavar="ID")
    parser.add_argument("--expected-source")
    parser.add_argument("--confirmed-archive", action="append", default=[])
    parser.add_argument("--linked-target", type=int, metavar="FOREGROUND_PID")
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--prepare", metavar="PROVIDER", help="Start this worker adapter during foreground capture")
    args = parser.parse_args()
    if args.linked_target is not None:
        if not args.provider:
            parser.error("--linked-target requires --provider")
        try:
            print(json.dumps(foreground_linked_target(args.provider, args.linked_target, args.confirmed_archive, args.expected_source)))
            return 0
        except READ_ERRORS as error:
            print(diagnostics.error_output(error), file=sys.stderr)
            return 1
    if args.live and not args.worker:
        parser.error("--live requires --worker")
    if args.worker:
        return run_worker(args)
    if args.archive_external is not None:
        if not args.provider:
            parser.error("--archive-external requires --provider")
        try:
            target = baton.adapter(args.provider)
            print(json.dumps(target.call("archive", id=target.validate(args.archive_external))))
            return 0
        except baton.BatonError as error:
            print(diagnostics.error_output(error), file=sys.stderr)
            return 1
    # The desktop caller allows 20 seconds, including interpreter startup and JSON output.
    unread_deadline = time.monotonic() + 18
    result = inventory(args, unread_deadline)
    print(json.dumps(result, ensure_ascii=False))
    return int(any("error" in provider for provider in result.values()))


if __name__ == "__main__":
    raise SystemExit(main())
