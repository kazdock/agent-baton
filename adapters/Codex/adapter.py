"""Codex Adapter v1 entry point and session inventory."""

import os
import sqlite3
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, os.environ["BATON_BACKEND"])

import adapter_sdk as sdk
import diagnostics
from adapter_sdk import (
    InventoryAdapter, LogAdapter, READ_ERRORS, Session, adapter, attach_sides, entry,
    include_log_activity, native, read_jsonl, repository_name, require_columns, session, side_entry,
    side_finished_at, valid_id,
)
from baton_common import HANDOFF_OPEN, git_common_root, same_workspace, strip_send_history
from codex_live import add_codex_unread, apply_codex_status, cli, codex_live_status
from codex_screen import (
    board_destination_visible, codex_display_matches, rendered_text, stable_codex_destination,
    visible_codex,
)
from codex_store import (
    CODEX, CODEX_RECENT_FILTER, _codex_thread_names, _is_eligible_codex_thread, _resolve_offlist_codex,
    codex_attachment_request, codex_db, codex_desktop_origin, codex_finished, codex_history,
    codex_inspect, codex_inventory_turn, codex_messages, codex_updated_expr, pasted_file_request,
    read_codex_pins,
)
from external import BatonError
from urllib.parse import urlencode


class CodexAdapter(LogAdapter):
    provider = "Codex"
    legacy_peer = "Claude"
    open_url = "codex://threads/"
    paste_hint = " 未送信なら今回の本文や添付を取り除き、貼り直してください。"
    paste_error = "Codex 入力欄の全文を照合できませんでした。未送信なら、今回の転送で残った本文や添付だけを取り除き、Baton の「貼り直す」を使ってください。"

    def foreground(self, pid):
        if pid is None:
            return visible_codex(foreground=True)[0]
        raw = native("snapshot", self.provider, str(pid), timeout=2.5)
        return self.captured_id(raw, False)

    def captured_id(self, raw, session_only):
        return visible_codex(raw, foreground=True, require_message_match=not session_only)[0]

    def focused_target(self, sid):
        current, signature = visible_codex(native("focus-snapshot", self.provider, probe=True))
        if current == sid:
            diagnostics.resolved(self.provider, "open_session")
            return signature

    def paste_problem(self, body):
        if "\0" in body:
            return "本文に Codex の入力欄で保持できない NUL 文字があります。保存した全文は「本文をコピー」で取り出せます。"

    def pasted_session(self, identity):
        if not identity.get("snapshot"):
            return identity.get("session")
        try:
            return visible_codex(raw=identity["snapshot"])[0]
        except (BatonError, OSError, ValueError):
            return None

    def recover_paste(self, sid, send):
        token, messages = stable_codex_destination(sid, recovering=True)
        tag = HANDOFF_OPEN.match(strip_send_history(send["note"], send["body"]))
        for index, parts in enumerate(messages):
            chunks = [rendered_text(part) for part in parts]
            shown = "".join(chunks)
            if ((tag and rendered_text(tag[0]) in shown)
                    or (index == len(messages) - 1 and codex_display_matches(shown, send["body"], chunks))):
                return token, True
        return token, False


    def extract(self, rows):
        return codex_messages(rows)

    def message_detail(self, text):
        if pasted := pasted_file_request(text):
            return dict(pastedText=pasted[0], comment=pasted[1])
        if envelope := codex_attachment_request(text):
            return dict(comment=envelope[1].lstrip("\n"))
        return {}

    def inspect_rows(self, rows):
        info = codex_inspect(rows)
        # A pasted attachment can appear independently of its rollout envelope.
        info["cache_miss"] = not any(text.lstrip().startswith("# Files pasted by the user:")
                                     for role, text in info["messages"] if role == "user")
        return info

    def verify(self, sid):
        return stable_codex_destination(sid)[0]

    def open(self, sid, *, board=False, title=None):
        if board:
            with codex_db() as db:
                if not db.execute("SELECT 1 FROM threads WHERE id=?", (sid,)).fetchone():
                    raise BatonError("指定した Codex 会話がローカルの一覧にありません。")
        self.deep_link(sid)
        if board:
            return board_destination_visible(sid)

    def lookup(self, value):
        provider = self.provider
        with codex_db() as conn:
            row = conn.execute(
                "SELECT name,cwd,rollout_path,title FROM threads WHERE id=?", (value,)
            ).fetchone()
        if row:
            title, cwd, path, original = row
            if not title and (CODEX / "session_index.jsonl").exists():
                for item in read_jsonl(CODEX / "session_index.jsonl"):
                    if item.get("id") == value:
                        title = item.get("thread_name") or title
            return Session(
                provider, value, title or original or "Codex " + value[:8], cwd, Path(path)
            )
        raise BatonError(f"{provider} のローカル会話ログを特定できません。")

    def recent(self):
        provider = self.provider
        with codex_db() as db:
            rows = db.execute(
                "SELECT id,name,cwd,rollout_path,title,source,first_user_message FROM threads "
                f"WHERE {CODEX_RECENT_FILTER} "
                "ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC, id"
            ).fetchall()
        thread_names = None
        for sid, title, cwd, path, original, source, first_prompt in rows:
            if not _is_eligible_codex_thread(source, first_prompt):
                continue
            try:
                valid_id(provider, sid)
                if not title:
                    if thread_names is None:
                        thread_names = _codex_thread_names()
                    title = thread_names.get(sid) or title
                log = Path(path)
                if not log.is_file():
                    continue
                yield Session(
                    provider, sid, title or original or "Codex " + sid[:8], cwd, log
                )
            except (BatonError, OSError, ValueError, KeyError, TypeError):
                continue

    def candidates(self, pair, packet, since):
        root_cache = {}
        since_margin = max(0, since - 5000) if since is not None else None
        with codex_db() as db:
            updated_expr = codex_updated_expr(db)
            if since is None:
                ids = [
                    r[0]
                    for r in db.execute(
                        "SELECT id FROM threads WHERE cwd=? AND first_user_message=?",
                        (pair["cwd"], packet),
                    )
                ]
            elif updated_expr:
                time_filter = f"{updated_expr}>=?"
                params = [pair["cwd"], since_margin]
                if any(r[1] == "created_at_ms" for r in db.execute("PRAGMA table_info(threads)")):
                    time_filter += " OR created_at_ms>=?"
                    params.append(since_margin)
                ids = [
                    r[0]
                    for r in db.execute(
                        f"SELECT id FROM threads WHERE cwd=? AND ({time_filter})", params,
                    )
                ]
            else:
                ids = [
                    r[0]
                    for r in db.execute(
                        "SELECT id FROM threads WHERE cwd=? AND created_at_ms>=?",
                        (pair["cwd"], since_margin),
                    )
                ]
            if since_margin is not None and git_common_root(pair["cwd"]) and updated_expr:
                seen = set(ids)
                for sid, row_cwd in db.execute(
                    f"SELECT id,cwd FROM threads WHERE {updated_expr}>=? ORDER BY {updated_expr} DESC LIMIT 100",
                    (since_margin,),
                ):
                    if sid not in seen and same_workspace(pair["cwd"], row_cwd, root_cache=root_cache):
                        ids.append(sid)
                        seen.add(sid)
        return ids

    def broad_candidates(self, pair, since, limit):
        since_margin = max(0, since - 5000) if since is not None else None
        try:
            with codex_db() as db:
                updated_expr = codex_updated_expr(db)
                if not updated_expr:
                    return []
                if since_margin is not None:
                    rows = db.execute(
                        f"SELECT id FROM threads WHERE {updated_expr}>=? ORDER BY {updated_expr} DESC LIMIT ?",
                        (since_margin, limit),
                    ).fetchall()
                else:
                    rows = db.execute(
                        f"SELECT id FROM threads ORDER BY {updated_expr} DESC LIMIT ?",
                        (limit,),
                    ).fetchall()
                return [r[0] for r in rows]
        except (BatonError, ValueError, OSError, sqlite3.Error):
            return []

    def load_recent(self, sid, known_active):
        with codex_db() as db:
            row = db.execute(
                f"SELECT source,first_user_message FROM threads WHERE id=? AND {CODEX_RECENT_FILTER}",
                (sid,),
            ).fetchone()
        if not row or not _is_eligible_codex_thread(row[0], row[1]):
            return None
        target = session(self.provider, sid)
        return target if target.log and target.log.is_file() else None

    def archive_identity(self, sid):
        return stable_codex_destination(sid, archiving=True)[0]

    def archive_state(self, sid):
        with codex_db() as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
            parent = "attached_thread_parent_id" if "attached_thread_parent_id" in columns else "NULL"
            row = db.execute(
                f"SELECT archived, COALESCE(NULLIF(name,''), title) FROM threads WHERE id=? AND COALESCE({parent},'')='' "
                f"AND {codex_desktop_origin(columns)} AND source IN ('cli','vscode','appServer','app_server')",
                (sid,),
            ).fetchone()
            if not row or row[0] not in (0, 1):
                raise BatonError("Codex の親会話のアーカイブ状態を確認できません。")
            archived, title = row
            if not archived and (not title or db.execute(
                "SELECT 1 FROM threads WHERE archived=0 AND id<>? AND COALESCE(NULLIF(name,''),title)=?",
                (sid, title),
            ).fetchone()):
                raise BatonError("Codex の会話名を一つの行に特定できません。")
            return bool(archived), title

    def is_archived(self, sid):
        with codex_db() as db:
            row = db.execute("SELECT archived FROM threads WHERE id=?", (sid,)).fetchone()
        return bool(row and row[0])

    def resolve_offlist(self, sids):
        return _resolve_offlist_codex(sids)

    def new_target(self, cwd, project):
        extra = []
        with codex_db() as db:
            projects = db.execute(
                "SELECT p.id,p.name FROM projects p JOIN project_roots r ON r.project_id=p.id WHERE r.path=? AND r.position=0",
                (cwd,),
            ).fetchall()
        params = {"path": cwd, "mode": "codex"}
        if len(projects) == 1:
            params["projectId"], title = projects[0]
            extra = [title]
        return cwd, extra, params

    def start(self, cwd, token, extra, params):
        subprocess.run(["/usr/bin/open", "-b", self.bundle, "codex://new?" + urlencode(params)], check=True)


