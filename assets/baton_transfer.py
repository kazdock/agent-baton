"""Prepare, deliver and recover drafts, including saved transfer forms."""

import contextlib
import diagnostics
import external
import fcntl
import json
import re
import sqlite3
import subprocess
import time
import uuid
from baton_adapters import ADAPTERS, Session, adapter, session, valid_id
from baton_common import (
    HANDOFF_OPEN, UNKNOWN_TARGET_OFFSET, board_read_time, digest, normalize_newlines, strip_send_history,
)
from baton_receipts import RECEIPT_ROWS, fresh_receipt, observe, reconcile_receipt, schedule_receipt_watch
from baton_routes import (
    DialogueSnapshot, _extract_active_recent_draft_target, _extract_recent_draft_targets,
    _resolve_participant_pair_ids, encode_route_member, encode_route_new, encode_route_recent,
    member_short_label, parse_route_choice, routes, select_dialogue,
)
from baton_store import bind_slot, checkpoint, ensure_node, find_pair, find_participant, group
from dialogue import Dialogue
from external import BatonError, ComposerOccupied, DeliveryUnknown, SnapshotChanged, TargetWindowChanged
from providers import STATE


def prepare(
    con,
    pair,
    source,
    note,
    destination=None,
    *,
    end=None,
    messages=None,
    latest=False,
    before_seq=None,
    source_id=None,
    recipient_id=None,
    scope=None,
    new_recipient=False,
):
    pair_id = pair["id"] if pair else "new"
    resolved_pair, resolved_source_id, resolved_recipient_id, dest_provider = (
        _resolve_participant_pair_ids(
            con,
            pair,
            pair_id,
            source,
            destination,
            source_id=source_id,
            recipient_id=recipient_id,
            new_recipient=new_recipient,
        )
    )
    if messages is None:
        messages = source.messages()[:end]
    if scope == "ref":
        ref_line = f"[{source.provider} session: {source.id}]"
        body = "\n\n".join(part for part in (note, ref_line) if part)
        return len(messages), digest(messages), body, None
    dialogue = select_dialogue(
        con,
        pair_id,
        DialogueSnapshot(source, messages),
        dest_provider,
        latest=latest or scope == "latest",
        before_seq=before_seq,
        source_id=resolved_source_id,
        recipient_id=resolved_recipient_id,
        pair=resolved_pair,
        new_recipient=new_recipient,
    )
    history = dialogue.render()
    if not history and not note:
        raise BatonError("新しい発言も依頼文もありません。")
    body = "\n\n".join(part for part in (note, history) if part)
    return len(messages), digest(messages), body, dialogue


def destination_node(con, route):
    if route["k"] == "member":
        node = con.execute("SELECT * FROM nodes WHERE id=? AND provider=?", (route["m"],route["pr"])).fetchone()
        if not node:
            raise BatonError("宛先を選び直してください")
        return node
    return find_participant(con,route["pr"],route.get("s"))


EXCHANGE_NOTICES = {
    "working": "回答を生成中です。",
    "approval": "アプリで許可を求めています。",
    "partial": "回答の一部だけを表示しています。全文を確認できるまで転送できません。",
    "not_open": "アプリでこの会話を開き、サイドバーを表示してください。",
    "unavailable": "最新のやり取りを確認できませんでした。",
}


def latest_only(provider):
    target = adapter(provider)
    return target.supports("latest_exchange") and not target.supports("read_messages")


def latest_exchange(provider, sid):
    return adapter(provider).call("latest_exchange", id=valid_id(provider, sid))


