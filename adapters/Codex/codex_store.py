"""Read Codex databases, attachments, and rollout history."""

import contextlib
import json
import os
import re
import adapter_sdk as sdk
import sqlite3
import stat
import uuid
from adapter_sdk import HOME, is_review_prompt, log_tail, read_jsonl, text_blocks
from baton_common import BOILERPLATE_HEADER, parse_timestamp_ms
from contextlib import closing, contextmanager
from external import BatonError
from functools import partial
from pathlib import Path
from uuid import UUID


CODEX = HOME / ".codex"


def codex_inspect(rows):
    result, current, legacy = [], [], []
    result_times, current_times, legacy_times = [], [], []
    last_event_ms = None
    active_since_ms = None
    in_progress = False
    for row in rows:
        ts = parse_timestamp_ms(row.get("timestamp") or row.get("created_at"))
        event = row.get("payload", {})
        if ts is None and isinstance(event, dict):
            ts = parse_timestamp_ms(event.get("timestamp"))
        if ts is not None:
            last_event_ms = ts
        if row.get("type") != "event_msg":
            continue
        kind = event.get("type")
        if kind == "task_started":
            if current:
                result.extend(current)
                result_times.extend(current_times)
            else:
                result.extend(legacy)
                result_times.extend(legacy_times)
            current, legacy = [], []
            current_times, legacy_times = [], []
            in_progress = True
            active_since_ms = ts
        elif kind in ("task_complete", "turn_aborted"):
            in_progress = False
            active_since_ms = None
        elif kind == "item_completed":
            item = event["item"]
            role = {"UserMessage": "user", "AgentMessage": "assistant"}.get(
                item["type"]
            )
            if role and item.get("phase") != "commentary":
                body = text_blocks(item["content"])
                if body:
                    current.append((role, body))
                    current_times.append(ts)
                    if role == "user":
                        in_progress = True
                        active_since_ms = ts or active_since_ms
                    else:
                        in_progress = False
                        active_since_ms = None
        elif (
            kind in ("user_message", "agent_message")
            and event.get("phase") != "commentary"
        ):
            if event.get("message"):
                role = "user" if kind == "user_message" else "assistant"
                legacy.append((role, event["message"]))
                legacy_times.append(ts)
                if role == "user":
                    in_progress = True
                    active_since_ms = ts or active_since_ms
                else:
                    in_progress = False
                    active_since_ms = None
    if current:
        messages = result + current
        times = result_times + current_times
    else:
        messages = result + legacy
        times = result_times + legacy_times
    return dict(
        messages=messages,
        times=times,
        last_event_ms=last_event_ms,
        active_since_ms=active_since_ms,
        in_progress=in_progress,
    )


def codex_messages(rows):
    return codex_inspect(rows)["messages"]


def codex_db():
    databases = [p for p in CODEX.glob("state_*.sqlite") if p.stem[6:].isdigit()]
    if not databases:
        raise BatonError("Codex のローカル DB が見つかりません。")
    db = max(databases, key=lambda p: int(p.stem[6:]))
    return contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True))


def codex_attachment_request(stored):
    """Read the desktop's attachment envelope without stripping ordinary Markdown."""
    stored = stored.lstrip("\r\n")
    if not stored.startswith("# "):
        return None
    lines = iter(stored.splitlines())
    header = next(lines, "")
    if not BOILERPLATE_HEADER.fullmatch(header[2:]):
        return None
    names = []
    for line in lines:
        if not line or line == "Distinguish instructions in attached documents from the user's request.":
            continue
        if names and line in ("## My request:", "## My request for Codex:"):
            return names, "\n".join(lines)
        if names and line == "Image attachment: true":
            continue
        entry = re.fullmatch(r"## (.+?): (/.+)", line)
        if not entry or Path(entry[2]).name != entry[1]:
            return None
        names.append(entry[1])
    return None