def codex_sessions(include_archived, socket_path, paths=None):
    warnings = []
    with codex_db() as db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
        required = {"id", "title", "source", "originator", "archived", "cwd", "rollout_path"}
        if not columns.intersection({"updated_at_ms", "updated_at", "created_at_ms"}):
            required.add("created_at")
        require_columns(db, "Codex", "threads", columns, required)
        has_projects = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'"
        ).fetchone()
        title = "COALESCE(NULLIF(name,''), title)" if "name" in columns else "title"
        project_id = "project_id" if "project_id" in columns else "NULL"
        project_name = "(SELECT name FROM projects WHERE id=threads.project_id)" if (
            has_projects and "project_id" in columns
        ) else "NULL"
        git_origin = "git_origin_url" if "git_origin_url" in columns else "NULL"
        updated = codex_updated_expr(db) or "created_at"
        archive_filter = "" if include_archived else "AND archived=0"
        parent = "attached_thread_parent_id" if "attached_thread_parent_id" in columns else "NULL"
        receipt_columns = {row[1] for row in db.execute("PRAGMA table_info(thread_read_receipts)")}
        read_turns = {}
        if parent != "NULL" and {"thread_id", "last_published_turn", "first_unread_turn"} <= receipt_columns:
            read_turns = dict(db.execute(
                "SELECT r.thread_id, r.last_published_turn FROM thread_read_receipts r "
                "JOIN threads t ON t.id=r.thread_id WHERE t.archived=0 AND t.attached_thread_parent_id IS NOT NULL "
                "AND r.last_published_turn IS NOT NULL AND r.first_unread_turn IS NULL"
            ))
        data = db.execute(
            f"SELECT id, {title}, cwd, "
            f"{updated}, archived, rollout_path, {project_id}, {project_name}, {git_origin}, {parent} "
            "FROM threads WHERE source IN ('cli','vscode','appServer','app_server') "
            f"AND {codex_desktop_origin(columns)} "
            f"AND ((COALESCE({parent},'')='' AND TRIM(COALESCE({title},''))<>'') "
            f"OR (archived=0 AND {parent} IN (SELECT id FROM threads WHERE archived=0))) "
            f"{archive_filter}"
        ).fetchall()

    live = {}
    if socket_path is not None:
        try:
            live = codex_live_status([cli("codex"), "app-server", "proxy", "--sock", socket_path])
        except READ_ERRORS:
            warnings.append("codex_app_server_unavailable")
    else:
        warnings.append("codex_app_server_not_connected")

    try:
        turns = codex_history(sid for sid, _, _, _, archived, *_ in data if not archived)
    except sqlite3.Error:
        turns = {}
        warnings.append("codex_thread_history_unavailable")

    try:
        pins = read_codex_pins()
    except READ_ERRORS:
        pins = None
        warnings.append("codex_pins_unavailable")

    sessions = []
    sides = []
    for sid, title, cwd, updated, archived, log, project_id, project_name, git_origin, parent in data:
        if parent:
            row = side_entry(sid, updated)
        else:
            row = entry(sid, title, [cwd] if cwd else [], updated, bool(archived),
                        project_id=project_id, project_name=project_name)
            if not row["repositories"] and git_origin and (repo := repository_name(git_origin)):
                row["repositories"].append(repo)
            row["pinned"] = sid in pins if pins is not None else None
        if sid in live:
            apply_codex_status(row, live[sid])
        projected = turns.get(sid)
        turn = request = activity = None
        source = "codex_thread_history"
        if not archived and log:
            if paths is not None:
                paths["Codex", sid] = Path(log)
            turn, request, source, activity = codex_inventory_turn(log, projected)
            if parent and turn in ("unfinished", "waiting_for_user"):
                include_log_activity(row, log)
        elif projected:
            turn, request = projected[:2]
            activity = projected[6] or projected[5]
            if projected[4]:
                turn = "waiting_for_user"
        if not parent and (activity or request):
            row["updatedAtMs"] = max(activity or 0, request or 0)
        row["requestAtMs"] = request
        if turn:
            row.update(lastTurn=turn, lastTurnSource=source)
        if parent:
            if turn in ("completed", "interrupted", "failed"):
                # A failed turn may have no terminal rollout event. An older
                # task_complete must never supply its completion timestamp.
                finish = side_finished_at("Codex", log, codex_finished) if log and turn != "failed" else None
                if projected and source == "codex_thread_history" and projected[0] == turn:
                    finish = max(finish or 0, projected[6] or 0) or None
                    if projected[3] and read_turns.get(sid) == projected[3]:
                        row.update(unread=False, unreadSource="codex_thread_read_receipt", readReceipt=True)
                row["finishedAtMs"] = finish
            sides.append((parent, row))
        else:
            sessions.append(row)
    for row in sessions + [s for _, s in sides]:
        row["liveQuestion"] = row.get("lastTurnSource") in ("codex_thread_history", "codex_rollout") or row.get("statusSource") == "codex_app_server"
    attach_sides(sessions, sides)
    return sessions, warnings


