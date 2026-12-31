"""Command entry point and public backend API for CLI, mobile, and inventory clients."""

import argparse
import contextlib
import diagnostics
import external
import fcntl
import hashlib
import json
import sqlite3
import subprocess
import sys
from baton_adapters import (
    AnnotatedMessage, _load_unarchived_recent_session, adapter, database, foreground_session_id,
    recent_sessions, session, valid_id,
)
from baton_board import (
    BoardDigests, board_focus, board_snapshot, clear_summaries, history, reconcile_board_receipts,
    save_summaries, summaries,
)
from baton_common import HANDOFF_OPEN, digest, parse_timestamp_ms
from baton_receipts import (
    PENDING_RECEIPTS, check_pending_receipt, observe, receipt_in, wake_receipt_watcher, watch_receipts,
)
from baton_routes import (
    _member_display_title, member_of_session, member_short_label, parse_route_choice, routes,
)
from baton_store import SCHEMA_VERSION, find_pair, find_participant, group
from baton_transfer import (
    EXCHANGE_NOTICES, clear_form, current_form, destination_node, manual_bind_slot, open_target, packet,
    paste, paste_form, pending_action, preview, save_form, show_draft,
)
from dialogue import Dialogue
from external import BatonError
from providers import PROVIDERS, REGISTRY, STATE


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    board_open = sub.add_parser("board-open")
    board_open.add_argument("provider", choices=PROVIDERS)
    board_open.add_argument("id")
    board_open.add_argument("title")
    focus_parser = sub.add_parser("board-focus")
    focus_parser.add_argument("--session-only", action="store_true")
    focus_parser.add_argument("--notify-capture", action="store_true")
    focus_parser.add_argument("--captured-stdin", action="store_true")
    focus_parser.add_argument("provider", choices=PROVIDERS)
    focus_parser.add_argument("pid", type=int)
    for name in ("board-summary", "board-history"):
        command = sub.add_parser(name)
        command.add_argument("pair")
        if name == "board-summary":
            command.add_argument("--job-key")
        command.add_argument("--refresh-since", type=int, default=0)
    for name in ("form-save", "form-clear", "form-paste", "form-current"):
        form = sub.add_parser(name)
        form.add_argument("provider", choices=PROVIDERS)
        form.add_argument("--id", required=name != "form-current")
        if name == "form-current":
            form.add_argument("--stream-primary", action="store_true")
            form.add_argument("--board", action="store_true")
            form.add_argument("--listed", action="store_true")
            form.add_argument("--confirmed", action="append", default=[])
    sub.add_parser("dismiss-diagnostic").add_argument("provider", choices=PROVIDERS)
    sub.add_parser("list")
    sub.add_parser("watch-receipts")
    bind_slot_cmd = sub.add_parser("bind-slot", help="Bind an unbound slot to an existing session")
    bind_slot_cmd.add_argument("pair")
    bind_slot_cmd.add_argument("member")
    bind_slot_cmd.add_argument("session")
    bind_slot_cmd.add_argument("--confirm", action="store_true")
    for cmd in ("history", "save-summaries", "clear-summaries"):
        sub.add_parser(cmd).add_argument("pair")
    for cmd in ("restore", "discard", "copy", "rewind", "mark", "confirm", "delete-transfer"):
        sub.add_parser(cmd).add_argument("token")
    for cmd in ("current", "paste", "open"):
        p = sub.add_parser(cmd)
        p.add_argument("provider", choices=PROVIDERS)
        if cmd == "current":
            p.add_argument("--id")
        else:
            p.add_argument("id")
        if cmd == "paste":
            p.add_argument("--copy-only", action="store_true")
            p.add_argument("--route")
            p.add_argument("--scope", choices=("since", "latest", "ref"), default="since")
    args = parser.parse_args()
    if args.command == "dismiss-diagnostic":
        return dict(dismissed=diagnostics.dismiss(args.provider, json.load(sys.stdin)))
    if args.command == "board-open":
        result = adapter(args.provider).open(valid_id(args.provider, args.id), board=True, title=args.title)
        return dict(verified=result["verified"])
    if args.command in ("board-history", "board-summary"):
        import history_ai
        permitted = history_ai.enabled("history")
        if args.command == "board-summary" and not permitted:
            raise BatonError("OpenAI summaries are disabled.")
        jobs = []
        item_error = None
        if args.command == "board-summary":
            lock_name = hashlib.sha256(args.pair.encode()).hexdigest()
            with (STATE / ("summary-" + lock_name + ".lock")).open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                snapshot = board_snapshot(args.pair, desktop_jobs=jobs, refresh_since=args.refresh_since)
                job = next((job for job in jobs if not args.job_key or args.job_key == job[0]), None)
                if job:
                    key, kind, source, _ = job
                    try:
                        result = history_ai.generate(kind, source)
                    except history_ai.SummaryContentError as exc:
                        item_error = str(exc)
                    except ValueError as exc:
                        raise BatonError(str(exc)) from None
                    else:
                        with contextlib.closing(database()) as con:
                            save_summaries(con, args.pair, {key: json.dumps(result, ensure_ascii=False)})
                        jobs.clear()
                        snapshot = board_snapshot(args.pair, desktop_jobs=jobs, refresh_since=args.refresh_since)
        else:
            snapshot = board_snapshot(args.pair, desktop_jobs=jobs, refresh_since=args.refresh_since)
        if not permitted:
            jobs.clear()
        return dict(snapshot, summaryEnabled=permitted, needsSummary=bool(jobs), summaryError=item_error,
                    summaryJobs=[dict(key=key, eventId=eid) for key, _, _, eid in jobs])
    if args.command == "board-focus":
        capture = json.load(sys.stdin) if args.captured_stdin else None
        focus = board_focus(args.provider, args.pid, args.session_only, capture)
        if args.notify_capture:
            print('{"captured":true}', flush=True)
        return focus
    with contextlib.closing(database()) as con:
        if args.command == "watch-receipts":
            return watch_receipts(con)
        if args.command == "form-clear":
            return clear_form(con, args.provider, args.id, json.load(sys.stdin)["revision"])
        if args.command == "form-save":
            return save_form(con, args.provider, args.id, json.load(sys.stdin))
        if args.command in ("current", "form-current"):
            def publish(payload):
                print(json.dumps(payload, ensure_ascii=False), flush=True)

            return current_form(
                con, args.provider, args.id or foreground_session_id(args.provider),
                form=args.command == "form-current",
                publish=publish if getattr(args, "stream_primary", False) else None,
                board=getattr(args, "board", False) and args.stream_primary,
                confirmed=set(getattr(args, "confirmed", ())), listed=getattr(args, "listed", False),
            )
        with (STATE / "send.lock").open("a") as lock:
            if args.command == "list":
                inspections = {}
                statuses = {}
                for (key,) in con.execute("SELECT id FROM nodes WHERE session_id IS NOT NULL ORDER BY rowid").fetchall():
                    pair = group(con, key)
                    if pair:
                        _, _, statuses[key] = observe(con, pair, inspections=inspections, lock=lock)
                con.execute("BEGIN")
                flattened = []
                for (key,) in con.execute("SELECT id FROM nodes WHERE session_id IS NOT NULL ORDER BY rowid DESC"):
                    flattened.extend(summaries(con, group(con, key), reconcile=False,
                                               inspections=inspections, observed=statuses.get(key)))
                flattened.sort(
                    key=lambda row: (row.get("overview") or {}).get("sortMs") or 0,
                    reverse=True,
                )
                return flattened
            if args.command == "history":
                reconcile_board_receipts(con, {}, lock, args.pair)
                con.execute("BEGIN")
                return history(con, args.pair, reconcile=False)
            if args.command == "save-summaries":
                payload = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
                return save_summaries(con, args.pair, payload if isinstance(payload, dict) else {})
            if args.command == "clear-summaries":
                return clear_summaries(con, args.pair)
            # A concurrent repeat runs after the first operation and reuses its result.
            fcntl.flock(lock, fcntl.LOCK_EX)
            if args.command == "bind-slot":
                bound = manual_bind_slot(con, args.pair, args.member, args.session, confirm=args.confirm)
                auto_confirmed = bool(bound.get("autoConfirmed"))
                manually_confirmed = bool(bound.get("manuallyConfirmed"))
                msg = (
                    "既存の会話に紐付け、相手ログで受領を確認しました"
                    if auto_confirmed
                    else "既存の会話に紐付け、未確認転送を完了扱いにしました"
                    if manually_confirmed
                    else "既存の会話に紐付けました"
                )
                return dict(
                    pairId=bound["id"],
                    memberId=args.member,
                    sessionId=args.session,
                    autoConfirmed=auto_confirmed,
                    manuallyConfirmed=manually_confirmed,
                    message=msg,
                )
            if args.command == "open":
                return open_target(con, args.provider, args.id)
            if args.command == "form-paste":
                payload = json.load(sys.stdin)
                return paste_form(con, args.provider, args.id, payload["revision"], copy_only=payload.get("copyOnly") is True)
            if args.command == "paste":
                return paste(
                    con,
                    session(args.provider, args.id),
                    sys.stdin.buffer.read().decode("utf-8"),
                    args.route,
                    args.scope == "latest",
                    scope=args.scope,
                    copy_only=args.copy_only,
                )
            return pending_action(con, args.token, args.command)


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (
        BatonError,
        ValueError,
        OSError,
        sqlite3.Error,
        subprocess.SubprocessError,
        KeyError,
    ) as exc:
        sys.exit(diagnostics.error_output(exc))