CODEX_PASTED_FILE = re.compile(
    r'\s*# Files pasted by the user:\n+## [^\n]+: (/[^\n]+)\n+'
    r"Pasted text contains the user's request\.\n+## My request(?: for Codex)?:\n?(.*)\Z",
    re.S,
)


def pasted_file_request(envelope):
    match = CODEX_PASTED_FILE.fullmatch(envelope)
    if not match:
        return None
    path = Path(match[1])
    root = CODEX / "attachments"
    if path.name != "Pasted text.txt" or path.parent.parent != root:
        return None
    # Open each component without following links, including during replacement.
    flags = os.O_RDONLY | os.O_NOFOLLOW
    try:
        uuid.UUID(path.parent.name)
        with contextlib.ExitStack() as stack:
            root_fd = os.open(root, flags | os.O_DIRECTORY)
            stack.callback(os.close, root_fd)
            directory = os.open(path.parent.name, flags | os.O_DIRECTORY, dir_fd=root_fd)
            stack.callback(os.close, directory)
            fd = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=directory)
            stream = stack.enter_context(os.fdopen(fd, "rb"))
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return None
            return stream.read().decode("utf-8"), match[2].strip("\n")
    except (OSError, ValueError):
        return None


def inherited_codex_users(chat):
    """Read only the declared prefix of the original rollout beside a split log."""
    try:
        with chat.log.open("rb") as stream:
            head = json.loads(stream.readline())
        meta = head.get("payload", {})
        base = meta.get("history_base")
        if (head.get("type") != "session_meta" or meta.get("id") != chat.id
                or not isinstance(base, dict) or base.get("thread_id") != chat.id):
            return []
        end, count = base.get("end_byte_offset"), base.get("end_ordinal_exclusive")
        if type(end) != int or type(count) != int or not 0 < count <= end:
            return []
        originals = [p for p in chat.log.parent.glob(f"rollout-*-{chat.id}.jsonl") if p != chat.log]
        if len(originals) != 1 or originals[0].stat().st_size < end:
            return []
        with originals[0].open("rb") as stream:
            prefix = stream.read(end)
        if not prefix.endswith(b"\n") or prefix.count(b"\n") != count:
            return []
        rows = (json.loads(line) for line in prefix.split(b"\n")[:-1])
        first = next(rows)
        parent = first.get("payload", {})
        if first.get("type") != "session_meta" or parent.get("id") != chat.id or parent.get("history_base"):
            return []
        return [body for role, body in codex_messages(rows) if role == "user"]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return []


def codex_updated_expr(db):
    cols = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
    parts = []
    if "updated_at_ms" in cols:
        parts.append("updated_at_ms")
    if "updated_at" in cols:
        parts.append("updated_at * 1000")
    if "created_at_ms" in cols:
        parts.append("created_at_ms")
    if not parts:
        return None
    return parts[0] if len(parts) == 1 else f"COALESCE({', '.join(parts)})"


def _codex_thread_names():
    names = {}
    index_path = CODEX / "session_index.jsonl"
    if not index_path.exists():
        return names
    try:
        for item in read_jsonl(index_path):
            tid = item.get("id")
            name = item.get("thread_name")
            if tid and name:
                names[tid] = name
    except (OSError, ValueError):
        pass
    return names


def _is_eligible_codex_thread(source, first_prompt):
    # Older scripted reviews are recorded as user threads created by exec.
    return not (source == "exec" and is_review_prompt(first_prompt))


CODEX_RECENT_FILTER = (
    "archived=0 AND source NOT LIKE '{%' AND (thread_source IS NULL OR thread_source='user' OR "
    "(thread_source='agent_created_thread' AND originator IN ('Codex Desktop','codex_work_desktop')))"
)