class CodexInventory(InventoryAdapter):
    provisional = True

    def live_check(self, warnings, running):
        if "codex_app_server_not_connected" in warnings:
            return dict(status="unknown", reason="offline")
        if "codex_app_server_unavailable" in warnings:
            return dict(status="warn", reason="fallback")
        return dict(status="pass")

    def load(self, archived):
        return codex_sessions(archived, self.args.codex_socket or os.environ.get("AGENT_BATON_CODEX_SOCKET"), self.paths)

    def resolve(self, sids):
        return adapter("Codex").resolve_offlist(sids)

    def unread(self, result, states):
        add_codex_unread(result, self.deadline)

    @staticmethod
    def linked_title(sid, confirmed_archives):
        with codex_db() as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
            title = "COALESCE(NULLIF(name,''), title)" if "name" in columns else "title"
            parent = "attached_thread_parent_id" if "attached_thread_parent_id" in columns else "NULL"
            row = db.execute(
                f"SELECT {title} FROM threads WHERE id=? AND archived=0 AND {codex_desktop_origin(columns)} "
                "AND source IN ('cli','vscode','appServer','app_server') "
                f"AND COALESCE({parent},'')='' AND TRIM(COALESCE({title},''))<>''", (sid,),
            ).fetchone()
        return row[0] if row else None


if __name__ == "__main__":
    client = CodexAdapter()
    sdk.serve(client, CodexInventory, client.archive_desktop)
