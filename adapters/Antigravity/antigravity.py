"""Read local Antigravity Desktop conversations and single-folder projects."""

import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
from urllib.parse import unquote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid

ROOT = Path.home() / ".gemini/antigravity"
PROJECTS = Path.home() / ".gemini/config/projects"
DESKTOP_ROOT = "nesting_depth=0 AND parent_conversation_id='' AND source=''"


@contextlib.contextmanager
def database():
    path = ROOT / "conversation_summaries.db"
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        try:
            db.execute("SELECT 1 FROM conversation_summaries LIMIT 1").fetchone()
        except sqlite3.OperationalError as error:
            if "unable to open database file" not in str(error):
                raise
        else:
            yield db
            return

    # Apple's SQLite may require WAL sidecars even when the database is fully
    # checkpointed. Read a stable private copy without creating files in the app.
    def checkpoint_signature():
        for suffix in ("-wal", "-journal"):
            try:
                if Path(str(path) + suffix).stat().st_size:
                    raise ValueError("Antigravity の会話 DB が更新中です。再度開いてください。")
            except FileNotFoundError:
                pass
        stat = path.stat()
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_ctime_ns, stat.st_mtime_ns

    with tempfile.TemporaryDirectory(prefix="agent-baton-") as directory:
        snapshot = Path(directory) / "summary.sqlite"
        before = checkpoint_signature()
        shutil.copyfile(path, snapshot)
        if checkpoint_signature() != before:
            raise ValueError("Antigravity の会話 DB が更新されました。再度開いてください。")
        with contextlib.closing(sqlite3.connect(snapshot.as_uri() + "?immutable=1", uri=True)) as db:
            yield db


def local_path(uri):
    if not isinstance(uri, str):
        return None
    url = urlsplit(uri)
    if (url.scheme == "file" and url.netloc in ("", "localhost")
            and url.path.startswith("/") and not url.query and not url.fragment):
        return unquote(url.path)
    return None


def workspace(raw):
    uris = json.loads(raw or "[]")
    if isinstance(uris, list) and len(uris) == 1:
        return local_path(uris[0])
    return None


def log_path(sid):
    log = ROOT / "brain" / sid / ".system_generated/logs/transcript_full.jsonl"
    if not log.is_file():
        raise ValueError("Antigravity の全文ログをまだ取得できません。")
    return log


def lookup(sid):
    with database() as db:
        row = db.execute(
            f"SELECT title,workspace_uris FROM conversation_summaries WHERE {DESKTOP_ROOT} AND conversation_id=?",
            (sid,),
        ).fetchone()
    if not row:
        raise ValueError("Antigravity Desktop の通常会話を選んでください。")
    return local_conversation(sid, *row)


def local_conversation(sid, title, workspace_uris):
    cwd = workspace(workspace_uris)
    if not cwd:
        raise ValueError("Antigravity はローカルフォルダが1件の会話を選んでください。")
    return title or "Antigravity " + sid[:8], cwd, log_path(sid)


def api_endpoints():
    for path in (ROOT / "daemon").glob("hub_*.json"):
        try:
            data = json.loads(path.read_bytes())
            port, token = data["httpPort"], data["csrfToken"]
            if type(port) is int and 0 < port <= 65535 and isinstance(token, str) and token:
                yield f"127.0.0.1:{port}", token
        except (OSError, ValueError, KeyError, TypeError):
            continue

    address = os.environ.get("ANTIGRAVITY_LS_ADDRESS")
    token = os.environ.get("ANTIGRAVITY_CSRF_TOKEN")
    if address and token:
        try:
            parsed = urlsplit("http://" + address)
            if parsed.hostname in ("localhost", "127.0.0.1", "::1") and parsed.port:
                host = "[::1]" if parsed.hostname == "::1" else "127.0.0.1"
                yield f"{host}:{parsed.port}", token
        except ValueError:
            pass


def _conversation_request(address, token, method, params, *, timeout=2):
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = build_opener(ProxyHandler({}), NoRedirect())
    url = f"http://{address}/product.v1.ConversationService/{method}"
    headers = {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": token,
    }
    req = Request(url, data=json.dumps(params).encode(), headers=headers)
    with opener.open(req, timeout=timeout) as response:
        return json.load(response)


def is_archived(sid):
    for address, token in api_endpoints():
        try:
            result = _conversation_request(address, token, "GetConversation", {"conversationId": sid})
            row = result.get("conversation", result)
            if row.get("id") != sid:
                continue
            value = row.get("annotations", {}).get("archived", False)
            if isinstance(value, bool):
                return value
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return None


