"""Desktop adapter. Run with a single v1 request or --worker (JSON lines)."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, os.environ["BATON_BACKEND"])
import adapter_sdk as sdk
from external import BatonError
from collections import Counter, defaultdict
from adapter_sdk import (
    LogAdapter, InventoryAdapter, HOME,
    READ_ERRORS, Session, UnexpectedShape, attach_sides, entry, fingerprint, folder_repository,
    include_log_activity, log_tail, native, session, side_entry, side_finished_at,
    starts_with_review_prompt, text_blocks, valid_id
)
import diagnostics, hashlib, json, re, subprocess, time, uuid
from baton_common import parse_timestamp_ms, same_workspace
from functools import partial
from urllib.parse import urlencode

PROJECTS = HOME / ".claude/projects"
DESKTOP = HOME / "Library/Application Support/Claude/claude-code-sessions"
def claude_text(role, content):
    if role != "user":
        return text_blocks(content)
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    parts = []
    for block in content:
        if block.get("type") != "text":
            continue
        text = block["text"]
        if re.fullmatch(r"<system-reminder>.*</system-reminder>\s*", text, re.S):
            continue
        paste = re.fullmatch(
            r'\n\n<pasted_content id="([^"]+)">\n(.*)\n</pasted_content id="\1">\n?',
            text,
            re.S,
        )
        parts.append(paste[2] if paste else text)
    return "\n".join(parts)


def claude_inspect(rows):
    messages = []
    times = []
    last_event_ms = None
    active_since_ms = None
    in_progress = False
    for row in rows:
        ts = parse_timestamp_ms(row.get("timestamp") or row.get("created_at") or row.get("createdAt"))
        if ts is not None:
            last_event_ms = ts
        role = row.get("type")
        if (
            role not in ("user", "assistant")
            or row.get("isSidechain")
            or row.get("isMeta")
        ):
            continue
        msg = row.get("message", {})
        if role == "assistant" and msg.get("stop_reason") == "tool_use":
            in_progress = True
            active_since_ms = active_since_ms or ts
            continue
        if msg.get("role") == role:
            text = claude_text(role, msg.get("content", []))
            if text:
                messages.append((role, text))
                times.append(ts)
                if role == "user":
                    in_progress = True
                    active_since_ms = ts
                else:
                    in_progress = False
                    active_since_ms = None
    return dict(
        messages=messages,
        times=times,
        last_event_ms=last_event_ms,
        active_since_ms=active_since_ms,
        in_progress=in_progress,
    )


def claude_messages(rows):
    for row in rows:
        role = row.get("type")
        if (
            role not in ("user", "assistant")
            or row.get("isSidechain")
            or row.get("isMeta")
        ):
            continue
        msg = row.get("message", {})
        if role == "assistant" and msg.get("stop_reason") == "tool_use":
            continue
        if msg.get("role") == role:
            text = claude_text(role, msg.get("content", []))
            if text:
                yield role, text


def claude_session(value, metadata, logs_by_id=None):
    cli_id = str(uuid.UUID(metadata["cliSessionId"]))
    logs = (
        list(PROJECTS.glob("*/" + cli_id + ".jsonl"))
        if logs_by_id is None
        else logs_by_id.get(cli_id, ())
    )
    if len(logs) == 1 and metadata["sessionId"] == value:
        return Session(
            "Claude", value, metadata.get("title") or "Claude", metadata["cwd"],
            logs[0], metadata.get("originCwd") or "",
        )
    raise BatonError("Claude のローカル会話ログを特定できません。")


def start_claude(cwd):
    url = "claude://code/new?" + urlencode({"folder": cwd})
    subprocess.run(
        ["/usr/bin/open", "-b", "com.anthropic.claudefordesktop", url], check=True
    )


def recent_claude_sessions():
    paths = list(DESKTOP.rglob("local_*.json"))
    path_counts = Counter(path.stem for path in paths)
    activity = []
    for path in paths:
        if path_counts[path.stem] != 1:
            continue
        try:
            valid_id("Claude", path.stem)
            metadata = json.loads(path.read_bytes())
            if not isinstance(metadata, dict) or metadata.get("isArchived") or not metadata.get("cliSessionId"):
                continue
            timestamp = metadata.get("lastActivityAt") or metadata.get("createdAt")
            if not isinstance(timestamp, int):
                timestamp = path.stat().st_mtime_ns // 1_000_000
            activity.append((timestamp, path.stem, metadata))
        except (BatonError, OSError, ValueError):
            continue
    # Index the log paths once. Globbing for each session repeats the scan of
    # every project directory, including for sessions whose log is missing.
    logs_by_id = defaultdict(list)
    for log in PROJECTS.glob("*/*.jsonl"):
        logs_by_id[log.stem].append(log)
    for _, sid, metadata in sorted(activity, reverse=True):
        try:
            target = claude_session(sid, metadata, logs_by_id)
            if target.log.is_file():
                yield target
        except (BatonError, OSError, ValueError, KeyError, TypeError, AttributeError):
            continue


def _resolve_offlist_claude(sids):
    if not sids:
        return {}
    result = {}
    try:
        if not DESKTOP.is_dir():
            for sid in sids:
                result[("Claude", sid)] = dict(availability="unknown")
            return result
        for sid in sids:
            matches = list(DESKTOP.rglob(sid + ".json"))
            if len(matches) == 1:
                try:
                    metadata = json.loads(matches[0].read_bytes())
                except (OSError, ValueError):
                    result[("Claude", sid)] = dict(availability="unknown")
                    continue
                if isinstance(metadata, dict):
                    archived = metadata.get("isArchived") is True
                    title = (metadata.get("title") or "").strip() or None
                    updated = metadata.get("lastActivityAt") or metadata.get("createdAt")
                    result[("Claude", sid)] = dict(
                        availability="archived" if archived else "unknown",
                        title=title,
                        updatedAtMs=parse_timestamp_ms(updated) if updated is not None else None,
                    )
                else:
                    result[("Claude", sid)] = dict(availability="unknown")
            elif not matches:
                result[("Claude", sid)] = dict(availability="missing")
            else:
                result[("Claude", sid)] = dict(availability="unknown")
    except (BatonError, OSError, ValueError):
        for sid in sids:
            result.setdefault(("Claude", sid), dict(availability="unknown"))
    return result


class ClaudeAdapter(LogAdapter):
    provider = "Claude"
    legacy_peer = "Codex"
    id_prefix = "local_"
    open_url = "claude://code/continue?session="

    def extract(self, rows):
        return list(claude_messages(rows))

    def inspect_rows(self, rows):
        return claude_inspect(rows)

    def verify(self, sid):
        native("select", self.provider, sid, body=session(self.provider, sid).title)
        return sid

    def open(self, sid, *, board=False, title=None):
        self.deep_link(sid)
        if board:
            native("select", self.provider, sid, body=title)

    def recent(self):
        for target in recent_claude_sessions():
            if not starts_with_review_prompt(target, claude_messages):
                yield target

    def lookup(self, value):
        provider = self.provider
        matches = list(DESKTOP.rglob(value + ".json"))
        if len(matches) == 1:
            return claude_session(value, json.loads(matches[0].read_bytes()))
        raise BatonError(f"{provider} のローカル会話ログを特定できません。")

    def candidates(self, pair, packet, since):
        root_cache = {}
        since_margin = max(0, since - 5000) if since is not None else None
        ids = []
        if not DESKTOP.exists():
            return ids
        for path in DESKTOP.rglob("local_*.json"):
            try:
                mtime_ms = path.stat().st_mtime_ns // 1_000_000
                meta = json.loads(path.read_bytes())
                last_ms = max(
                    mtime_ms,
                    meta.get("lastActivityAt") or 0,
                    meta.get("createdAt") or 0,
                )
                if since_margin is not None and last_ms < since_margin:
                    continue
                cwds = [c for c in (meta.get("originCwd"), meta.get("cwd")) if c]
                if any(same_workspace(pair["cwd"], c, root_cache=root_cache) for c in cwds):
                    ids.append(meta["sessionId"])
            except (ValueError, OSError, KeyError):
                continue
        return ids

    def broad_candidates(self, pair, since, limit):
        since_margin = max(0, since - 5000) if since is not None else None
        if not DESKTOP.exists():
            return []
        recent = []
        for path in DESKTOP.rglob("local_*.json"):
            try:
                mtime_ms = path.stat().st_mtime_ns // 1_000_000
                meta = json.loads(path.read_bytes())
                last_ms = max(
                    mtime_ms,
                    meta.get("lastActivityAt") or 0,
                    meta.get("createdAt") or 0,
                )
                if since_margin is not None and last_ms < since_margin:
                    continue
                recent.append((last_ms, meta["sessionId"]))
            except (ValueError, OSError, KeyError):
                continue
        recent.sort(reverse=True)
        return [sid for _, sid in recent[:limit]]

    def load_recent(self, sid, known_active):
        matches = list(DESKTOP.rglob(sid + ".json"))
        if len(matches) != 1:
            return None
        metadata = json.loads(matches[0].read_bytes())
        if (
            not isinstance(metadata, dict)
            or metadata.get("isArchived")
            or not metadata.get("cliSessionId")
        ):
            return None
        target = claude_session(sid, metadata)
        if not (target.log and target.log.is_file()):
            return None
        return None if starts_with_review_prompt(target, claude_messages) else target

    def archive_identity(self, sid):
        # The native helper checks the Code tab URL again immediately before pressing Archive.
        return sid

    def archive_state(self, sid):
        paths = list(DESKTOP.rglob(sid + ".json"))
        data = claude_metadata(paths[0]) if len(paths) == 1 else {}
        spawned = data.get("spawnedFrom")
        title = data.get("title") or ""
        if (data.get("sessionId") != sid or data.get("scheduledTaskId") or data.get("btwLoweredFrom")
                or isinstance(spawned, dict) and spawned.get("btw") is True
                or not isinstance(title, str) or title.strip().casefold().startswith("btw:")
                or not isinstance(data.get("isArchived"), bool)):
            raise BatonError("Claude の対象会話を確認できません。")
        return data["isArchived"], title

    def is_archived(self, sid):
        matches = list(DESKTOP.rglob(sid + ".json"))
        if len(matches) == 1:
            metadata = json.loads(matches[0].read_bytes())
            return isinstance(metadata, dict) and metadata.get("isArchived") is True
        return False

    def resolve_offlist(self, sids):
        return _resolve_offlist_claude(sids)

    def new_target(self, cwd, project):
        return cwd, [], None

    def start(self, cwd, token, extra, params):
        start_claude(cwd)

def claude_finished(event):
    if event.get("isSidechain") or event.get("isMeta"):
        return None
    message = event.get("message")
    if not isinstance(message, dict):
        return None
    if event.get("type") == "assistant" and (
            message.get("stop_reason") in ("end_turn", "stop_sequence") or event.get("isApiErrorMessage")):
        return parse_timestamp_ms(event.get("timestamp"))
    if event.get("type") == "user" and claude_text("user", message.get("content", "")).strip() in CLAUDE_INTERRUPTS:
        return parse_timestamp_ms(event.get("timestamp"))


CLAUDE_INTERRUPTS = {"[Request interrupted by user]", "[Request interrupted by user for tool use]"}


def claude_turn_and_request(path):
    status = request = reply_at = None
    resolved_tools = set()
    latest_assistant = None
    synthetic_response = None
    local_command_output = False
    for row in log_tail(path, since=0):
        if row.get("isSidechain") or row.get("isMeta"):
            continue
        message = row.get("message")
        if row.get("type") not in ("assistant", "user") or not isinstance(message, dict):
            continue
        content = message.get("content", [])
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        # Only the latest substantive event can supply the reply hint. Never
        # reach past a later request, tool call, interruption or failed turn.
        if (status is None and latest_assistant is None and synthetic_response is None
                and row["type"] == "assistant" and message.get("role") == "assistant"
                and message.get("stop_reason") in ("end_turn", "stop_sequence")
                and not row.get("isApiErrorMessage") and message.get("model") != "<synthetic>"):
            text = content if isinstance(content, str) else "".join(
                b["text"] for b in blocks if b.get("type") == "text" and isinstance(b.get("text"), str))
            if text.strip() and text.strip() != "No response requested.":
                reply_at = parse_timestamp_ms(row.get("timestamp"))
        if synthetic_response is not None:
            # The synthetic assistant reply is also used after normal tool
            # results. Only its preceding interruption changes its meaning.
            if (row.get("type") == "user"
                    and synthetic_response.get("parentUuid") in (None, row.get("uuid"))
                    and claude_text("user", content).strip() in CLAUDE_INTERRUPTS):
                status = status or "interrupted"
            else:
                status = status or "completed"
            synthetic_response = None
        if row.get("type") == "assistant":
            local_command_output = False
            stop = message.get("stop_reason")
            if request is not None and (stop in ("end_turn", "stop_sequence") or row.get("isApiErrorMessage")):
                break
            if (stop == "stop_sequence" and message.get("model") in (None, "<synthetic>")
                    and claude_text("assistant", content).strip() == "No response requested."):
                synthetic_response = row
                continue
            message_id = message.get("id") or row.get("uuid") or object()
            if latest_assistant is None:
                latest_assistant = message_id
            if (request is None and stop == "tool_use" and latest_assistant == message_id
                    and status in (None, "unfinished")
                    and any(b.get("type") == "tool_use" and b.get("name") == "AskUserQuestion"
                            and b.get("id") and b["id"] not in resolved_tools for b in blocks)):
                status = "waiting_for_user"
            if stop in ("end_turn", "stop_sequence"):
                status = status or "completed"
            if stop == "tool_use":
                status = status or "unfinished"
        if row.get("type") == "user":
            resolved_tools.update(b.get("tool_use_id") for b in blocks if b.get("type") == "tool_result")
            if message.get("role") != "user" or not isinstance(content, (str, list)):
                status = status or "unfinished"
                continue
            text = claude_text("user", content).strip()
            if text in CLAUDE_INTERRUPTS:
                if request is not None:
                    break
                status = status or "interrupted"
                if latest_assistant is None:
                    latest_assistant = "interrupted"
                continue
            status = status or "unfinished"
            if row.get("promptSource") == "system" or row.get("isCompactSummary"):
                continue
            if any(text.startswith(f"<{tag}>") and text.endswith(f"</{tag}>")
                   for tag in ("local-command-stdout", "local-command-stderr")):
                local_command_output = True
                continue
            # In reverse order a local command's output precedes its invocation.
            local_invocation = local_command_output and text.startswith(("<command-name>", "<command-message>"))
            local_command_output = False
            if local_invocation or (text.startswith("<task-notification>") and text.endswith("</task-notification>")):
                continue
            if text:
                request = parse_timestamp_ms(row.get("timestamp")) or request
    return status or ("completed" if synthetic_response is not None else None), request, reply_at


def claude_finished_notification(row):
    if row.get("type") == "queue-operation" and row.get("operation") == "enqueue":
        content = row.get("content")
    elif row.get("type") == "user":
        message = row.get("message")
        if not isinstance(message, dict):
            return None
        content = message.get("content")
        if isinstance(content, list):
            content = "\n".join(b["text"] for b in content if isinstance(b, dict)
                                and b.get("type") == "text" and isinstance(b.get("text"), str))
    else:
        return None
    if not isinstance(content, str) or not content.startswith("<task-notification>"):
        return None
    header = content.partition("<summary>")[0]
    task = re.match(r"<task-notification>\s*<task-id>([^<>]+)</task-id>", header)
    if task and re.search(r"<status>(completed|failed|stopped|killed)</status>", header):
        return task[1]
    return None


def claude_subagent_activity(log):
    if sdk.worker:
        dependencies = []
        for meta in sorted(log.with_suffix("").joinpath("subagents").glob("agent-*.meta.json")):
            transcript = meta.with_name(meta.name.removesuffix(".meta.json") + ".jsonl")
            try:
                stat = fingerprint(meta)
                child = fingerprint(transcript) if transcript.is_file() else None
                active = time.time_ns() - max(stat[3], child[3] if child else 0) < 900_000_000_000
                dependencies.append((meta, stat, child, active))
            except OSError:
                return read_claude_activity(log)
        return sdk.worker.file("claude-activity", log, partial(read_claude_activity, log), dependencies)
    return read_claude_activity(log)


def read_claude_activity(log):
    activity = {}
    for path in log.with_suffix("").joinpath("subagents").glob("agent-*.meta.json"):
        try:
            meta = json.loads(path.read_bytes())
            if not isinstance(meta, dict) or meta.get("spawnDepth") != 1 or not meta.get("toolUseId"):
                continue
            if meta.get("finished") is True or meta.get("stoppedByUser") is True or meta.get("requestShape") == "foreground":
                continue
            updated = path.stat().st_mtime_ns
            transcript = path.with_name(path.name.removesuffix(".meta.json") + ".jsonl")
            if transcript.is_file():
                updated = max(updated, transcript.stat().st_mtime_ns)
            agent_id = path.name.removeprefix("agent-").removesuffix(".meta.json")
            activity[agent_id] = updated // 1_000_000
        except OSError:
            if sdk.worker:
                sdk.worker.read_status.failed = True
            continue
        except ValueError:
            continue
    # Older children already expire on the board. Only check recent candidates
    # for terminal events, stopping at their launches in the reverse scan.
    pending = {aid for aid, ts in activity.items() if time.time() * 1000 - ts < 15 * 60_000}
    if not pending:
        return list(activity.values())
    for row in log_tail(log, since=0):
        if row.get("isSidechain"):
            continue
        result = row.get("toolUseResult")
        if row.get("type") == "user" and isinstance(result, dict):
            agent_id = result.get("agentId")
            if agent_id in pending and result.get("status") == "completed":
                activity.pop(agent_id)
                pending.remove(agent_id)
            if result.get("status") == "async_launched":
                pending.discard(result.get("agentId"))
            aid = result.get("task_id")
            if aid in pending and result.get("task_type") == "local_agent" and (
                    str(result.get("message")).startswith(f"Successfully stopped task: {aid}")):
                activity.pop(aid)
                pending.remove(aid)
        finished_id = claude_finished_notification(row)
        if finished_id in pending:
            activity.pop(finished_id)
            pending.remove(finished_id)
        attachment = row.get("attachment")
        if isinstance(attachment, dict) and attachment.get("type") == "task_status":
            aid = attachment.get("taskId")
            if aid in pending and attachment.get("status") in ("completed", "failed", "stopped", "killed"):
                activity.pop(aid)
                pending.remove(aid)
        if not pending:
            break
    return list(activity.values())


def claude_metadata(path):
    data = json.loads(path.read_bytes())
    fields = ("sessionId", "bridgeSessionIds", "isArchived", "title", "spawnedFrom", "scheduledTaskId", "btwLoweredFrom",
              "originCwd", "cwd", "lastActivityAt", "lastFocusedAt", "createdAt", "isStarred", "cliSessionId", "forkedFromSessionId")
    if not isinstance(data, dict):
        raise UnexpectedShape("claude.metadata", "Claude の会話情報の形式を確認できません。",
                              "object with sessionId", data)
    return {key: data[key] for key in fields if key in data}


def claude_sessions(include_archived, title_counts=None, offlist_meta=None, log_paths=None, replies=None):
    if not DESKTOP.is_dir():
        raise FileNotFoundError
    paths = list(DESKTOP.rglob("local_*.json"))
    counts = Counter(path.stem for path in paths)
    logs = {}
    for log in PROJECTS.glob("*/*.jsonl"):
        logs[log.stem] = log if log.stem not in logs else None
    sessions = []
    sides = []
    skipped = 0
    schema_error = None
    for path in paths:
        try:
            metadata = (sdk.worker.file("claude-meta", path, partial(claude_metadata, path))
                        if sdk.worker and path.is_file() else claude_metadata(path))
            if "sessionId" not in metadata:
                schema_error = dict(stage="claude.metadata", message="Claude の会話情報で識別項目を確認できません。",
                                    expected=["sessionId"], observed=dict(present=sorted(metadata)))
                raise KeyError("sessionId")
            title = metadata.get("title") or ""
            if title_counts is not None and isinstance(title, str) and title:
                title_counts[title] += 1
            sid = valid_id("Claude", path.stem)
            if counts[path.stem] != 1 or metadata["sessionId"] != sid:
                raise ValueError
            archived = metadata.get("isArchived")
            archived = archived if isinstance(archived, bool) else None
            updated = metadata.get("lastActivityAt") or metadata.get("createdAt")
            if archived is True and not include_archived:
                if offlist_meta is not None:
                    offlist_meta[sid] = dict(
                        availability="archived",
                        title=title.strip() or None,
                        updatedAtMs=parse_timestamp_ms(updated),
                    )
                continue
            spawned = metadata.get("spawnedFrom")
            # Claude also marks ordinary forks as sideSession. Only /btw chats share the parent card.
            is_side = isinstance(spawned, dict) and spawned.get("btw") is True
            if metadata.get("scheduledTaskId") or (is_side and archived):
                if offlist_meta is not None:
                    offlist_meta[sid] = dict(
                        availability="archived" if archived is True else "unknown",
                        title=title.strip() or None,
                        updatedAtMs=parse_timestamp_ms(updated),
                    )
                continue
            if not is_side and (metadata.get("btwLoweredFrom") or title.strip().casefold().startswith("btw:")):
                if offlist_meta is not None:
                    offlist_meta[sid] = dict(
                        availability="unknown",
                        title=title.strip() or None,
                        updatedAtMs=parse_timestamp_ms(updated),
                    )
                continue
            folder = metadata.get("originCwd") or metadata.get("cwd")
            if is_side:
                if offlist_meta is not None:
                    offlist_meta[sid] = dict(
                        availability="unknown",
                        title=title.strip() or None,
                        updatedAtMs=parse_timestamp_ms(updated),
                    )
                row = side_entry(sid, updated)
                tab_title = re.sub(r"^btw:\s*", "", title.strip(), flags=re.IGNORECASE)
                if tab_title:
                    row["sideTabKey"] = hashlib.sha256(tab_title.encode()).hexdigest()
            else:
                row = entry(sid, title, [folder] if folder else [], updated, archived)
                bridges = metadata.get("bridgeSessionIds")
                if isinstance(bridges, list) and bridges and isinstance(bridges[-1], str):
                    if re.fullmatch(r"session_[a-zA-Z0-9]{24}", bridges[-1]):
                        row["bridgeSessionId"] = bridges[-1]
                row["pinned"] = metadata.get("isStarred") is True
                cwd = metadata.get("cwd")
                if cwd and cwd != folder and (repo := folder_repository(cwd)):
                    if repo not in row["repositories"]:
                        row["repositories"].append(repo)
            log = logs.get(metadata.get("cliSessionId"))
            if archived is not True and log:
                if log_paths is not None:
                    log_paths["Claude", sid] = log
                turn, row["requestAtMs"], reply_at = (
                    sdk.worker.file("claude-turn", log, partial(claude_turn_and_request, log))
                    if sdk.worker else claude_turn_and_request(log))
                if not is_side and archived is False and turn == "completed" and reply_at and replies is not None:
                    focused = parse_timestamp_ms(metadata.get("lastFocusedAt"))
                    if focused and focused < reply_at <= time.time_ns() // 1_000_000:
                        replies.add(sid)
                if is_side and turn in ("unfinished", "waiting_for_user"):
                    include_log_activity(row, log)
                if activity := claude_subagent_activity(log):
                    row["subagentActivityAtMs"] = activity
                if turn:
                    row.update(lastTurn=turn, lastTurnSource="claude_transcript")
            if is_side:
                if log and row["lastTurn"] in ("completed", "interrupted", "failed"):
                    row["finishedAtMs"] = side_finished_at("Claude", log, claude_finished)
                parent = spawned.get("sessionId") or metadata.get("forkedFromSessionId")
                if isinstance(parent, str):
                    sides.append((parent, row))
            else:
                sessions.append(row)
        except READ_ERRORS as error:
            if isinstance(error, UnexpectedShape):
                schema_error = error.raw
            skipped += 1
            if offlist_meta is not None:
                offlist_meta[path.stem] = dict(availability="unknown")
    attach_sides(sessions, sides)
    if schema_error:
        diagnostics.record("Claude", "local_store", "inventory", schema_error)
    elif len(paths) > skipped:
        diagnostics.resolved("Claude", "local_store", "claude.metadata")
    warnings = ["claude_desktop_live_status_unavailable"]
    if skipped:
        warnings.append(f"claude_metadata_skipped:{skipped}")
    return sessions, warnings


class ClaudeInventory(InventoryAdapter):
    sidebar = True
    ambiguous_titles = True

    def load(self, archived):
        self.titles = Counter()
        self.replies = set()
        return claude_sessions(archived, title_counts=self.titles, offlist_meta=self.offlist,
                               log_paths=self.paths, replies=self.replies)

    def resolve(self, sids):
        return {("Claude", sid): self.offlist.get(sid) or dict(availability="missing") for sid in sids}

    def unread(self, result, states):
        add_claude_unread(result, states, self.titles)
        for row in result["sessions"]:
            if row["unread"] is None and row["id"] in self.replies and row["id"] != self.foreground_id:
                row["unreadSource"] = "claude_reply_after_focus"

    @staticmethod
    def linked_title(sid, confirmed_archives):
        if not DESKTOP.is_dir():
            raise FileNotFoundError("Claude の会話情報を読み込めません。")
        paths = list(DESKTOP.rglob(sid + ".json"))
        if len(paths) != 1:
            return None
        data = claude_metadata(paths[0])
        title = data.get("title") or ""
        spawned = data.get("spawnedFrom")
        if (data["sessionId"] != sid or data.get("isArchived") is True or data.get("scheduledTaskId")
                or isinstance(spawned, dict) and spawned.get("btw") is True
                or data.get("btwLoweredFrom") or title.strip().casefold().startswith("btw:")):
            return None
        return title


def add_claude_unread(result, states, claude_titles):
    rows = [row for row in result["sessions"] if row.get("archived") is not True and row.get("title")]
    if states is None:
        if rows:
            result["warnings"].append("claude_unread_unavailable")
        return
    for row in rows:
        title = row["title"]
        key = hashlib.sha256(title.encode()).hexdigest()
        value = states.get(key)
        if claude_titles[title] == 1 and isinstance(value, bool):
            row.update(unread=value, unreadSource="claude_sidebar")


if __name__ == "__main__":
    client = ClaudeAdapter()
    sdk.serve(client, ClaudeInventory, client.archive_desktop)
