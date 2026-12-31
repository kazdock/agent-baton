"""Copy-only operations for the paired phone. Never invoke desktop paste or open."""
from contextlib import closing
import hashlib
import json
import sqlite3
import sys
import uuid

import baton
from cli import send_lock


def selection(data):
    items = data.get("sources")
    if items is None:
        items = [dict(provider=data["provider"], sessionId=data["id"],
                      scope="latest" if data.get("latest") is True else "since")]
    if not isinstance(items, list) or not 1 <= len(items) <= 24:
        raise baton.BatonError("送信元を1〜24件選んでください。")
    for item in items:
        if item["scope"] not in ("since", "latest") or item["provider"] not in baton.PROVIDERS:
            raise ValueError
        baton.valid_id(item["provider"], item["sessionId"])
    if (items[0]["provider"], items[0]["sessionId"]) != (data["provider"], data["id"]):
        raise baton.BatonError("送信元が変わりました。もう一度選んでください。")
    return items


def destination(con, data):
    route = baton.parse_route_choice(data["route"])
    if route["k"] not in ("member", "recent", "join", "new"):
        raise ValueError
    node = baton.destination_node(con, route)
    target = node["session_id"] if node else route.get("s")
    if "targetId" in data and data["targetId"] != target:
        raise baton.BatonError("宛先が変わりました。転送先を選び直してください。")
    return route, node


def packet_version(history):
    # The random envelope ID is assigned again on copy. Compare the quoted turns.
    normalized = baton.HANDOFF_OPEN.sub("<reference_conversations>\n", history, count=1)
    return hashlib.sha256(normalized.encode()).hexdigest()


def packet_preview(con, data):
    route, node = destination(con, data)
    graph, _, previews = baton.packet(con, selection(data), route["pr"], node["id"] if node else None)
    for item in previews:
        if item.get("error") in baton.EXCHANGE_NOTICES.values():
            raise baton.BatonError(item["error"])
    if any(item.get("error") for item in previews):
        raise baton.BatonError("読み取れない送信元があります。会話を確認してください。")
    history = graph.render()
    result = dict(sources=previews, netTurns=len(graph.turns()), characters=len(history),
                  version=packet_version(history))
    if data.get("full") is True:
        result["history"] = history
    return result


def lookup_transfer(con, token):
    seq, created, _ = token.split(":", 2)
    return con.execute(
        """SELECT s.*,d.created_ms,n.session_id,n.provider FROM deliveries s
           JOIN nodes n ON s.recipient_id=n.id JOIN drafts d USING(seq)
           WHERE s.seq=? AND d.created_ms=? AND NOT s.rewound""",
        (int(seq), int(created)),
    ).fetchone()


def transfer(con, data):
    items = selection(data)
    note = data["note"]
    if not isinstance(note, str):
        raise ValueError
    # Atomically associate a request with its saved packet. A suspended phone
    # can lose the HTTP response even though the Mac has committed a new slot.
    request_id = data.get("requestId")
    if request_id:
        request_id = uuid.UUID(request_id).hex
        signature = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        con.execute("""CREATE TABLE IF NOT EXISTS mobile_requests(
            id TEXT PRIMARY KEY, signature TEXT NOT NULL, seq INTEGER NOT NULL
            REFERENCES sends(seq) ON DELETE CASCADE)""")
        prior = con.execute("""SELECT m.signature, s.*, n.session_id FROM mobile_requests m
            JOIN deliveries s USING(seq) JOIN nodes n ON n.id=s.recipient_id
            WHERE m.id=?""", (request_id,)).fetchone()
        if prior:
            if prior["signature"] != signature or prior["rewound"] or prior["receipt_status"] == "dismissed":
                raise baton.BatonError("下書きが更新されました。もう一度選んでください。")
            if prior["receipt_status"] == "confirmed":
                return dict(confirmed=True, status="送信済み")
            if "targetId" in data and prior["session_id"] != data["targetId"]:
                raise baton.BatonError("宛先が変わりました。受領確認中の転送から宛先を確認してください。")
            return baton.show_draft(con, baton.group(con, prior["pair"]), prior, retry=True, copy_only=True)

    route, node = destination(con, data)
    source = baton.session(data["provider"], data["id"])
    previous = None
    if data.get("replace"):
        previous = lookup_transfer(con, data["replace"])
        sender = baton.find_participant(con, source.provider, source.id)
        if (not previous or not sender or not node or previous["pasted"]
                or previous["receipt_status"] != "pending" or sender["id"] != previous["sender_id"]
                or node["id"] != previous["recipient_id"]):
            raise baton.BatonError("差し替え対象の下書きが更新されました。もう一度確認してください。")

    def finalize(send):
        # paste() observes receipts again before it starts its write transaction.
        # Re-check the selected session after that observation and before commit.
        if "targetId" in data:
            actual = con.execute("SELECT session_id FROM nodes WHERE id=?", (send["recipient_id"],)).fetchone()
            if not actual or actual[0] != data["targetId"]:
                raise baton.BatonError("宛先が変わりました。転送先を選び直してください。")
        if data.get("version"):
            history = send["body"][len(note) + 2:] if note else send["body"]
            if packet_version(history) != data["version"]:
                raise baton.BatonError("プレビュー後に会話が変わりました。本文を再確認してください。")
        if previous and previous["seq"] != send["seq"]:
            replaced = con.execute("""UPDATE sends SET receipt_status='dismissed'
                WHERE seq=? AND receipt_status='pending' AND NOT pasted AND NOT rewound""", (previous["seq"],))
            if not replaced.rowcount:
                raise baton.BatonError("下書きが更新されました。もう一度確認してください。")
        if request_id:
            con.execute("INSERT INTO mobile_requests VALUES(?,?,?)", (request_id, signature, send["seq"]))

    return baton.paste(con, source, note, data["route"], selections=items, copy_only=True,
                       from_form=bool(previous) or len(items) > 1, previous_seq=previous["seq"] if previous else None,
                       finalize_draft=finalize)