def archived_ids(*, deadline=None):
    for address, token in api_endpoints():
        try:
            params = dict(pageSize=100, includeArchived=True)
            seen = set()
            archived = set()
            while True:
                timeout = 2
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return None
                    timeout = min(2, remaining)
                result = _conversation_request(address, token, "ListConversations", params, timeout=timeout)
                for row in result.get("conversations", []):
                    cid = row.get("id")
                    if cid and row.get("annotations", {}).get("archived") is True:
                        archived.add(cid)
                cursor = result.get("nextPageToken")
                if not cursor:
                    return archived
                if cursor in seen:
                    break
                seen.add(cursor)
                params["pageToken"] = cursor
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return None


def recent():
    archived = archived_ids()
    with database() as db:
        rows = db.execute(
            f"SELECT conversation_id,title,workspace_uris FROM conversation_summaries WHERE {DESKTOP_ROOT} "
            "ORDER BY julianday(last_modified_time) DESC, conversation_id"
        ).fetchall()
    for sid, title, raw in rows:
        if archived is not None and sid in archived:
            continue
        try:
            if str(uuid.UUID(sid)) == sid:
                yield sid, local_conversation(sid, title, raw)
        except (ValueError, OSError):
            continue


def candidates(cwd, since=None):
    query = f"SELECT conversation_id,workspace_uris FROM conversation_summaries WHERE {DESKTOP_ROOT}"
    params = ()
    if since is not None:
        query += " AND julianday(last_modified_time) >= julianday(?, 'unixepoch')"
        params = (since / 1000,)
    with database() as db:
        target = os.path.realpath(cwd)
        matches = {}
        ids = []
        for sid, raw in db.execute(query, params):
            folder = workspace(raw)
            if folder and folder not in matches:
                matches[folder] = os.path.realpath(folder) == target
            if matches.get(folder):
                ids.append(sid)
        return ids


def recent_candidates(since=None, limit=50):
    query = f"SELECT conversation_id,workspace_uris FROM conversation_summaries WHERE {DESKTOP_ROOT}"
    params = []
    if since is not None:
        query += " AND julianday(last_modified_time) >= julianday(?, 'unixepoch')"
        params.append(max(0, since - 5000) / 1000)
    query += " ORDER BY julianday(last_modified_time) DESC, conversation_id LIMIT ?"
    params.append(limit)
    with database() as db:
        return [
            (sid, ws)
            for sid, raw in db.execute(query, params)
            if (ws := workspace(raw))
        ]


def installation_id():
    try:
        with (ROOT / "antigravity_state.pbtxt").open() as state:
            for line in state:
                match = re.fullmatch(r'installation_uuid:\s*"([0-9a-fA-F-]{36})"', line.strip())
                if match:
                    return str(uuid.UUID(match[1]))
    except (OSError, ValueError):
        pass
    return None


def project(cwd):
    cwd = os.path.realpath(cwd)
    matches = []
    for file in PROJECTS.glob("*.json"):
        try:
            data = json.loads(file.read_bytes())
            resources = data["projectResources"].get("resources", [])
            if len(resources) != 1:
                continue
            resource = resources[0]
            uri = resource.get("gitFolder", resource).get("folderUri")
            folder = local_path(uri)
            if folder and os.path.realpath(folder) == cwd and data.get("name"):
                matches.append((str(uuid.UUID(data["id"])), data["name"]))
        except (KeyError, OSError, ValueError, TypeError):
            continue
    return matches[0] if len(matches) == 1 else None


def project_workspace(cwd):
    if not cwd or not os.path.isabs(cwd) or not os.path.isdir(cwd):
        return cwd, None
    root = os.path.realpath(cwd)
    registered = project(root)
    if registered:
        return root, registered

    result = subprocess.run(
        ["/usr/bin/git", "-C", root, "rev-parse", "--path-format=absolute",
         "--show-toplevel", "--git-common-dir"],
        capture_output=True, text=True,
    )
    paths = result.stdout.splitlines()
    if result.returncode == 0 and len(paths) == 2:
        checkout, common = paths
        folders = [checkout]
        common_dir = Path(common)
        if common_dir.is_absolute() and common_dir.name == ".git":
            folders.append(str(common_dir.parent))
        for folder in dict.fromkeys(map(os.path.realpath, folders)):
            if folder != root and (registered := project(folder)):
                return folder, registered
    return cwd, None


