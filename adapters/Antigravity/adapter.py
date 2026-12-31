"""Desktop adapter. Run with a single v1 request or --worker (JSON lines)."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, os.environ["BATON_BACKEND"])
import adapter_sdk as sdk
from adapter_sdk import (
    LogAdapter, InventoryAdapter, HOME,
    ArchiveListing, READ_ERRORS, Session, UnexpectedShape, entry, fingerprint, log_tail, native,
    require_columns, session, set_status, starts_with_review_prompt, valid_id
)
from external import BatonError
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from providers import STATE
from baton_common import git_common_root, parse_timestamp_ms, same_workspace
from contextlib import closing, suppress
import diagnostics, hashlib, json, re, socket, sqlite3, subprocess, time
from urllib.parse import urlsplit

import antigravity

def _resolve_offlist_antigravity(sids, *, disk_map=None, api_ok=None, archived_set=None, archived_checked=False):
    if not sids:
        return {}
    if not archived_checked and archived_set is None and api_ok is not False:
        try:
            archived_set = antigravity.archived_ids(deadline=time.monotonic() + 1.5)
        except (BatonError, OSError, ValueError):
            archived_set = None
    result = {}
    for sid in sids:
        meta = (disk_map or {}).get(sid)
        title = meta.get("title") if meta else None
        updated_ms = meta.get("updatedAtMs") if meta else None
        if archived_set is not None and sid in archived_set:
            availability = "archived"
        elif meta is not None or archived_set is None:
            availability = "unknown"
        else:
            try:
                has_log = antigravity.log_path(sid).is_file()
            except (BatonError, OSError, ValueError):
                has_log = False
            availability = "unknown" if has_log else "missing"
        entry_info = dict(availability=availability)
        if title:
            entry_info["title"] = title
        if updated_ms is not None:
            entry_info["updatedAtMs"] = updated_ms
        result[("Antigravity", sid)] = entry_info
    return result


class AntigravityAdapter(LogAdapter):
    provider = "Antigravity"
    project_workspace = staticmethod(antigravity.project_workspace)
    window_guard = True

    def log_path(self, sid, hint=None):
        self.validate(sid)
        return antigravity.log_path(sid)

    def lookup(self, value):
        return Session(self.provider, value, *antigravity.lookup(value))

    def extract(self, rows):
        return antigravity.messages(rows)

    def inspect_rows(self, rows):
        raw = antigravity.inspect_rows(rows)
        return dict(
            messages=raw["messages"],
            times=[parse_timestamp_ms(t) for t in raw["times"]],
            last_event_ms=parse_timestamp_ms(raw["last_event_ts"]),
            active_since_ms=parse_timestamp_ms(raw["active_since_ts"]),
            in_progress=raw["in_progress"],
        )

    def verify(self, sid):
        native("ready", self.provider, sid)
        return sid

    def open(self, sid, *, board=False, title=None):
        if not board:
            session(self.provider, sid)
        # Some versions omit the ID in search results. Only a unique local
        # title may corroborate a single result of the full UUID query.
        unique_title = ""
        with suppress(sqlite3.Error, ValueError, OSError):
            with antigravity.database() as db:
                match = db.execute("""
                    SELECT title FROM conversation_summaries
                    WHERE title=(SELECT title FROM conversation_summaries WHERE conversation_id=?)
                    GROUP BY title HAVING count(*)=1
                """, (sid,)).fetchone()
                if match and isinstance(match[0], str):
                    unique_title = match[0]
        native("select", self.provider, sid, "search-title", body=unique_title)

    def recent(self):
        for sid, details in antigravity.recent():
            target = Session(self.provider, sid, *details)
            if not starts_with_review_prompt(target, antigravity.iter_messages):
                yield target

    def candidates(self, pair, packet, since):
        root_cache = {}
        cwd = pair["cwd"]
        target_cwd = pair.get("target_cwd")
        if not target_cwd:
            target_cwd, _ = antigravity.project_workspace(cwd)
        ids = antigravity.candidates(cwd, since)
        if target_cwd != cwd:
            ids.extend(antigravity.candidates(target_cwd, since))
        if (
            git_common_root(cwd)
            and (antigravity.ROOT / "conversation_summaries.db").is_file()
        ):
            try:
                seen = set(ids)
                for sid, ws in antigravity.recent_candidates(since):
                    if sid not in seen and same_workspace(cwd, ws, root_cache=root_cache):
                        ids.append(sid)
                        seen.add(sid)
            except (ValueError, OSError, sqlite3.Error):
                pass
        return ids

    def broad_candidates(self, pair, since, limit):
        if not (antigravity.ROOT / "conversation_summaries.db").is_file():
            return []
        try:
            return [sid for sid, _ in antigravity.recent_candidates(since, limit=limit)]
        except (ValueError, OSError, sqlite3.Error):
            return []

    def load_recent(self, sid, known_active):
        archived = antigravity.is_archived(sid)
        if archived is True:
            return None
        if archived is False and known_active is not None:
            known_active.add(sid)
        target = session(self.provider, sid)
        return None if starts_with_review_prompt(target, antigravity.iter_messages) else target

    def is_archived(self, sid):
        return antigravity.is_archived(sid) is True

    def resolve_offlist(self, sids):
        return _resolve_offlist_antigravity(sids)

    def new_target(self, cwd, project):
        if project is None:
            cwd, project = antigravity.project_workspace(cwd)
        if not project:
            raise BatonError("このフォルダに対応する Antigravity プロジェクトを特定できません。")
        branch = subprocess.run(
            ["/usr/bin/git", "-C", cwd, "symbolic-ref", "--short", "HEAD"],
            capture_output=True, text=True,
        ).stdout.rstrip("\n")
        extra = [json.dumps([*project, branch], ensure_ascii=False)]
        return cwd, extra, None

    def start(self, cwd, token, extra, params):
        subprocess.run(["/usr/bin/open", "-b", self.bundle], check=True)
        extra.extend(native("new", self.provider, token, *extra).splitlines())

def antigravity_endpoints():
    # Prefer the desktop server even if the command is invoked from agy CLI.
    for path in (antigravity.ROOT / "daemon").glob("hub_*.json"):
        try:
            data = json.loads(path.read_bytes())
            port, token = data["httpPort"], data["csrfToken"]
            if type(port) is int and 0 < port <= 65535 and isinstance(token, str) and token:
                yield f"127.0.0.1:{port}", token
        except READ_ERRORS:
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


def local_request(address, token, method, params, deadline=None, *,
                  service="product.v1.ConversationService", max_bytes=None):
    # Connect only to loopback. Never forward the ephemeral token via a proxy or redirect.
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = build_opener(ProxyHandler({}), NoRedirect())
    url = f"http://{address}/{service}/{method}"
    headers = {"Content-Type": "application/json", "Connect-Protocol-Version": "1",
               "x-antigravity-csrf-token": token}
    req = Request(url, data=json.dumps(params).encode(), headers=headers)
    timeout = 3 if deadline is None else min(3, deadline - time.monotonic())
    if timeout <= 0:
        raise TimeoutError("Antigravity request deadline")
    with opener.open(req, timeout=timeout) as response:
        if max_bytes is None:
            return json.load(response)
        data = response.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise ValueError("Antigravity response too large")
        return json.loads(data)


def check_approvals(address, token, running, step_counts, deadline):
    # Resume at the first unchecked row so slow requests cannot starve later rows.
    budget = min(deadline - 0.1, time.monotonic() + 0.5)
    start = sdk.worker.ag_approval_start if sdk.worker else 0
    for offset in range(len(running)):
        index = (start + offset) % len(running)
        if time.monotonic() >= budget:
            if sdk.worker:
                sdk.worker.ag_approval_start = index
            break
        row = running[index]
        count = step_counts.get(row["id"])
        if type(count) is not int or count < 1:
            continue
        # A permission prompt may precede several queued tools in the same batch.
        try:
            result = local_request(
                address, token, "GetCascadeTrajectorySteps",
                dict(cascadeId=row["id"], stepOffset=max(0, count - 16)),
                min(budget, time.monotonic() + 0.2),
                service="exa.language_server_pb.LanguageServerService", max_bytes=4 * 1024 * 1024,
            )
        except READ_ERRORS + (HTTPException, RecursionError):
            continue
        steps = result.get("steps") if isinstance(result, dict) else None
        if not isinstance(steps, list):
            continue
        for step in steps:
            if not isinstance(step, dict) or step.get("status") != "CORTEX_STEP_STATUS_WAITING":
                continue
            interaction = step.get("requestedInteraction")
            if isinstance(interaction, dict) and isinstance(interaction.get("permission"), dict):
                set_status(row, "waiting_for_approval", "antigravity_api", step["status"])
                break


def antigravity_api(address, token, include_archived, deadline=None):
    params = dict(pageSize=100, includeArchived=include_archived)
    seen = set()
    while True:
        try:
            result = local_request(address, token, "ListConversations", params, deadline)
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise UnexpectedShape("antigravity.conversation_list", "Antigravity の会話一覧の応答を読み取れません。",
                                  "JSON object", None) from None
        known_keys = ("conversations", "nextPageToken")
        if (not isinstance(result, dict) or not isinstance(result.get("conversations", []), list)
                or not isinstance(result.get("nextPageToken", ""), str)):
            raise UnexpectedShape("antigravity.conversation_list", "Antigravity の会話一覧の形式を確認できません。",
                                  "conversations array and optional page token", result, known_keys)
        for row in result.get("conversations", []):
            if (not isinstance(row, dict) or not isinstance(row.get("id"), str)
                    or any(not isinstance(row.get(k, {}), dict) for k in ("state", "annotations", "metadata"))):
                raise UnexpectedShape("antigravity.conversation_list", "Antigravity の会話データの形式を確認できません。",
                                      "conversation ID, state and annotations", row, ("id", "state", "annotations", "metadata"))
            yield row
        cursor = result.get("nextPageToken")
        if not cursor:
            return
        if cursor in seen:
            raise ValueError("Antigravity repeated a page token")
        seen.add(cursor)
        params["pageToken"] = cursor


def conversation_not_found(error):
    # Older daemons may return a plain 404 for an unsupported method.
    with error:
        if error.code != 404:
            return False
        try:
            detail = json.loads(error.read(8192))
        except (OSError, ValueError):
            return False
        return isinstance(detail, dict) and detail.get("code") == "not_found"


def antigravity_archived(address, token, sid, deadline=None):
    result = local_request(address, token, "GetConversation", {"conversationId": sid}, deadline)
    row = result.get("conversation", result) if isinstance(result, dict) else None
    if not isinstance(row, dict) or not isinstance(row.get("annotations", {}), dict):
        raise UnexpectedShape("antigravity.archive_state", "Antigravity のアーカイブ状態の形式を確認できません。",
                              "conversation with annotations", row, ("id", "annotations"))
    if row.get("id") != sid:
        raise ValueError("conversation ID mismatch")
    value = row.get("annotations", {}).get("archived", False)
    if not isinstance(value, bool):
        raise ValueError("invalid archive state")
    return value


def archive_antigravity(sid):
    valid_id("Antigravity", sid)
    state_failure = None
    for address, token in antigravity_endpoints():
        try:
            archived = antigravity_archived(address, token, sid)
        except UnexpectedShape as error:
            state_failure = error
            continue
        except READ_ERRORS:
            continue
        if archived:
            diagnostics.resolved("Antigravity", "archive")
            return "alreadyArchived"
        mismatch = None
        try:
            response = local_request(address, token, "UpdateConversation", {
                "conversationId": sid, "annotations": {"archived": True},
            })
            if not isinstance(response, dict):
                mismatch = {"responseType": type(response).__name__}
        except HTTPError as error:
            if error.code in (400, 404, 405, 422):
                mismatch = {"httpStatus": error.code}
                try:
                    with error:
                        response = json.loads(error.read(8192))
                    if isinstance(response, dict):
                        mismatch["knownKeys"] = sorted({"code", "message", "details"}.intersection(response))
                        mismatch["keyCount"] = len(response)
                except (ValueError, OSError):
                    pass
        except (json.JSONDecodeError, UnicodeDecodeError):
            mismatch = {"validJSON": False}
        except READ_ERRORS:
            # A timeout can occur after the server has applied the update.
            pass
        try:
            if antigravity_archived(address, token, sid):
                diagnostics.resolved("Antigravity", "archive")
                return "archived"
        except READ_ERRORS:
            message = "操作後のアーカイブ状態を確認できませんでした。"
        else:
            message = "対象の会話はまだアーカイブされていません。"
        failure = BatonError(message)
        if mismatch:
            failure.diagnostic = diagnostics.record("Antigravity", "archive", "UpdateConversation",
                dict(stage="antigravity.archive_response", expected="successful JSON object response",
                     observed=mismatch, message=message))
        raise failure
    if state_failure:
        failure = BatonError(str(state_failure))
        failure.diagnostic = diagnostics.record("Antigravity", "archive", "GetConversation", state_failure.raw)
        raise failure
    raise BatonError("Antigravity のローカル API で対象の会話を確認できません。")


def antigravity_disk():
    with antigravity.database() as db:
        columns = {r[1] for r in db.execute("PRAGMA table_info(conversation_summaries)")}
        require_columns(db, "Antigravity", "conversation_summaries", columns,
                        {"conversation_id", "title", "workspace_uris", "last_modified_time", "project_id", "status",
                         "killed", "nesting_depth", "parent_conversation_id", "source"})
        request = "last_user_input_time" if "last_user_input_time" in columns else "NULL"
        count = "step_count" if "step_count" in columns else "NULL"
        activity = "not_fully_idle" if "not_fully_idle" in columns else "NULL"
        return db.execute(
            "SELECT conversation_id,title,workspace_uris,last_modified_time,"
            f"project_id,status,killed,{activity},{count},{request} FROM conversation_summaries WHERE {antigravity.DESKTOP_ROOT}"
        ).fetchall()


def antigravity_folders(raw):
    try:
        uris = json.loads(raw)
        if isinstance(uris, list):
            return [path for uri in uris if (path := antigravity.local_path(uri))]
    except (ValueError, TypeError):
        pass
    return []


def antigravity_turn_ended(event):
    kind, status = event.get("type"), event.get("status")
    if kind == "ERROR_MESSAGE":
        return True
    return kind == "PLANNER_RESPONSE" and (
        status in ("ERROR", "CANCELED", "CANCELLED") or
        (status == "DONE" and event.get("source") == "MODEL" and not event.get("tool_calls"))
    )


def antigravity_request(row, fallback):
    if row["archived"]:
        return fallback
    try:
        sid = valid_id("Antigravity", row["id"])
    except READ_ERRORS:
        return fallback
    log = antigravity.ROOT / "brain" / sid / ".system_generated/logs/transcript.jsonl"
    return antigravity_log_request(log, fallback)


def antigravity_log_request(log, fallback=None):
    request = None
    for event in log_tail(log, since=0):
        if antigravity_turn_ended(event):
            if request is not None:
                break
            ended = parse_timestamp_ms(event.get("created_at") or event.get("timestamp"))
            # A newer saved input after a recorded stop starts another cycle,
            # even if the transcript has not yet appended that prompt.
            if ended is not None and fallback is not None and fallback > ended:
                return fallback
        if event.get("type") == "USER_INPUT" and event.get("source") == "USER_EXPLICIT":
            stamp = parse_timestamp_ms(event.get("created_at") or event.get("timestamp"))
            request = stamp or request
    return request or fallback


def antigravity_side_sessions(row):
    if row["archived"]:
        return
    try:
        parent = valid_id("Antigravity", row["id"])
        annotations = (antigravity.ROOT / "annotations" / (parent + ".pbtxt")).read_text()
    except READ_ERRORS:
        return
    ids = re.findall(r'\bside_question_cascade_ids\s*:\s*"([0-9a-f-]+)"', annotations)
    for sid in dict.fromkeys(ids):
        try:
            valid_id("Antigravity", sid)
        except (ValueError, BatonError):
            continue
        log = antigravity.ROOT / "brain" / sid / ".system_generated/logs/transcript.jsonl"
        # Reverse scan until the last event that settles or starts work. No message text leaves the reader.
        latest_activity = None
        for event in log_tail(log, since=0):
            if latest_activity is None:
                latest_activity = parse_timestamp_ms(event.get("created_at") or event.get("timestamp"))
            kind, status = event.get("type"), event.get("status")
            if antigravity_turn_ended(event):
                turn = ("failed" if kind == "ERROR_MESSAGE" or status == "ERROR" else
                        "interrupted" if status in ("CANCELED", "CANCELLED") else "completed")
                finished = parse_timestamp_ms(event.get("created_at") or event.get("timestamp"))
                row.setdefault("sideSessions", []).append(dict(id=sid, status="unknown", statusSource=None,
                    lastTurn=turn, lastTurnSource="antigravity_transcript", requestAtMs=antigravity_log_request(log),
                    updatedAtMs=finished, finishedAtMs=finished))
                break
            active = status in ("RUNNING", "PENDING", "IN_PROGRESS")
            user_input = kind == "USER_INPUT" and event.get("source") == "USER_EXPLICIT"
            tool_call = kind == "PLANNER_RESPONSE" and event.get("source") == "MODEL" and event.get("tool_calls")
            if not active and not (status == "DONE" and (user_input or tool_call)):
                continue
            row.setdefault("sideSessions", []).append(dict(id=sid, status="unknown", statusSource=None,
                lastTurn="unfinished", lastTurnSource="antigravity_transcript", requestAtMs=antigravity_log_request(log),
                updatedAtMs=latest_activity))
            break


def has_antigravity_participants():
    path = STATE / "baton.sqlite"
    if not path.is_file():
        return False
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
            return db.execute("SELECT 1 FROM participants WHERE provider='Antigravity' "
                              "AND session_id IS NOT NULL LIMIT 1").fetchone() is not None
    except sqlite3.Error:
        return True


def archive_metadata(data):
    annotations, state = data.get("annotations", {}), data.get("state", {})
    return dict(title=annotations.get("title") or state.get("summary"),
                updatedAtMs=parse_timestamp_ms(state.get("updateTime")))


def archive_rows(endpoint, token, endpoint_key, deadline, *, required=False):
    # A slow full scan must not delay the visible column on every poll.
    if not required and sdk.worker and time.monotonic() < sdk.worker.archive_retry_at.get(endpoint_key, 0):
        return None
    try:
        return list(antigravity_api(endpoint, token, True, deadline))
    except OSError as error:
        if required or not isinstance(getattr(error, "reason", error), (TimeoutError, socket.timeout)):
            raise
        if sdk.worker:
            sdk.worker.archive_retry_at[endpoint_key] = time.monotonic() + 30
        return None


def board_conversations(endpoint, token, archived, disk, context, deadline):
    endpoint_key = endpoint, hashlib.sha256(token.encode()).digest()
    listing = sdk.worker.ag_archived if sdk.worker else None
    if listing and time.monotonic() >= listing.expires:
        sdk.worker.ag_archived = listing = None
    elif listing and listing.endpoint_key != endpoint_key:
        listing = None
    collect = context is not None and (archived or (not listing and has_antigravity_participants()))
    rows = None
    if collect:
        archive_deadline = deadline if archived else min(deadline - 3, time.monotonic() + 3)
        rows = archive_rows(endpoint, token, endpoint_key, archive_deadline, required=archived)
        collect = rows is not None
        if collect:
            listing = ArchiveListing(endpoint_key, {
                row["id"]: archive_metadata(row) for row in rows if row.get("annotations", {}).get("archived")
            })
            if not archived:
                rows = [row for row in rows if row["id"] not in listing.metadata]
    if context is not None:
        context.update(endpoint=(endpoint, token), listing=listing, collected=collect)
    key = (*endpoint_key, archived, disk)
    cached = sdk.worker.live_listing if sdk.worker else None
    if cached and cached[0][:2] == endpoint_key:
        sdk.worker.live_listing = None
    if not collect and cached and cached[0] == key and time.monotonic() < cached[1]:
        if cached[2] == live_file_stamps(cached[3]):
            yield from cached[3]
            return
    if rows is None:
        rows = antigravity_api(endpoint, token, archived, deadline)
    if not sdk.worker or disk is None:
        yield from rows
        return

    compact = []
    disk_status = {row[0]: row[5] for row in disk}
    reusable = True
    expected = {"RUN_STATE_RUNNING": "CASCADE_RUN_STATUS_RUNNING", "RUN_STATE_IDLE": "CASCADE_RUN_STATUS_IDLE"}
    for data in rows:
        state = data.get("state", {})
        annotations = data.get("annotations", {})
        status = state.get("runState")
        reusable = reusable and status in expected and disk_status.get(data["id"]) == expected[status]
        compact.append({
            "id": data["id"],
            "state": {k: state[k] for k in ("runState", "summary", "updateTime") if k in state},
            "annotations": {k: annotations[k] for k in ("archived", "title", "pinned", "starred") if k in annotations},
            "metadata": {"projectId": data.get("metadata", {}).get("projectId")},
        })
        yield data
    if reusable:
        sdk.worker.live_listing = key, time.monotonic() + 6, live_file_stamps(compact), compact


def live_file_stamps(rows):
    stamps = []
    for row in rows:
        try:
            sid = valid_id("Antigravity", row["id"])
        except (ValueError, BatonError):
            continue
        paths = [antigravity.ROOT / "annotations" / (sid + ".pbtxt")]
        if row["state"].get("runState") == "RUN_STATE_RUNNING":
            logs = antigravity.ROOT / "brain" / sid / ".system_generated/logs"
            paths.extend((logs / "transcript.jsonl", logs / "transcript_full.jsonl"))
        for path in paths:
            try:
                stamps.append(fingerprint(path))
            except OSError:
                stamps.append(None)
    return stamps


def antigravity_sessions(include_archived, offlist_meta=None, deadline=None):
    if deadline is None:
        deadline = time.monotonic() + 18
    warnings = []
    try:
        disk = antigravity_disk()
    except READ_ERRORS as error:
        if isinstance(error, sqlite3.OperationalError) and str(error) == "no such table: conversation_summaries":
            diagnostics.record("Antigravity", "local_store", "inventory",
                               dict(stage="antigravity.conversation_summaries", expected="conversation_summaries",
                                    observed={"tableFound": False}, message="Antigravity の会話一覧テーブルを確認できません。"))
        disk = None
        warnings.append("antigravity_summary_db_unavailable")
    if offlist_meta is not None:
        offlist_meta["disk"] = {
            sid: dict(title=(title or "").strip() or None, updatedAtMs=parse_timestamp_ms(updated))
            for sid, title, _, updated, *_ in (disk or [])
        }
        offlist_meta["api_ok"] = False
    paths = {sid: antigravity_folders(raw) for sid, _, raw, *_ in disk or []}
    requests = {r[0]: max(0, parse_timestamp_ms(r[-1]) or 0) or None for r in disk or []}
    # The API's runState covers the parent loop. Commands can outlive its final response.
    background_active = {sid for sid, _, _, _, _, raw, killed, activity, _, _ in disk or []
                         if activity == 1 and not killed and raw in
                         ("CASCADE_RUN_STATUS_IDLE", "CASCADE_RUN_STATUS_RUNNING")}
    installation_id = antigravity.installation_id()
    disk_projects = {row[0]: row[4] for row in disk or []}
    project_names = {}
    for path in antigravity.PROJECTS.glob("*.json"):
        try:
            data = json.loads(path.read_bytes())
            project_names[data["id"]] = data.get("name")
        except READ_ERRORS:
            continue

    schema_error = None
    for address, token in antigravity_endpoints():
        try:
            sessions = []
            running = []
            for data in board_conversations(address, token, include_archived, disk, offlist_meta, deadline):
                sid = data["id"]
                annotations, state = data.get("annotations", {}), data.get("state", {})
                archived = annotations.get("archived", False)
                if archived and not include_archived:
                    continue
                project_id = data.get("metadata", {}).get("projectId") or disk_projects.get(sid)
                row = entry(sid, annotations.get("title") or state.get("summary"),
                            paths.get(sid, []), state.get("updateTime"), archived,
                            project_id=project_id, project_name=project_names.get(project_id))
                row["installationId"] = installation_id
                row["pinned"] = annotations.get("pinned") is True or annotations.get("starred") is True
                row["requestAtMs"] = antigravity_request(row, requests.get(sid))
                raw = state.get("runState")
                status = {"RUN_STATE_IDLE": "idle", "RUN_STATE_RUNNING": "running",
                          "RUN_STATE_CANCELLING": "cancelling"}.get(raw, "unknown")
                if status == "running" and not archived:
                    running.append(row)
                if status == "idle" and sid in background_active and not archived:
                    set_status(row, "running", "antigravity_summary_db", "not_fully_idle")
                else:
                    set_status(row, status, "antigravity_api", raw)
                antigravity_side_sessions(row)
                sessions.append(row)
            if running:
                check_approvals(address, token, running, {r[0]: r[-2] for r in disk or []}, deadline)
            if offlist_meta is not None:
                offlist_meta["api_ok"] = True
                if sdk.worker:
                    sdk.worker.ag_archived = offlist_meta["listing"]
            diagnostics.resolved("Antigravity", "local_store", "antigravity.conversation_list")
            return sessions, warnings
        except UnexpectedShape as error:
            schema_error = error.raw
        except READ_ERRORS:
            continue

    if schema_error:
        diagnostics.record("Antigravity", "local_store", "ListConversations", schema_error)
    if sdk.worker:
        sdk.worker.live_listing = sdk.worker.ag_archived = None
    if disk is None:
        raise ValueError("Antigravity API and summary DB unavailable")
    warnings.append("antigravity_api_unavailable_archive_unknown")
    sessions = []
    for sid, title, _, updated, project_id, raw, killed, _, _, _ in disk:
        row = entry(sid, title, paths[sid], updated, None, project_id=project_id,
                    project_name=project_names.get(project_id))
        row["installationId"] = installation_id
        status = {"CASCADE_RUN_STATUS_IDLE": "idle", "CASCADE_RUN_STATUS_RUNNING": "running",
                  "CASCADE_RUN_STATUS_CANCELING": "cancelling"}.get(raw, "unknown")
        row["requestAtMs"] = antigravity_request(row, requests[sid])
        if status == "idle" and sid in background_active:
            status, raw = "running", "not_fully_idle"
        row["snapshot"] = True
        set_status(row, "stopped" if killed == 1 else status, "antigravity_summary_db", raw)
        antigravity_side_sessions(row)
        sessions.append(row)
    return sessions, warnings


def resolve_archive_members(sids, context, deadline):
    listing = context.get("listing") if context.get("api_ok") else None
    unresolved = set()
    if listing:
        newly_offlist = sids - listing.metadata.keys() - listing.checked_absent
        if context["collected"]:
            listing.checked_absent.update(newly_offlist)
        elif newly_offlist:
            address, token = context["endpoint"]
            budget = min(deadline, time.monotonic() + 3)
            if len(newly_offlist) > 3:
                try:
                    rows = archive_rows(address, token, listing.endpoint_key, budget)
                except READ_ERRORS:
                    rows = None
                if rows is None:
                    unresolved.update(newly_offlist)
                else:
                    metadata = {r["id"]: archive_metadata(r) for r in rows if r.get("annotations", {}).get("archived")}
                    listing.metadata = metadata
                    listing.checked_absent = sids - metadata.keys()
                    listing.expires = time.monotonic() + 60
            else:
                for sid in newly_offlist:
                    try:
                        archived = antigravity_archived(address, token, sid, budget)
                    except HTTPError as error:
                        if conversation_not_found(error):
                            listing.checked_absent.add(sid)
                        else:
                            unresolved.add(sid)
                    except READ_ERRORS:
                        unresolved.add(sid)
                    else:
                        if archived:
                            listing.metadata[sid] = {}
                        else:
                            listing.checked_absent.add(sid)
    metadata = listing.metadata if listing else None
    result = _resolve_offlist_antigravity(
        sids, disk_map={**(metadata or {}), **context.get("disk", {})},
        archived_set=metadata, archived_checked=True)
    for sid in unresolved:
        result["Antigravity", sid]["availability"] = "unknown"
    return result


class AntigravityInventory(InventoryAdapter):
    sidebar = True

    def live_check(self, warnings, running):
        if "antigravity_api_unavailable_archive_unknown" in warnings:
            if running is False:
                return dict(status="unknown", reason="inactive")
            return dict(status="warn", reason="fallback")
        return dict(status="pass")

    def load(self, archived):
        return antigravity_sessions(archived, offlist_meta=self.offlist if self.args.baton else None,
                                    deadline=self.deadline)

    @staticmethod
    def sidebar_rows(result, states):
        return {row["id"]: states[row["id"]] for row in result["sessions"]
                    if row["id"] in states and row["archived"] is not True and row["statusSource"] == "antigravity_api"
                    and row["status"] == "idle" and row["updatedAtMs"]}

    def observe_visible(self, ids):
        listing = self.offlist.get("listing")
        if listing and self.offlist.get("api_ok"):
            for sid in ids:
                listing.checked_absent.discard(sid)
                if not self.args.include_archived:
                    listing.metadata.pop(sid, None)

    def resolve(self, sids):
        return resolve_archive_members(sids, self.offlist, self.deadline)

    def unread(self, result, states):
        add_antigravity_unread(result, states)

    @staticmethod
    def linked_title(sid, confirmed_archives):
        missing = False
        for address, token in antigravity_endpoints():
            try:
                return None if antigravity_archived(address, token, sid) else ""
            except HTTPError as error:
                missing |= conversation_not_found(error)
            except READ_ERRORS:
                continue
        if missing or sid in confirmed_archives:
            return None
        # The board uses root conversations on disk when the local API is unavailable.
        with antigravity.database() as db:
            row = db.execute(f"SELECT 1 FROM conversation_summaries WHERE {antigravity.DESKTOP_ROOT} "
                             "AND conversation_id=?", (sid,)).fetchone()
        return "" if row else None


def add_antigravity_unread(result, states):
    rows = [row for row in result["sessions"] if row["archived"] is not True]
    if not rows:
        return
    if states is None:
        result["warnings"].append("antigravity_unread_unavailable")
        return
    unrecognized = False
    for row in rows:
        for side in row.get("sideSessions", ()):
            value = states.get(side["id"])
            if isinstance(value, bool):
                side.update(unread=value, unreadSource="antigravity_sidebar", readReceipt=True)
        if row["id"] not in states:
            continue
        value = states[row["id"]]
        if isinstance(value, bool):
            row.update(unread=value, unreadSource="antigravity_sidebar")
        elif (row["statusSource"] == "antigravity_api" and row["status"] == "idle"
              and (row["updatedAtMs"] or 0) > 0):
            unrecognized = True
    if unrecognized:
        result["warnings"].append("antigravity_sidebar_unrecognized")


if __name__ == "__main__":
    sdk.serve(AntigravityAdapter(), AntigravityInventory, archive_antigravity)