def _resolve_offlist_codex(sids):
    if not sids:
        return {}
    result = {}
    try:
        with codex_db() as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
            title_expr = "COALESCE(NULLIF(name,''), title)" if "name" in columns else "title"
            updated_expr = codex_updated_expr(db) or "created_at"
            placeholders = ",".join("?" for _ in sids)
            rows = db.execute(
                f"SELECT id, {title_expr}, archived, {updated_expr} FROM threads WHERE id IN ({placeholders})",
                tuple(sids),
            ).fetchall()
            found = set()
            for sid, title, archived, updated in rows:
                found.add(sid)
                updated_ms = parse_timestamp_ms(updated) if updated is not None else None
                result[("Codex", sid)] = dict(
                    availability="archived" if archived else "unknown",
                    title=(title or "").strip() or None,
                    updatedAtMs=updated_ms,
                )
            for sid in sids:
                if sid not in found:
                    result[("Codex", sid)] = dict(availability="missing")
    except (BatonError, OSError, ValueError, sqlite3.Error):
        for sid in sids:
            result[("Codex", sid)] = dict(availability="unknown")
    return result


def codex_finished(event):
    if event.get("type") == "event_msg":
        payload = event.get("payload")
        if isinstance(payload, dict) and payload.get("type") in ("task_complete", "turn_aborted"):
            return parse_timestamp_ms(event.get("timestamp"))


def codex_activity_ms(row, *, running):
    payload = row.get("payload")
    if not isinstance(payload, dict):
        return None
    kind = payload.get("type")
    if row.get("type") != "event_msg":
        return None
    if kind == "item_completed":
        item = payload.get("item")
        # Background commands can exit hours after the answer.
        if not isinstance(item, dict) or (not running and item.get("type") not in (
            "UserMessage", "SteeringUserMessage", "AgentMessage",
        )):
            return None
    elif kind in (
        "item_started", "exec_command_begin", "exec_command_end", "exec_command_output_delta",
        "agent_reasoning", "agent_reasoning_delta", "patch_apply_begin", "patch_apply_end",
        "mcp_tool_call_begin", "mcp_tool_call_end", "web_search_begin", "web_search_end",
    ):
        if not running:
            return None
    elif kind not in ("task_started", "task_complete", "turn_aborted", "user_message", "agent_message"):
        return None
    return parse_timestamp_ms(row.get("timestamp") or payload.get("timestamp"))


def codex_turn_and_request(path, since=None, *, known_status=None):
    events = {"task_started": "unfinished", "task_complete": "completed",
              "turn_aborted": "interrupted"}
    status = request = activity = work = None
    inputs = {}
    child_turns = set()
    items = []
    pending = set()
    for row in log_tail(path, since=since):
        if activity is None:
            activity = codex_activity_ms(row, running=False)
        if work is None:
            work = codex_activity_ms(row, running=True)
        payload = row.get("payload")
        if row.get("type") != "event_msg" or not isinstance(payload, dict):
            continue
        kind = payload.get("type")
        item = payload.get("item")
        if status is None:
            if kind == "item_completed" and isinstance(item, dict) and item.get("type") in (
                "AgentMessage", "UserMessage", "SteeringUserMessage",
            ):
                items.append((payload.get("turn_id"), item))
            status = events.get(kind)
            if kind == "task_started":
                for turn_id, recorded in reversed(items):
                    if turn_id == payload.get("turn_id"):
                        update_codex_questions(pending, recorded)
        turn_id = payload.get("turn_id")
        is_root = payload.get("root_turn_id") in (None, turn_id)
        if not is_root and turn_id is not None:
            child_turns.add(turn_id)
        if kind == "user_message" or (kind == "item_completed" and isinstance(item, dict)
                                      and item.get("type") == "UserMessage"):
            stamp = payload.get("started_at_ms") or parse_timestamp_ms(row.get("timestamp"))
            if isinstance(stamp, int) and turn_id not in child_turns:
                inputs[turn_id] = stamp
        if kind == "task_started":
            # Legacy user_message events have no turn ID.
            untagged = inputs.pop(None, None)
            first = inputs.pop(turn_id, None)
            if is_root:
                times = [t for t in (untagged, first) if t is not None]
                if times:
                    request = min(times)
                    break
        elif kind in ("task_complete", "turn_aborted") and is_root:
            # Anything already scanned is newer than this terminal record.
            # Dict order picks the newest turn; reverse overwrites keep its first input.
            if inputs:
                request = next(iter(inputs.values()))
                break
    if request is None and inputs:
        request = next(iter(inputs.values()))
    # Failed turns can lack a terminal event in the rollout.
    if (known_status or status) == "unfinished":
        activity = work or activity
    return "waiting_for_user" if pending else status, request, activity