from adapter_sdk import Abbreviated
class TruncatedRequest(Abbreviated):
    """Readable evidence of a partial log, never a complete handoff."""


TRUNCATION_NOTICE = re.compile(
    r"\n<truncated [1-9]\d* bytes>\n+NOTE: The output was truncated because it was too long\."
    r"(?: Use a more targeted query or a smaller range to get the information you need\.)?\s*\Z"
)


def _extract_message(row):
    if row.get("status") != "DONE":
        return None
    kind, content = row.get("type"), row.get("content")
    if kind == "USER_INPUT" and row.get("source") == "USER_EXPLICIT":
        # Match the generated envelope, preserving literal tags and whitespace inside.
        prefix = "<USER_REQUEST>\n"
        closing = "\n</USER_REQUEST>"
        boundary = closing + "\n<ADDITIONAL_METADATA>\n"
        comments = []
        # Artifact feedback precedes the request outside its tagged envelope.
        if isinstance(content, str) and content.startswith("Comments on artifact URI: "):
            notice = re.match(
                r"Comments on artifact URI: file://[^\r\n]+\n+"
                r"The user has approved this document\.\n+(?=<USER_REQUEST>\n)", content,
            )
            if notice:
                content = content[notice.end():]
            else:
                header, marker, request = content.partition("\n" + prefix)
                sections = re.split(r"\n+Selection:\nText before the selection: ", header.rstrip("\n"))
                if marker and len(sections) > 1 and re.fullmatch(
                    r"Comments on artifact URI: file://[^\r\n]+", sections[0]
                ):
                    for section in sections[1:]:
                        _, after_marker, after = section.partition("\nText after the selection:")
                        delimiter = '\nComment: "'
                        if not after_marker or after.count(delimiter) != 1 or not after.endswith('"'):
                            raise ValueError("Antigravity の選択範囲コメントの境界を特定できません。")
                        comments.append(after.partition(delimiter)[2][:-1])
                    content = prefix + request
        if not isinstance(content, str) or not content.startswith(prefix):
            raise ValueError("Antigravity のユーザー発言の原文を特定できません。")
        truncation = TRUNCATION_NOTICE.search(content)
        if truncation and boundary not in content:
            return "user", TruncatedRequest(content[len(prefix):truncation.start()] + "\n［ログ末尾省略］")
        if content.count(boundary) == 1:
            end = content.index(boundary)
        elif boundary not in content and content.endswith(closing):
            end = len(content) - len(closing)
        else:
            raise ValueError("Antigravity のユーザー発言の境界を特定できません。")
        if "content" in (row.get("truncated_fields") or []):
            raise ValueError("Antigravity のユーザー発言の全文を取得できません。")
        request = content[len(prefix):end]
        if comments:
            return "user", "\n\n".join(comments + ([request] if request else []))
        return "user", request
    if kind == "PLANNER_RESPONSE" and row.get("source") == "MODEL" and content and not row.get("tool_calls"):
        if "content" in (row.get("truncated_fields") or []):
            raise ValueError("Antigravity の応答の全文を取得できません。")
        return "assistant", content
    return None


def messages(rows):
    return list(iter_messages(rows))


def iter_messages(rows):
    for row in rows:
        item = _extract_message(row)
        if item is not None:
            yield item


def inspect_rows(rows):
    extracted = []
    times = []
    last_event_ts = None
    active_since_ts = None
    in_progress = False
    for row in rows:
        ts = row.get("created_at") or row.get("timestamp")
        if ts is not None:
            last_event_ts = ts
        status = row.get("status")
        kind = row.get("type")
        if status in ("RUNNING", "PENDING", "IN_PROGRESS"):
            in_progress = True
            active_since_ts = active_since_ts or ts
            continue
        item = _extract_message(row)
        if item is not None:
            role, text = item
            extracted.append((role, text))
            times.append(ts)
            if role == "user":
                in_progress = True
                active_since_ts = ts
            else:
                in_progress = False
                active_since_ts = None
        elif kind == "PLANNER_RESPONSE" and row.get("source") == "MODEL" and row.get("tool_calls"):
            in_progress = True
            active_since_ts = active_since_ts or ts
    return dict(
        messages=extracted,
        times=times,
        last_event_ts=last_event_ts,
        active_since_ts=active_since_ts,
        in_progress=in_progress,
    )
