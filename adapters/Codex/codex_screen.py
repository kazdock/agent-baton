"""Match desktop snapshots to local Codex conversations."""

import contextlib
import diagnostics
import hashlib
import html
import json
import re
import sqlite3
import subprocess
import time
from adapter_sdk import READ_ERRORS, adapter, native, read_jsonl, session
from providers import STATE
from baton_common import CODEX_MARKDOWN_ESCAPE
from codex_store import (
    CODEX, codex_attachment_request, codex_db, inherited_codex_users, pasted_file_request,
)
from external import BatonError


def rendered_text(text):
    """Reduce stored Markdown and on-screen text to comparable plain characters."""
    text = html.unescape(CODEX_MARKDOWN_ESCAPE.sub(r"\1", text))
    return re.sub(r"[\s*_`~]+", "", text)


def codex_display_matches(shown, stored, chunks=()):
    if not shown or shown == rendered_text("Pasted text.txt"):
        return False
    if stored.lstrip().startswith("# Files pasted by the user:"):
        pasted = pasted_file_request(stored)
        if pasted:
            contents, note = pasted
            body = "\n".join(part for part in (contents, note) if part)
            if codex_body_matches(shown, body):
                return True
            if chunks and chunks[0] == rendered_text("Pasted text.txt"):
                remainder = "".join(chunks[1:])
                if remainder and any(codex_body_matches(remainder, part) for part in (body, note)):
                    return True
    if attachment := codex_attachment_request(stored):
        names, body = attachment
        if shown and codex_body_matches(shown, body):
            return True
        labels = [rendered_text(name) for name in names]
        if list(chunks[:len(labels)]) == labels:
            if codex_body_matches("".join(chunks[len(labels):]), body):
                return True
    return codex_body_matches(shown, stored)


# Simple inline links, including one balanced parenthesis level in the destination.
# The inline-code alternative consumes code spans before their brackets can match.
CODEX_DISPLAY_LINK = re.compile(
    r"(?P<ticks>`+).*?(?P=ticks)|(?<!!)\[(?P<label>[^\[\]\n]+)\]"
    r"\((?:[^\s()]|\([^\s()]*\))+\)"
)


def codex_body_matches(shown, stored):
    if shown == rendered_text(stored):
        return True
    if ">" not in stored and "[" not in stored and "---" not in stored:
        return False
    lines, literal_links = [], []
    fence = ""
    for line in stored.splitlines():
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        display = line
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = ""
        elif marker:
            fence = marker[1]
        else:
            unquoted = re.sub(r"^ {0,3}(?:>[ \t]?)+", "", line)
            if unquoted != line and re.match(r"^ {0,3}(?:`{3,}|~{3,})", unquoted):
                return False
            # AX omits Markdown horizontal rules, but preserves literal code.
            if re.fullmatch(r" {0,3}-{3,}[ \t]*", unquoted):
                continue
            # The desktop renders local skill mentions as title-cased chips.
            line = re.sub(
                r"\[\$([a-z0-9]+(?:-[a-z0-9]+)*)\](?=\\?\(/[^\n)]*/SKILL\.md\))",
                lambda match: "[" + match[1].replace("-", " ").title() + "]",
                unquoted,
            )
            plain = CODEX_MARKDOWN_ESCAPE.sub(r"\1", line)
            display = CODEX_DISPLAY_LINK.sub(lambda m: m["label"] or m[0], plain)
        literal_links.append(line)
        lines.append(display)
    return any(shown == rendered_text("\n".join(parts)) for parts in (lines, literal_links))