def packet(con, selections, destination, recipient_id, *, save=False):
    graph, details, previews = Dialogue(), [], []
    seen = set()
    for n, item in enumerate(selections,1):
        pr, sid, scope = item["provider"], item["sessionId"], item["scope"]
        if (pr,sid) in seen or scope not in ("since","latest","ref"):
            raise BatonError("送信元または範囲が不正です")
        seen.add((pr,sid))
        try:
            source = session(pr,sid)
            if n > 1 and adapter(pr).is_archived(sid):
                raise BatonError("アーカイブ済みです")
            if latest_only(pr) and scope != "latest":
                raise BatonError("直近の返答のみ転送できます。")
            if scope == "latest" and adapter(pr).supports("latest_exchange"):
                exchange = latest_exchange(pr, sid)
                if exchange["state"] != "complete":
                    raise BatonError(EXCHANGE_NOTICES[exchange["state"]])
                # A single reply is never a history or an incoming quote.
                messages = [("assistant", exchange["reply"])]
                # Retain a real prefix checkpoint when the same reply closes
                # a complete transcript. Never infer a prefix from a partial view.
                if not latest_only(pr):
                    with contextlib.suppress(BatonError):
                        history = source.messages()
                        if history[-2:] == [("user", exchange["prompt"]), messages[0]]:
                            messages = history
                transcript = DialogueSnapshot(source, messages,
                    exchange_prompt=exchange["prompt"] if len(messages) == 1 else None)
            else:
                transcript = DialogueSnapshot(source,source.messages())
        except (BatonError, OSError, ValueError, sqlite3.Error) as e:
            if save:
                raise BatonError(f"{pr} の送信元を取得できません。{e}") from e
            previews.append(dict(error=str(e) if pr in ADAPTERS and adapter(pr).supports("latest_exchange") else "取得不可",title=pr))
            continue
        if save:
            mid = ensure_node(con,pr,sid,source.title,source.cwd)
        else:
            mid = (find_participant(con,pr,sid) or {}).get("id")
        if mid and mid == recipient_id:
            raise BatonError("送信元と同じ会話には送れません")
        segment = select_dialogue(con,mid or "new",transcript,destination,
                                  source_id=mid,recipient_id=recipient_id,
                                  new_recipient=not recipient_id,latest=scope=="latest")
        details.append((n,mid,scope,len(transcript.messages),transcript.checksum(len(transcript.messages))))
        graph.include(segment)
        graph.tips.extend(segment.tips)
        previews.append(dict(title=source.title, turns=len(segment.turns()),
                             snippet=transcript.messages[-1][1][:160] if transcript.messages else ""))
    return graph,details,previews


def preview(con, request):
    if request["operation"]=="session_preview":
        provider, sid = request["provider"], request["session"]
        extra = {}
        if adapter(provider).supports("latest_exchange"):
            exchange = latest_exchange(provider, sid)
            prompt, reply = exchange.get("prompt") or "", exchange.get("reply")
            extra["notice"] = EXCHANGE_NOTICES.get(exchange["state"])
            extra["working"] = exchange["state"] == "working"
        else:
            messages = session(provider, sid).messages()
            start = next((i for i in reversed(range(len(messages))) if messages[i][0]=="user"),-1)
            prompt = messages[start][1] if start>=0 else ""
            reply = next((text for role,text in reversed(messages[start+1:]) if role=="assistant"),None)
        quoted = re.compile(r'<reference_conversations handoff="[0-9a-f]{20}">.*?</reference_conversations>', re.S)
        prompt, blocks = quoted.subn("",normalize_newlines(prompt))
        return dict(userPrompt=prompt.strip(),quotedBlocks=blocks,assistantReply=reply,**extra)
    route = parse_route_choice(request["route"]) if request.get("route") else None
    dest = destination_node(con,route) if route else None
    graph,_,items = packet(con,request["sources"],route["pr"] if route else request["provider"],
                           dest["id"] if dest else None)
    return dict(sources=items,netTurns=len(graph.turns()))