def pending(con, data):
    token, action = data["token"], data["action"]
    if action not in ("copy", "discard", "confirm", "bind", "delete-transfer"):
        raise ValueError
    row = lookup_transfer(con, token)
    if not row or (action != "delete-transfer" and row["receipt_status"] != "pending"):
        raise baton.BatonError("この転送は更新されました。一覧を確認してください。")
    if action == "bind":
        if row["session_id"] is not None or row["provider"] != data["provider"]:
            raise baton.BatonError("紐付け先が変わりました。一覧を確認してください。")
        if baton.adapter(row["provider"]).is_archived(baton.valid_id(row["provider"], data["id"])):
            raise baton.BatonError("アーカイブ済みの会話です。")
        result = baton.manual_bind_slot(con, row["pair"], row["recipient_id"], data["id"])
        return dict(confirmed=result["autoConfirmed"])
    return baton.pending_action(con, token, action)


def mobile(con, operation, data):
    if not isinstance(data, dict):
        raise ValueError
    if operation == "pending":
        with send_lock():
            return pending(con, data)
    if operation == "receipts":
        tokens = data["tokens"]
        if not isinstance(tokens, list) or len(tokens) > 100:
            raise ValueError
        receipts = []
        for token in tokens:
            row = lookup_transfer(con, token)
            if row and row["receipt_status"] == "confirmed":
                receipts.append(dict(token=token, provider=row["provider"], id=row["session_id"]))
        return dict(receipts=receipts)
    if operation == "packet":
        return packet_preview(con, data)
    if operation == "transfer":
        with send_lock():
            return transfer(con, data)
    provider, sid = data["provider"], data["id"]
    if operation == "preview":
        return baton.preview(con, dict(operation="session_preview", provider=provider, session=sid))
    if operation == "routes":
        source = baton.session(provider, sid)
        with send_lock():
            pair = baton.find_pair(con, provider, sid)
            if pair:
                baton.observe(con, pair)
        routes = baton.routes(con, source, offer_recent=True, terminal=True, recent_limit=None)
        for item in routes["options"]:
            if item["kind"] in ("linked", "return") and item["sessionId"]:
                item["label"] = baton._member_display_title(item["provider"], item["sessionId"], item["label"])
        return dict(options=routes["options"], default=routes["default"], newChatNotice=routes["newChatNotice"])
    raise ValueError


if __name__ == "__main__":
    try:
        with closing(baton.database()) as db:
            result = mobile(db, sys.argv[1], json.load(sys.stdin))
        print(json.dumps(result))
    except baton.BatonError as exc:
        print(json.dumps(dict(error=str(exc))))
    except (ValueError, TypeError, KeyError, AttributeError, OSError, sqlite3.Error):
        print(json.dumps(dict(error="転送情報を確認できません。もう一度一覧から選んでください。")))