def visible_codex(raw=None, *, foreground=False, require_message_match=False, active_only=False):
    raw = raw if raw is not None else native("snapshot", "Codex")
    snap = json.loads(raw)
    index = CODEX / "session_index.jsonl"
    title = snap["title"]
    index_aliases, index_names = set(), {}
    if index.exists():
        for row in read_jsonl(index):
            name = row.get("thread_name")
            if name:
                index_names[row["id"]] = name
                if name == title:
                    index_aliases.add(row["id"])
    # A running desktop window can retain its previous header after an API rename.
    # An alias still requires visible transcript evidence below.
    aliases = set()
    state_path = STATE / "baton.sqlite"
    if state_path.exists():
        with contextlib.closing(sqlite3.connect(state_path.as_uri() + "?mode=ro", uri=True)) as state:
            if state.execute("SELECT 1 FROM sqlite_master WHERE name='codex_title_aliases'").fetchone():
                aliases.update(row[0] for row in state.execute(
                    "SELECT session_id FROM codex_title_aliases WHERE title=?", (title,)
                ))
    with codex_db() as conn:
        candidates = {
            sid: (archived, (name or original) == title)
            for sid, name, original, archived in conn.execute(
                "SELECT id,name,title,archived FROM threads WHERE name=? OR title=?",
                (title, title),
            )
        }
        columns = {row[1] for row in conn.execute("PRAGMA table_info(threads)")}
        parent_column = "attached_thread_parent_id" if "attached_thread_parent_id" in columns else "NULL"
        for sid in (aliases | index_aliases) - candidates.keys():
            row = conn.execute(
                f"SELECT archived,{parent_column} FROM threads WHERE id=?", (sid,)
            ).fetchone()
            if not row:
                continue
            archived, parent_id = row
            # Codex initially indexes an attached thread under its parent's title.
            # Once the child has its own title, that old index entry is not a match.
            if (
                sid not in aliases
                and index_names.get(sid) != title
                and parent_id in candidates
                and candidates[parent_id][1]
            ):
                continue
            candidates[sid] = (archived, False)
    def has_current_title(sid):
        archived, current_name = candidates[sid]
        return not archived and current_name and index_names.get(sid, title) == title

    messages = snap["messages"]
    visible = [[chunk for part in parts if (chunk := rendered_text(part))] for parts in messages]
    shown = ["".join(parts) for parts in visible]

    def sequence_matches(users, start):
        if start < 0 or not shown or not all(shown):
            return False
        complete_turn = False
        for i, body in enumerate(shown):
            stored = users[start + i]
            if codex_display_matches(body, stored, visible[i]):
                complete_turn = True
            elif (require_message_match or len(visible[i]) < 2
                  or body not in rendered_text(stored)):
                return False
        # A clipped turn can corroborate a complete adjacent turn.
        # A displayed prefix alone cannot identify a conversation.
        return complete_turn

    readable = {}
    for sid, (archived, _) in candidates.items():
        # Only active conversations can own the sidebar's Archive chat button.
        # Apply this after resolving aliases, including names from session_index.
        if active_only and archived:
            continue
        try:
            chat = session("Codex", sid)
            # A unique current title already identifies the pass source. Check
            # that the log is readable, but leave transcript parsing to preview
            # and paste. Aliases, namesakes and strict checks still need turns.
            if foreground and not require_message_match and len(candidates) == 1 and has_current_title(sid):
                with chat.log.open("rb"):
                    return sid, hashlib.sha256(raw.encode()).hexdigest()
            users = [t for role, t in adapter("Codex").reader(chat.id, chat.log).messages() if role == "user"]
        except FileNotFoundError:
            if archived:
                continue
            raise BatonError(
                "同名の Codex 会話に読み取れないログがあり、送信元を照合できません。"
            )
        readable[sid] = (chat, users)

    single_current = len(readable) == 1 and has_current_title(next(iter(readable)))
    matches = []
    historical_match = False
    for sid, (chat, users) in readable.items():
        last = len(users) - len(shown)
        if single_current and not require_message_match:
            # A unique, current header is sufficient for the pass shortcut and the
            # existing destination check. Never promote a historical alias this way.
            matches.append(sid)
        elif single_current and users and shown and codex_display_matches(shown[-1], users[-1], visible[-1]):
            matches.append(sid)
        elif sequence_matches(users, last):
            matches.append(sid)
        elif len(readable) > 1:
            if any(sequence_matches(users, i) for i in range(last)):
                historical_match = True
        elif foreground and single_current and len(shown) >= 2 and all(shown):
            if any(sequence_matches(users, i) for i in range(last)):
                matches.append(sid)
                continue
            inherited = inherited_codex_users(chat)
            combined = inherited + users
            starts = min(len(inherited), len(combined) - len(shown) + 1)
            if any(sequence_matches(combined, i) for i in range(starts)):
                matches.append(sid)
    if len(matches) != 1 or historical_match:
        raise BatonError("Codex のタイトルと表示中の発言を一つの会話に照合できません。")
    return matches[0], hashlib.sha256(raw.encode()).hexdigest()


def board_destination_visible(sid):
    # Launch Services succeeded. A missing AX permission or a slow render must
    # not turn that into a launch failure, nor acknowledge an unseen reply.
    deadline = time.monotonic() + 1.5
    previous = None
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            raw = native("board-snapshot", "Codex", probe=True, timeout=remaining)
            if not raw:
                return False
            actual, fingerprint = visible_codex(raw, require_message_match=True)
            if actual == sid and fingerprint == previous:
                return True
            previous = fingerprint if actual == sid else None
        except (*READ_ERRORS, subprocess.SubprocessError):
            previous = None
        time.sleep(min(0.12, max(0, deadline - time.monotonic())))
    return False


def stable_codex_destination(sid, *, recovering=False, archiving=False):
    deadline = time.monotonic() + (5 if archiving else 8)
    previous = None
    last_error = None
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            raw = native("snapshot", "Codex", probe=True, timeout=remaining)
            actual, fingerprint = visible_codex(raw, require_message_match=archiving, active_only=archiving)
        except BatonError as error:
            # A final probe cut short by the deadline supplies no new AX evidence.
            if isinstance(error.__cause__, subprocess.TimeoutExpired):
                break
            last_error = error
            previous = None
        else:
            last_error = None
            if actual == sid and previous == fingerprint:
                if not archiving:
                    diagnostics.resolved("Codex", "open_session")
                return fingerprint, json.loads(raw)["messages"]
            if recovering and actual != sid:
                raise BatonError("貼り付け前に別の Codex 会話に切り替わりました。")
            previous = fingerprint if actual == sid else None
        time.sleep(0.15)
    if last_error:
        if raw_diagnostic := getattr(last_error, "raw_diagnostic", None):
            feature = "archive" if archiving else "open_session"
            last_error.diagnostic = diagnostics.record("Codex", feature, "snapshot", raw_diagnostic)
        raise last_error
    raise BatonError("指定した Codex 会話が前面に開いたことを確認できません。")