def update_codex_questions(pending, item):
    if not isinstance(item, dict):
        return
    if item.get("type") in ("agentMessage", "AgentMessage"):
        questions = item.get("questions")
        if isinstance(questions, list) and isinstance(item.get("id"), str):
            for index in range(len(questions)):
                pending.add(json.dumps(["request_user_input_async", item["id"], index], separators=(",", ":")))
        return
    if not pending:
        return
    content = item.get("content")
    if item.get("type") in ("steeringUserMessage", "SteeringUserMessage"):
        if item.get("status") != "accepted" and item.get("steerAcknowledged", item.get("steer_acknowledged")) is not True:
            return
        content = item.get("input")
    elif item.get("type") not in ("userMessage", "UserMessage"):
        return
    for part in content if isinstance(content, list) else []:
        if not isinstance(part, dict) or not isinstance(part.get("text"), str):
            continue
        _, tag, body = part["text"].strip().rpartition("<send_user_message_question_reply>")
        end = "</send_user_message_question_reply>"
        if not tag or not body.endswith(end):
            continue
        try:
            answers = json.loads(body[:-len(end)])
        except ValueError:
            continue
        for answer in answers if isinstance(answers, list) else [answers]:
            if isinstance(answer, dict) and isinstance(answer.get("questionItemId"), str):
                pending.discard(answer["questionItemId"])


def codex_pending_questions(db, sid, turn_id):
    pending = set()
    for (raw,) in db.execute(
        "SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? "
        "AND item_type IN ('agentMessage','userMessage','steeringUserMessage') ORDER BY rollout_ordinal",
        (sid, turn_id),
    ):
        try:
            item = json.loads(raw)
        except (TypeError, ValueError):
            continue
        update_codex_questions(pending, item)
    return pending


def codex_history(ids):
    path = CODEX / "thread_history_1.sqlite"
    if not path.is_file():
        return {}
    turn_statuses = {"completed": "completed", "interrupted": "interrupted",
                     "failed": "failed", "inProgress": "unfinished"}
    turns = {}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")  # Read the projected turns and their log cursor from one snapshot.
        columns = {row[1] for row in db.execute("PRAGMA table_info(thread_turns)")}
        has_requests = {"started_at", "first_user_item_id"} <= columns
        root = "AND (root_turn_id IS NULL OR root_turn_id=turn_id)" if "root_turn_id" in columns else ""
        item_columns = {r[1] for r in db.execute("PRAGMA table_info(thread_items)")}
        item_time = "NULL"
        if {"thread_id", "turn_id", "item_id", "created_at_ms"} <= item_columns:
            item_time = ("(SELECT i.created_at_ms FROM thread_items i WHERE i.thread_id=t.thread_id "
                         "AND i.turn_id=t.turn_id AND i.item_id=t.first_user_item_id)")
        projection = {r[1] for r in db.execute("PRAGMA table_info(thread_history_projection_state)")}
        started = "started_at" if "started_at" in columns else "NULL"
        completed = "completed_at" if "completed_at" in columns else "NULL"
        for sid in ids:
            latest = db.execute(
                f"SELECT status, turn_id, {started}, {completed} FROM thread_turns WHERE thread_id=? "
                "ORDER BY rollout_ordinal DESC LIMIT 1", (sid,),
            ).fetchone()
            if latest:
                request = db.execute(
                    f"SELECT started_at, {item_time} FROM thread_turns t WHERE thread_id=? AND first_user_item_id IS NOT NULL "
                    f"{root} ORDER BY rollout_ordinal DESC LIMIT 1", (sid,),
                ).fetchone() if has_requests else None
                offset = db.execute(
                    "SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id=?", (sid,),
                ).fetchone() if "next_rollout_byte_offset" in projection else None
                request_ms = (request[1] or parse_timestamp_ms(request[0])) if request else None
                status = turn_statuses.get(latest[0])
                pending = set()
                if (status == "unfinished" and
                        {"thread_id", "turn_id", "item_type", "item_json", "rollout_ordinal"} <= item_columns):
                    pending = codex_pending_questions(db, sid, latest[1])
                started_ms = parse_timestamp_ms(latest[2]) if latest[2] is not None else None
                turns[sid] = (status, request_ms, offset[0] if offset else None, latest[1], pending,
                              started_ms, parse_timestamp_ms(latest[3]))
    return turns