def paste(con, source, note, choice=None, latest=False, *, scope=None, copy_only=False,
          selections=None, previous_seq=None, from_form=False, finalize_draft=None):
    selections = selections or [dict(provider=source.provider,sessionId=source.id,scope=scope or ("latest" if latest else "since"))]
    if (selections[0]["provider"],selections[0]["sessionId"])!=(source.provider,source.id):
        raise BatonError("起点が変更されました")
    parsed = parse_route_choice(choice or routes(con,source)["default"])
    destination = parsed["pr"]
    # A receipt through a different sender might not yet have reached the board.
    inspections = {}
    node = destination_node(con,parsed)
    if node:
        for row in con.execute(RECEIPT_ROWS+" AND s.recipient_id=? AND p.session_id IS NOT NULL",(node["id"],)).fetchall():
            reconcile_receipt(con,row,inspections)
    for item in selections:
        existing = find_pair(con,item["provider"],item["sessionId"])
        if existing:
            observe(con,existing,inspections=inspections)
    with con:
        con.execute("BEGIN IMMEDIATE")
        node = destination_node(con, parsed)
        sid = node["session_id"] if node else parsed.get("s")
        if sid:
            valid_id(destination,sid)
            adapter(destination).check_destination(sid, bool(node))
        elif not node and not adapter(destination).supports("new_session"):
            raise BatonError("新規会話を作成できません")
        recipient = node["id"] if node else ensure_node(con,destination,sid)
        graph,details,_ = packet(con,selections,destination,recipient,save=True)
        primary = details[0][1]
        if not from_form:
            same = con.execute("""SELECT seq,receipt_status FROM deliveries WHERE sender_id=? AND recipient_id=?
                AND note=? AND scope=? AND boundary=? AND digest=? AND receipt_status!='dismissed'
                AND NOT EXISTS(SELECT 1 FROM send_sources x WHERE x.seq=deliveries.seq AND ordinal>1)
                ORDER BY seq DESC LIMIT 1""", (primary,recipient,note,*details[0][2:])).fetchone()
            if same and same["receipt_status"]=="pending":
                previous_seq = same["seq"]
            elif same and copy_only and not graph.render():
                return dict(status="送信済み",confirmed=True,provider=destination)
        previous = con.execute("""SELECT * FROM deliveries WHERE seq=? AND sender_id=?
            AND recipient_id=? AND receipt_status IN ('pending','confirmed') AND NOT rewound""",
            (previous_seq,primary,recipient)).fetchone()
        retry = previous and previous["note"]==note and details==[tuple(r) for r in con.execute(
            "SELECT ordinal,sender_id,scope,boundary,digest FROM send_sources WHERE seq=? ORDER BY ordinal",(previous_seq,))]
        if previous_seq and con.execute(
                "SELECT 1 FROM sends WHERE seq=? AND receipt_status='confirmed'",(previous_seq,)).fetchone():
            if retry:
                return dict(status="送信済み", confirmed=True, provider=destination)
            raise BatonError("受領が確認されました。開き直してください")
        if retry:
            send,previous = previous,None
        else:
            history = graph.render()
            if scope=="ref" and len(details)==1:
                history = f"[{source.provider} session: {source.id}]"
            if not history and not note:
                raise BatonError("新しい発言も依頼文もありません。")
            body = "\n\n".join(part for part in (note,history) if part)
            offset = adapter(destination).target_offset(sid) if sid and adapter(destination).supports("read_messages") else 0
            seq = con.execute("INSERT INTO sends(recipient_id,note,body) VALUES(?,?,?)",
                              (recipient,note,body)).lastrowid
            con.executemany("INSERT INTO send_sources VALUES(?,?,?,?,?,?)",[(seq,*x) for x in details])
            if scope!="ref":
                graph.save(con,seq)
            con.execute("INSERT INTO drafts(seq,created_ms,target_offset) VALUES(?,?,?)",
                        (seq,time.time_ns()//1_000_000,offset))
            send = con.execute("SELECT * FROM deliveries WHERE seq=?", (seq,)).fetchone()
        if finalize_draft is not None:
            finalize_draft(send)
    return show_draft(con,group(con,primary),send,source=source,retry=bool(retry),
                      previous_send=previous,copy_only=copy_only)


def show_draft(con, pair, send, *, retry, reopen=False, source=None, copy_only=False, previous_send=None):
    recipient_id = send["recipient_id"]
    recipient_member = pair["by_id"][recipient_id]
    destination = recipient_member["provider"]
    sid = recipient_member["session_id"]
    draft = con.execute(
        "SELECT created_ms FROM drafts WHERE seq=?", (send["seq"],)
    ).fetchone()
    outcome = dict(
        provider=destination,
        memberId=recipient_id,
        recipientLabel=member_short_label(pair, recipient_member),
        token=f"{send['seq']}:{draft['created_ms'] if draft else 0}:{pair['id']}",
        pairId=pair["id"],
    )
    if copy_only:
        schedule_receipt_watch(con, send["seq"])
        return dict(outcome, status="下書き", body=send["body"])
    with diagnostics.paste_attempt(destination, not sid, retry) as attempt:
        result = deliver_draft(con, pair, send, outcome, sid, retry=retry, reopen=reopen,
                               source=source, previous_send=previous_send)
        if attempt is not None:
            attempt["result"] = ("interrupted" if result.get("preserveClipboard") else
                                 "unverified" if result["status"] == "貼り付け未確認" else
                                 "failed" if "body" in result else
                                 "confirmed" if result.get("confirmed") else "verified")
        return result


def deliver_draft(con, pair, send, outcome, sid, *, retry, reopen, source, previous_send):
    destination = outcome["provider"]
    recipient_id = send["recipient_id"]
    existing_same_provider_sids = {
        p["session_id"]
        for p in pair["bound"]
        if p["provider"] == destination and p["session_id"] is not None
    }
    previous = [previous_send["body"]] if previous_send else []

    def clipboard_fallback(status, detail=None):
        schedule_receipt_watch(con, send["seq"])
        result = dict(outcome, status=status, body=send["body"])
        if not sid and destination in ("Antigravity", "Claude"):
            result["newChatFallback"] = True
        if isinstance(detail, TargetWindowChanged):
            result["preserveClipboard"] = True
        if detail:
            result["detail"] = str(detail)
            if report := getattr(detail, "diagnostic", None):
                result["diagnostic"] = report
        return result

    def already_delivered(*, after_dispatch=False):
        # A manual submission can arrive before a retry or while the target opens.
        row = con.execute(RECEIPT_ROWS + " AND s.seq=?", (send["seq"],)).fetchone()
        if not row:
            return con.execute("SELECT 1 FROM sends WHERE seq=? AND receipt_status='confirmed'",
                               (send["seq"],)).fetchone() is not None
        if after_dispatch and not row["session_id"] and not HANDOFF_OPEN.match(
                strip_send_history(row["note"], row["body"])):
            return False
        return bool(reconcile_receipt(con, row, {}))

    if retry and already_delivered():
        return dict(outcome, status="送信済み", confirmed=True)

    target = adapter(destination)
    if problem := target.paste_problem(send["body"]):
        return clipboard_fallback("貼り付け不可", problem)

    try:
        # Before the initial binding, a retry reuses the same new-chat composer.
        # Reopen if it is gone, unless another sender also has a pending draft.
        other_pending = not sid and con.execute(
            "SELECT 1 FROM deliveries WHERE recipient_id=? AND sender_id!=? "
            "AND receipt_status='pending' AND rewound=0 LIMIT 1",
            (recipient_id, send["sender_id"]),
        ).fetchone()
        cwd = pair["cwd"]
        options = {}
        if target.project_workspace and not sid:
            cwd, project = target.workspace(
                con, pair, send["sender_id"], source, recipient_id=recipient_id
            )
            if not project:
                raise BatonError(f"このフォルダに対応する {destination} プロジェクトを特定できません。")
            options["project"] = project
        if not sid and (other_pending or retry or previous):
            options.update(existing_only=bool(other_pending) and not reopen, refocus=True)
        token, extra = target.prepare_delivery(sid, cwd, **options)
        # A window-backed history may become available only after navigation.
        if sid and target.supports("latest_exchange") and target.supports("read_messages") and not retry:
            offset = target.target_offset(sid)
            if offset != UNKNOWN_TARGET_OFFSET:
                with con:
                    con.execute("UPDATE drafts SET target_offset=? WHERE seq=? AND target_offset=?",
                                (offset, send["seq"], UNKNOWN_TARGET_OFFSET))
        if "project" in options:
            target.record_project(con, send["seq"], cwd, project)
        # Pre-paste guard for same-provider new chat: ensure focus is on a fresh composer,
        # never on the source or an existing bound participant of the same provider.
        if not sid:
            target.guard_new(con, token, extra, existing_same_provider_sids)
    except ComposerOccupied:
        return clipboard_fallback("入力欄を使用中")
    except BatonError as exc:
        return clipboard_fallback("送信先未確認", exc)
    except subprocess.SubprocessError:
        return clipboard_fallback("送信先未確認")

    # Keep time for the last editor checks within the new-chat dispatch deadline.
    if retry:
        with external.budget(1 if not sid else 4, best_effort=True):
            if already_delivered():
                return dict(outcome, status="送信済み", confirmed=True)
    result = None
    confirmed = False
    try:
        if previous or retry:
            payload = json.dumps(
                dict(body=send["body"], previous=previous, retry=retry),
                ensure_ascii=False,
            )
            action = "resume"
        else:
            action, payload = "paste", send["body"]
        try:
            result = target.paste(action, token, extra, payload, sid)
        except SnapshotChanged:
            if not sid:
                raise
            token, visible = target.recover_paste(sid, send)
            if already_delivered():
                return dict(outcome, status="送信済み", confirmed=True)
            # Screen evidence can suppress a paste, but only the log confirms delivery.
            if visible:
                return clipboard_fallback("貼り付け未確認", "会話に一致する発言があります。受領を確認中です。未送信なら「貼り直す」を使ってください。")
            result = target.paste(action, token, extra, payload, sid)
    except ComposerOccupied:
        return clipboard_fallback("入力欄を使用中")
    except DeliveryUnknown as exc:
        # The editor may have cleared after the user submitted. Never paste again
        # or let a slow discovery scan hold up manual recovery.
        if exc.dispatched:
            with contextlib.suppress(BatonError, sqlite3.Error), external.budget(1, best_effort=True):
                confirmed = already_delivered(after_dispatch=True)
        if not confirmed:
            return clipboard_fallback("貼り付け未確認", exc)
        # A timeout may already have published a warning. Only dismiss this
        # exact report, preserving any newer failure from a concurrent action.
        if report := getattr(exc, "diagnostic", None):
            with contextlib.suppress(ValueError, OSError):
                diagnostic = json.loads(report)
                if isinstance(diagnostic, dict) and diagnostic.get("feature") == "composer_paste":
                    diagnostics.dismiss(destination, diagnostic)
    except BatonError as exc:
        return clipboard_fallback("貼り付け未確認", exc)
    # A paste is still a draft until a receipt is observed.
    actual = None
    if not sid and isinstance(result, str) and result.startswith("{"):
        identity = json.loads(result)
        result = identity["status"]
        actual = target.pasted_session(identity)
    if actual:
        actual = valid_id(destination, actual)
        # Double guard: never bind or checkpoint if native reported an existing participant.
        if actual in existing_same_provider_sids or find_pair(con, destination, actual) is not None:
            return clipboard_fallback(
                "貼り付け未確認",
                "既存会話への誤紐付けを防ぐため、自動連携を保留しました。",
            )
    with con:
        if not confirmed:
            checkpoint(con, send)
        if previous_send:
            con.execute("UPDATE sends SET receipt_status='dismissed' WHERE seq=? AND receipt_status='pending'",
                        (previous_send["seq"],))
            con.execute("UPDATE form_drafts SET pending_seq=? WHERE pending_seq=?",
                        (send["seq"],previous_send["seq"]))
        if actual:
            bind_slot(con, pair["id"], recipient_id, actual)
    if confirmed:
        return dict(outcome, status="送信済み", confirmed=True)
    schedule_receipt_watch(con, send["seq"])
    return dict(
        outcome,
        status="下書き表示済み" if result == "unchanged" else "手動送信待ち",
    )


def manual_bind_slot(con, pair_id, member_id, sid, *, confirm=False):
    pair = group(con, pair_id)
    if not pair or member_id not in pair["by_id"]:
        raise BatonError("指定した未確定スロットが見つかりません。")
    member = pair["by_id"][member_id]
    if member["session_id"] is not None:
        if member["session_id"] == sid:
            return pair
        raise BatonError("この参加枠はすでに別の会話に確定しています。")
    if not member["active"]:
        raise BatonError("この参加枠はすでに追跡を終了しています。")
    provider = member["provider"]
    valid_id(provider, sid)
    target = session(provider, sid)
    info = {"messages": [], "times": []}
    offset = 0
    if adapter(provider).supports("read_messages"):
        try:
            info = target.inspect()
            offset = len(info["messages"])
        except BatonError:
            if not adapter(provider).supports("latest_exchange"):
                raise
            offset = UNKNOWN_TARGET_OFFSET
    pending_rows = con.execute(
        "SELECT s.seq, s.body, s.note, d.created_ms FROM timeline s "
        "JOIN drafts d USING(seq) "
        "WHERE s.pair=? AND s.recipient_id=? AND s.receipt_status='pending' AND s.rewound=0",
        (pair_id, member_id),
    ).fetchall()
    with con:
        for prow in pending_rows:
            matched = fresh_receipt(
                provider, info, prow["body"], prow["note"], prow["created_ms"]
            )
            con.execute(
                "UPDATE drafts SET target_offset=? WHERE seq=?",
                (matched[0] if matched else offset, prow["seq"]),
            )
        member_id = bind_slot(con, pair_id, member_id, sid)
    updated = group(con, pair_id)
    observe(con, updated)
    # Binding into an existing session must not confirm its other drafts.
    remaining = [row for row in pending_rows if con.execute(
        "SELECT 1 FROM sends WHERE seq=? AND receipt_status='pending'", (row["seq"],)
    ).fetchone()]
    auto_confirmed = bool(pending_rows) and not remaining
    manually_confirmed = False
    if confirm and remaining:
        with con:
            for rrow in remaining:
                checkpoint(con, rrow)
                # Keep drafts row so target_offset stays intact for history and future diffs.
                con.execute(
                    "UPDATE sends SET receipt_status='confirmed', pasted=1 "
                    "WHERE seq=? AND receipt_status='pending' AND rewound=0",
                    (rrow["seq"],),
                )
        manually_confirmed = True
    result = group(con, pair_id)
    result["autoConfirmed"] = auto_confirmed
    result["manuallyConfirmed"] = manually_confirmed
    return result


def protect_draft(row):
    # A submitted packet is independently recoverable from sends/send_sources.
    if row and (row["pending_seq"] is None or json.loads(row["content"]).get("submittedRevision") != row["revision"]):
        raise BatonError("送信元に別の下書きがあります。下書きを送信または破棄してからやり直してください。")


def cancel_transfer(con, send, edit):
    seq = send["seq"]
    with con:
        changed = con.execute("""UPDATE sends SET rewound=1, receipt_status='dismissed'
            WHERE seq=? AND receipt_status='pending' AND NOT rewound""", (seq,))
        if not changed.rowcount:
            raise BatonError("転送の状態が変わったため取り消せません。一覧を確認してください。")
        sources = [dict(provider=r[0], sessionId=r[1], scope=r[2]) for r in con.execute("""
            SELECT n.provider,n.session_id,x.scope FROM send_sources x JOIN nodes n ON n.id=x.sender_id
            WHERE x.seq=? ORDER BY x.ordinal""", (seq,))]
        owner = (sources[0]["provider"], sources[0]["sessionId"])
        row = con.execute("""SELECT pending_seq,revision,content FROM form_drafts
            WHERE provider=? AND session_id=?""", owner).fetchone()
        same = row and row["pending_seq"] == seq
        content = json.loads(row["content"]) if row else {}
        # A failed replacement belongs to this saved revision, but only the
        # original paste is eligible for replacement in the external editor.
        retry = edit and content.get("replacementAttempt") == seq
        edited = same and content.get("submittedRevision") != row["revision"]
        if edit and not same and not retry:
            protect_draft(row)
        if edit or edited:
            # Keep subsequent user edits. A plain cancellation detaches those
            # edits, while a retry always requires an explicit destination.
            draft = content if edited or retry else dict(note=send["note"], sources=sources, scope=sources[0]["scope"])
            # Cancelling the original paste does not cancel a different attempt.
            if retry:
                draft.pop("replacementAttempt", None)
            previous = row["pending_seq"] if retry else None
            if not previous:
                draft.pop("pendingToken", None)
            draft.pop("submittedRevision", None)
            route = draft.get("routes", {}).get(draft.get("provider"))
            if edit or (route and parse_route_choice(route).get("m") == send["recipient_id"]):
                draft.update(provider="", routes={}, manualContent=True)
                if not draft.get("sources"):
                    draft["sources"] = sources
            draft["revision"] = uuid.uuid4().hex
            con.execute("""INSERT OR REPLACE INTO form_drafts(provider,session_id,revision,content,pending_seq)
                VALUES(?,?,?,?,?)""", (*owner, draft["revision"], json.dumps(draft), previous))
        elif same:
            con.execute("DELETE FROM form_drafts WHERE pending_seq=?", (seq,))
    return dict(provider=owner[0], sessionId=owner[1], message="転送を取り消しました。相手アプリの入力内容は変更していません。")


def pending_action(con, token, action):
    seq, created, _ = token.split(":", 2)
    send = con.execute(
        "SELECT s.* FROM deliveries s LEFT JOIN drafts d USING(seq) WHERE s.seq=? AND COALESCE(d.created_ms,0)=? AND s.rewound=0",
        (int(seq), int(created)),
    ).fetchone()
    if action in ("discard", "rewind"):
        if not send:
            raise BatonError("転送は既に取り消されたか削除されています。")
        return cancel_transfer(con, send, action == "rewind")
    if not send:
        return {}
    pid = send["pair"]
    if action == "copy":
        schedule_receipt_watch(con, send["seq"])
        owner = con.execute("SELECT provider,session_id FROM nodes WHERE id=?", (send["sender_id"],)).fetchone()
        return dict(body=send["body"], provider=owner[0], sessionId=owner[1])
    if action == "delete-transfer":
        with con:
            con.execute("DELETE FROM form_drafts WHERE pending_seq=?", (seq,))
            con.execute("DELETE FROM sends WHERE seq=?", (seq,))
            con.execute("DELETE FROM nodes WHERE id NOT IN (SELECT sender_id FROM send_sources UNION SELECT recipient_id FROM sends)")
        return dict(message="転送記録を削除しました")
    if send["receipt_status"] != "pending":
        if action == "restore" and send["receipt_status"] == "confirmed":
            return dict(status="送信済み", confirmed=True)
        return {}
    if action=="confirm" and not con.execute("SELECT session_id FROM nodes WHERE id=?",(send["recipient_id"],)).fetchone()[0]:
        raise BatonError("先に受領した会話を紐付けてください")
    if action in ("mark","confirm"):
        with con:
            if action == "mark":
                checkpoint(con,send)
            else:
                con.execute("UPDATE sends SET receipt_status='confirmed',pasted=1 WHERE seq=? AND receipt_status='pending'", (seq,))
        return dict(message="受領済みにしました" if action=="confirm" else "貼り付け済みにしました")
    return show_draft(con,group(con,pid),send,retry=True,reopen=True)


# Drafts hold transfer metadata (target_offset, created_ms).
# Monitoring is governed strictly by sends.receipt_status = 'pending'.


def open_target(con, provider, sid):
    adapter(provider).open(valid_id(provider, sid))

    pair = find_pair(con, provider, sid)
    if pair:
        observe(con, pair)
    return {}


def read_form(con, provider, sid):
    row = con.execute("""SELECT f.content,f.revision,s.receipt_status
        FROM form_drafts f LEFT JOIN sends s ON s.seq=f.pending_seq
        WHERE f.provider=? AND f.session_id=?""", (provider, sid)).fetchone()
    if not row:
        return None
    if row["receipt_status"] not in (None, "pending"):
        # Edits saved after the paste are a new draft when its original is confirmed.
        content = json.loads(row["content"])
        if content.get("submittedRevision") != row["revision"]:
            content.pop("pendingToken",None)
            content.pop("submittedRevision",None)
            with con:
                con.execute("UPDATE form_drafts SET content=?,pending_seq=NULL WHERE provider=? AND session_id=? AND revision=?",
                            (json.dumps(content),provider,sid,row["revision"]))
            return resolve_saved_cards(con,dict(content,revision=row["revision"]))
        with con:
            con.execute("""DELETE FROM form_drafts WHERE provider=? AND session_id=? AND revision=?
                AND pending_seq IN (SELECT seq FROM sends WHERE receipt_status!='pending')""",
                        (provider, sid, row["revision"]))
        return None
    return resolve_saved_cards(con, dict(json.loads(row["content"]), revision=row["revision"]))


def resolve_saved_cards(con, draft):
    for provider, value in draft.get("routes", {}).items():
        try:
            route = parse_route_choice(value)
        except BatonError:
            continue
        if route["k"] not in ("member", "return"):
            continue
        target = con.execute(
            "SELECT session_id,id AS pair FROM nodes WHERE id=? AND provider=?",
            (route["m"], provider),
        ).fetchone()
        if target and target["session_id"]:
            draft["routes"][provider] = encode_route_recent(target["pair"], provider, target["session_id"])
    return draft


def _pending_seq_for_draft(con, draft):
    token = draft.get("pendingToken") if isinstance(draft, dict) else None
    if not isinstance(token, str) or ":" not in token:
        return None
    head = token.split(":", 1)[0]
    if not head.isdigit():
        return None
    seq = int(head)
    exists = con.execute("SELECT 1 FROM sends WHERE seq=?", (seq,)).fetchone()
    return seq if exists else None


def _apply_transfer_result_to_draft_dict(draft, result):
    next_draft = dict(draft,pendingToken=result.get("token"))
    saved_routes = draft.get("routes")
    next_routes = dict(saved_routes) if isinstance(saved_routes, dict) else {}
    pair_id = result.get("pairId")
    member_id = result.get("memberId")
    result_provider = result.get("provider")
    if pair_id:
        for prov, value in list(next_routes.items()):
            if not isinstance(value, str) or not value:
                continue
            try:
                parsed = parse_route_choice(value)
            except BatonError:
                continue
            if (
                member_id
                and result_provider == prov
                and parsed.get("k") in ("new", "recent", "join")
            ):
                next_routes[prov] = encode_route_member(pair_id, prov, member_id)
            elif parsed.get("p") == "new":
                if parsed.get("k") == "new":
                    next_routes[prov] = encode_route_new(pair_id, parsed["pr"])
                elif parsed.get("k") == "recent":
                    next_routes[prov] = encode_route_recent(
                        pair_id, parsed["pr"], parsed["s"]
                    )
    next_draft["routes"] = next_routes
    return next_draft


def save_form(con, provider, sid, payload):
    draft = payload["draft"]
    draft.pop("replacementAttempt", None)
    with con:
        con.execute("BEGIN IMMEDIATE")
        current = con.execute(
            "SELECT revision,pending_seq,content FROM form_drafts WHERE provider=? AND session_id=?",
            (provider, sid),
        ).fetchone()
        if (current[0] if current else None) != payload["previous"]:
            raise BatonError("下書きが別の画面で更新されました。開き直してください。")
        origin = payload.get("moveFrom")
        if origin:
            protect_draft(current)
        if origin and origin.get("revision"):
            moved = con.execute("""DELETE FROM form_drafts WHERE provider=? AND session_id=? AND revision=?""",
                                (origin["provider"], origin["id"], origin["revision"]))
            if not moved.rowcount:
                raise BatonError("変更前の下書きが更新されました。開き直してください。")
        pending_seq = _pending_seq_for_draft(con, draft)
        # A pending token only authorizes edits of this exact form.
        if pending_seq and not con.execute("SELECT 1 FROM form_drafts WHERE provider=? AND session_id=? AND pending_seq=?",
                                           (provider,sid,pending_seq)).fetchone():
            raise BatonError("下書きが更新されました。開き直してください。")
        con.execute(
            """INSERT INTO form_drafts(provider,session_id,content,revision,pending_seq)
            VALUES(?,?,?,?,?)
            ON CONFLICT(provider,session_id) DO UPDATE SET
                content=excluded.content,
                revision=excluded.revision,
                pending_seq=excluded.pending_seq""",
            (provider, sid, json.dumps(draft), draft["revision"], pending_seq),
        )
    return {}


def clear_form(con, provider, sid, revision):
    with con:
        deleted = con.execute("DELETE FROM form_drafts WHERE provider=? AND session_id=? AND revision=?",
                              (provider, sid, revision)).rowcount
        if not deleted and con.execute("SELECT 1 FROM form_drafts WHERE provider=? AND session_id=?",
                                       (provider, sid)).fetchone():
            raise BatonError("別の画面で更新された下書きがあるため、破棄できませんでした。")
    return {}


def paste_form(con, provider, sid, revision, *, copy_only=False):
    row = con.execute("SELECT content,pending_seq FROM form_drafts WHERE provider=? AND session_id=? AND revision=?",
                      (provider, sid, revision)).fetchone()
    if not row:
        raise BatonError("下書きが更新されました。開き直してください。")
    draft = resolve_saved_cards(con, json.loads(row[0]))
    draft.pop("replacementAttempt", None)
    draft_scope = draft.get("scope", "since")
    result = paste(
        con,
        session(provider, sid),
        draft["note"],
        draft["routes"][draft["provider"]],
        draft_scope == "latest",
        scope=draft_scope, from_form=True, selections=draft.get("sources"), previous_seq=row["pending_seq"],
        copy_only=copy_only,
    )
    key = (provider, sid, revision)
    with con:
        if result.get("confirmed"):
            con.execute("DELETE FROM form_drafts WHERE provider=? AND session_id=? AND revision=?", key)
        elif result.get("token"):
            seq = int(result["token"].split(":", 1)[0])
            # A copy or failed replacement leaves the previously pasted text in the
            # composer. Keep that revision as the only authorized replacement.
            if "body" in result and row["pending_seq"] and con.execute(
                """SELECT 1 FROM sends old JOIN sends new USING(recipient_id)
                   WHERE old.seq=? AND new.seq=? AND old.seq!=new.seq
                   AND old.pasted=1 AND old.receipt_status='pending'""",
                (row["pending_seq"], seq),
            ).fetchone():
                con.execute("""UPDATE form_drafts SET content=?
                    WHERE provider=? AND session_id=? AND revision=? AND pending_seq=?""",
                    (json.dumps(dict(draft, replacementAttempt=seq)), *key, row["pending_seq"]))
                result["draft"] = dict(draft, revision=revision)
                return result
            updated_draft = dict(_apply_transfer_result_to_draft_dict(draft, result),submittedRevision=revision)
            con.execute(
                """UPDATE form_drafts SET content=?, pending_seq=?
                WHERE provider=? AND session_id=? AND revision=?""",
                (json.dumps(updated_draft), seq, *key),
            )
            result["draft"] = dict(updated_draft, revision=revision)
    return result


def current_form(con, provider, sid, *, form=True, publish=None, board=False, confirmed=(), listed=False):
    read_at = board_read_time()
    pair = find_pair(con, provider, sid)
    if board and listed and provider in confirmed:
        # The card supplies the title. Only return matching and project
        # resolution require the adapter's full session metadata.
        s = Session(provider, valid_id(provider, sid), "", "")
    else:
        s = session(provider, sid)
    if pair and (not board or con.execute(
        "SELECT 1 FROM form_drafts WHERE provider=? AND session_id=? AND pending_seq IS NOT NULL",
        (s.provider, s.id),
    ).fetchone()):
        with (STATE / "send.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                observe(con, pair)
    saved_draft = (
        read_form(con, s.provider, s.id)
        if form
        else None
    )
    identity = dict(provider=s.provider, id=s.id, title=s.title)

    if board:
        identity["readAt"] = read_at
    verified = []
    known_active = set()
    selected_sessions = _extract_active_recent_draft_target(saved_draft)

    def send_primary(primary):
        provider = (saved_draft or {}).get("provider") or primary["defaultProvider"]
        selected = (saved_draft or {}).get("routes", {}).get(provider) or primary["defaults"].get(provider)
        # Saved cards use session ids, including when they now belong to a
        # group. Verify the matching option and return its current route value.
        if provider not in confirmed and provider in ADAPTERS and not verified:
            option = next((item for item in primary["options"] if item["value"] == selected
                           or (item["provider"], item.get("sessionId")) in selected_sessions), None)
            if option and option.get("sessionId") and adapter(provider).verified_route(option, known_active):
                verified.append(option["value"])
        primary["verifiedRoutes"] = verified
        payload = dict(source={**identity, **primary}, draft=saved_draft)
        if board:
            payload["progress"] = True
        publish(payload)

    choices = routes(
        con, s, offer_recent=True,
        recent_limit=None if form else 20,
        extra_recent=_extract_recent_draft_targets(saved_draft),
        primary_recent={(p, target) for p, target in selected_sessions if p not in confirmed},
        board=board,
        known_active=known_active,
        on_primary=send_primary if publish else None,
    )
    if publish:
        choices["verifiedRoutes"] = verified
    source = {**identity, **choices}
    if form:
        return dict(source=source, draft=saved_draft)
    return source