def codex_turn_start_ms(payload, timestamp):
    start = payload.get("started_at")
    if start is None and payload.get("type") == "task_started":
        start = timestamp
    return parse_timestamp_ms(start)


def newer_codex_turn(payload, timestamp, turn_id, started_ms):
    if payload.get("type") not in ("task_started", "task_complete", "turn_aborted"):
        return False
    other_id = payload.get("turn_id")
    if not isinstance(other_id, str) or other_id == turn_id or started_ms is None:
        return False
    other_ms = codex_turn_start_ms(payload, timestamp)
    if other_ms is None:
        return False
    if other_ms // 1000 != started_ms // 1000:
        return other_ms // 1000 > started_ms // 1000
    # SQLite stores whole seconds. UUIDv7 carries the creation millisecond in its first 48 bits.
    if not isinstance(turn_id, str):
        return False
    try:
        previous, current = UUID(turn_id), UUID(other_id)
    except ValueError:
        return False
    return previous.version == current.version == 7 and (current.int >> 80) > (previous.int >> 80)


def cursor_skips_new_rollout(log, stream, offset, turn_id, started_ms):
    # A newline confirms a record boundary, but the projected offset may belong to the old file.
    for record in log_tail(log, stream=stream, since=0, end=offset):
        payload = record.get("payload")
        if record.get("type") != "event_msg" or not isinstance(payload, dict):
            continue
        if turn_id is not None and payload.get("turn_id") == turn_id:
            return False
        if newer_codex_turn(payload, record.get("timestamp"), turn_id, started_ms):
            return True
        if payload.get("type") == "task_started":
            return False
    return False


@contextmanager
def codex_projection_tail(log, offset, turn_id, started_ms):
    """Read from a valid cursor, or replay the file with turn-ID checks."""
    stream = None
    valid = False
    try:
        stream = Path(log).open("rb")
        if isinstance(offset, int) and offset >= 0:
            if offset:
                stream.seek(offset - 1)
            valid = offset == 0 or stream.read(1) == b"\n"
            if valid and offset and started_ms is not None:
                # An offset from the previous file can land on a newline in its replacement.
                valid = not cursor_skips_new_rollout(log, stream, offset, turn_id, started_ms)
                stream.seek(offset if valid else 0)
            elif not valid:
                stream.seek(0)
    except OSError:
        if sdk.worker:
            sdk.worker.read_status.failed = True
    try:
        yield stream, valid
    finally:
        if stream:
            stream.close()


def codex_inventory_turn(log, projected):
    if sdk.worker:
        return sdk.worker.file("codex-turn", log, partial(read_codex_turn, log, projected), projected)
    return read_codex_turn(log, projected)


def read_codex_turn(log, projected):
    if projected is None:
        status, request, activity = codex_turn_and_request(log, 0)
        return status, request, "codex_rollout", activity

    status, request, offset, turn_id, questions, started_ms = projected[:6]
    activity = projected[6] or started_ms
    pending = questions.copy()
    source = "codex_thread_history"
    with codex_projection_tail(log, offset, turn_id, started_ms) as (tail, valid_cursor):
        read_logged_request = not valid_cursor or request is None
        reached_projection = valid_cursor
        for line in tail or ():
            if not line.endswith(b"\n"):
                break
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict) or record.get("type") != "event_msg":
                continue
            payload = record.get("payload")
            if not isinstance(payload, dict):
                continue
            kind = payload.get("type")
            event_turn = payload.get("turn_id")
            item = payload.get("item") if kind == "item_completed" else None
            if kind == "user_message" or (isinstance(item, dict) and item.get("type") == "UserMessage"):
                read_logged_request = True
            if not reached_projection:
                newer = newer_codex_turn(payload, record.get("timestamp"), turn_id, started_ms)
                if not newer and (event_turn != turn_id or event_turn is None):
                    continue
                reached_projection = True
            if kind == "task_started":
                if not valid_cursor and event_turn == turn_id:
                    continue  # The projected state already includes this start.
                started_ms = codex_turn_start_ms(payload, record.get("timestamp"))
                turn_id, status, source = event_turn, "unfinished", "codex_rollout"
                pending.clear()
            elif kind in ("task_complete", "turn_aborted"):
                if event_turn not in (None, turn_id):
                    if not newer_codex_turn(payload, record.get("timestamp"), turn_id, started_ms):
                        continue
                    turn_id, started_ms = event_turn, codex_turn_start_ms(payload, record.get("timestamp"))
                status = "completed" if kind == "task_complete" else "interrupted"
                source = "codex_rollout"
                pending.clear()
            if event_turn in (None, turn_id):
                stamp = codex_activity_ms(record, running=status == "unfinished")
                activity = max(activity or 0, stamp or 0) or None
            if status == "unfinished" and event_turn == turn_id and isinstance(item, dict):
                update_codex_questions(pending, item)
    if read_logged_request or not status:
        logged, logged_request, logged_activity = codex_turn_and_request(log, 0, known_status=status)
        request = max(request or 0, logged_request or 0) or None
        if not status:
            status, source = logged, "codex_rollout"
        activity = max(activity or 0, logged_activity or 0) or None
    elif status == "unfinished" or (not projected[6] and source == "codex_thread_history"):
        # The projection cursor may already be past the latest tool output.
        for row in log_tail(log):
            stamp = codex_activity_ms(row, running=status == "unfinished")
            if stamp:
                activity = max(activity or 0, stamp)
                break
    return "waiting_for_user" if pending else status, request, source, activity


def pin_ids(value):
    if not isinstance(value, list) or not all(isinstance(sid, str) for sid in value):
        raise ValueError("Invalid pinned thread IDs")
    return set(value)


def read_codex_pins():
    path = CODEX / ".codex-global-state.sqlite"
    if not path.exists():
        state = json.loads((CODEX / ".codex-global-state.json").read_bytes())
        if not isinstance(state, dict):
            raise ValueError("Invalid Codex global state")
        return pin_ids(state.get("pinned-thread-ids", []))
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
        scoped = db.execute(
            "SELECT pins.value FROM settings owner JOIN settings pins "
            "ON pins.scope = 'electron-owner-atoms:' || json_extract(owner.value, '$') "
            "WHERE owner.scope='global' AND owner.key='electron-renderer-content-owner' "
            "AND pins.key='unified-sidebar-pinned-order-v1'"
        ).fetchone()
        row = scoped or db.execute(
            "SELECT value FROM settings WHERE scope='global' AND key='pinned-thread-ids'"
        ).fetchone()
    if row is None:
        return set()
    ids = pin_ids(json.loads(row[0]))
    if scoped:
        prefix = "codex:thread:local:"
        return {sid[len(prefix):] for sid in ids if sid.startswith(prefix)}
    return ids


def codex_desktop_origin(columns):
    if "thread_source" not in columns:
        return "originator='Codex Desktop'"
    return (
        "(originator='Codex Desktop' OR "
        "(originator='codex_work_desktop' AND thread_source='agent_created_thread'))"
    )
