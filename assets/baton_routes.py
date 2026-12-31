"""Resolve participants and preview dialogue deltas for available transfer routes."""

import hashlib
import json
import os
import queue
import sqlite3
import threading
import time
from baton_adapters import _load_unarchived_recent_session, adapter, recent_sessions, session
from baton_common import (
    HISTORY_TURN_SEPARATOR, SPEAKER_PREFIX, compact_line, digest, git_common_root, strip_send_history,
)
from baton_receipts import receipt_in
from baton_store import find_pair, group
from collections import Counter, defaultdict
from dialogue import Dialogue
from external import BatonError
from pathlib import Path
from providers import PROVIDERS, REGISTRY


def member_of_session(pair, provider, sid):
    if not pair:
        return None
    for member in pair.get("bound", ()):
        if member["provider"] == provider and member["session_id"] == sid:
            return member
    return None


def member_short_label(pair, participant, *, extra_providers=()):
    if participant.get("label"):
        return participant["label"]
    provider = participant["provider"]
    active = pair.get("participants", ()) if pair else ()
    count = sum(1 for item in active if item["provider"] == provider)
    if participant.get("id") not in {item["id"] for item in active}:
        count += 1
    count += sum(1 for item in extra_providers if item == provider)
    if count >= 2:
        return f"{provider} #{participant.get('ordinal', 1)}"
    return provider


def encode_route_member(pair_id, provider, member_id):
    return json.dumps(
        {"k": "member", "p": pair_id, "pr": provider, "m": member_id},
        ensure_ascii=False,
    )


def encode_route_new(pair_id, provider):
    return json.dumps(
        {"k": "new", "p": pair_id, "pr": provider},
        ensure_ascii=False,
    )


def encode_route_recent(pair_id, provider, sid, *, kind="recent"):
    return json.dumps(
        {"k": kind, "p": pair_id, "pr": provider, "s": sid},
        ensure_ascii=False,
    )


def encode_route_return(pair_id, provider, sender_member_id, slot_member_id):
    return json.dumps(
        {
            "k": "return",
            "p": pair_id,
            "pr": provider,
            "m": sender_member_id,
            "slot": slot_member_id,
        },
        ensure_ascii=False,
    )


def parse_route_choice(choice):
    try:
        parsed = json.loads(choice)
    except (TypeError, ValueError) as exc:
        raise BatonError("送信先の指定形式が不正です。フォームを開き直してください。") from exc
    if isinstance(parsed, dict):
        kind = parsed.get("k")
        key = parsed.get("p")
        provider = parsed.get("pr")
        if provider not in PROVIDERS or not isinstance(key, str) or not key:
            raise BatonError("送信先の指定形式が不正です。フォームを開き直してください。")
        if kind == "member":
            member_id = parsed.get("m")
            if not isinstance(member_id, str) or not member_id:
                raise BatonError("送信先の参加者 ID が不正です。フォームを開き直してください。")
            return dict(k="member", p=key, pr=provider, m=member_id)
        if kind == "new":
            return dict(k="new", p=key, pr=provider)
        if kind in ("recent", "join"):
            sid = parsed.get("s")
            if not isinstance(sid, str) or not sid:
                raise BatonError("送信先の会話 ID が不正です。フォームを開き直してください。")
            return dict(k=kind, p=key, pr=provider, s=sid)
        if kind == "return":
            member_id = parsed.get("m")
            slot_id = parsed.get("slot")
            if (
                not isinstance(member_id, str)
                or not member_id
                or not isinstance(slot_id, str)
                or not slot_id
            ):
                raise BatonError("戻り先の指定形式が不正です。フォームを開き直してください。")
            return dict(k="return", p=key, pr=provider, m=member_id, slot=slot_id)
        raise BatonError("送信先の指定形式が不正です。フォームを開き直してください。")
    if (
        isinstance(parsed, list)
        and len(parsed) == 3
        and isinstance(parsed[0], str)
        and parsed[1] in PROVIDERS
        and (parsed[2] is None or isinstance(parsed[2], str))
    ):
        return dict(k="legacy", p=parsed[0], pr=parsed[1], s=parsed[2])
    raise BatonError("送信先の指定形式が不正です。フォームを開き直してください。")


def _resolve_participant_pair_ids(
    con,
    pair,
    pair_id,
    source,
    destination=None,
    *,
    source_id=None,
    recipient_id=None,
    new_recipient=False,
):
    if (pair is None or "by_id" not in pair) and pair_id and pair_id != "new":
        pair = group(con, pair_id)
    if source_id is None and pair:
        found = member_of_session(pair, source.provider, source.id)
        if found:
            source_id = found["id"]
    dest_provider = None
    if new_recipient:
        if destination not in PROVIDERS:
            raise BatonError("送信先を選択してください。")
        dest_provider = destination
        recipient_id = None
    elif recipient_id is not None:
        if pair and recipient_id in pair["by_id"]:
            dest_provider = pair["by_id"][recipient_id]["provider"]
        elif destination in PROVIDERS:
            dest_provider = destination
    elif destination is not None:
        if pair and destination in pair["by_id"]:
            recipient_id = destination
            dest_provider = pair["by_id"][destination]["provider"]
        elif destination in PROVIDERS:
            dest_provider = destination
            if pair:
                matches = [
                    p
                    for p in pair["participants"]
                    if p["provider"] == destination and p["id"] != source_id
                ]
                if len(matches) == 1:
                    recipient_id = matches[0]["id"]
                elif len(matches) > 1:
                    raise BatonError("送信先を選択してください。")
        else:
            raise BatonError("送信先を選択してください。")
    elif pair:
        others = [p for p in pair["bound"] if p["id"] != source_id]
        if len(others) == 1:
            recipient_id = others[0]["id"]
            dest_provider = others[0]["provider"]
        elif len(others) == 0:
            pending_others = [p for p in pair["pending_slots"] if p["id"] != source_id]
            if len(pending_others) == 1:
                recipient_id = pending_others[0]["id"]
                dest_provider = pending_others[0]["provider"]
            elif len(pending_others) == 0 and adapter(source.provider).legacy_peer:
                dest_provider = adapter(source.provider).legacy_peer
            else:
                raise BatonError("送信先を選択してください。")
        else:
            raise BatonError("送信先を選択してください。")
    return pair, source_id, recipient_id, dest_provider


class DialogueSnapshot:
    """Share prefix identities, checksums and receipt evidence for one log read.

    A form can preview many recipients and scopes. Submission always starts
    with a new snapshot, including after an edit or truncation of the log.
    """

    def __init__(self, source, messages, *, exchange_prompt=None):
        self.source = source
        self.messages = messages
        self._checksums = {}
        self._received = {}
        self.keys = []
        identity = [source.provider, source.id]
        if exchange_prompt is not None:
            # A visible pair has no transcript position. Keep it in its own
            # namespace and never expose the prompt as a transferred turn.
            identity.extend(["latest_exchange", exchange_prompt])
        prefix = hashlib.sha256(json.dumps(identity).encode())
        self.exchange_prompt = exchange_prompt
        for role, text in messages:
            # Length framing makes the prefix independent of message boundaries in
            # the text. An edited prefix produces new IDs for the affected suffix.
            encoded = json.dumps([role, text], ensure_ascii=False).encode()
            prefix.update(len(encoded).to_bytes(8, "big"))
            prefix.update(encoded)
            self.keys.append(prefix.hexdigest())

    def checksum(self, boundary):
        if boundary not in self._checksums:
            prefix = self.messages[:boundary]
            self._checksums[boundary] = digest(prefix if self.exchange_prompt is None else
                                               ["latest_exchange", self.exchange_prompt, prefix])
        return self._checksums[boundary]

    def received(self, con, pair_id, source_id):
        cache_key = pair_id, source_id
        if cache_key in self._received:
            return self._received[cache_key]
        source, messages = self.source, self.messages
        received = {}
        if pair_id and pair_id != "new" and source_id:
            for delivery in con.execute(
                "SELECT s.sender_id,s.scope,s.note,s.body,g.nodes,COALESCE(d.target_offset,0) AS offset "
                "FROM deliveries s LEFT JOIN drafts d ON d.seq=s.seq "
                "LEFT JOIN send_dialogues g ON g.seq=s.seq "
                "WHERE s.recipient_id=? AND s.rewound=0 AND s.receipt_status='confirmed' ORDER BY s.seq",
                (source_id,),
            ):
                receipt = receipt_in(
                    source.provider,
                    messages,
                    delivery["body"],
                    delivery["note"],
                    delivery["offset"],
                )
                if receipt is None:
                    continue
                index, authored = receipt
                # Edited notes and scope switches can leave equivalent drafts.
                # Compare what would be forwarded, including the original authorship.
                history = strip_send_history(delivery["note"], delivery["body"])
                legacy_turns = delivery["nodes"] is None and delivery["scope"] != "ref" and (
                    bool(SPEAKER_PREFIX.match(history))
                    or (delivery["scope"] in ("since", "latest") and ": " in history.partition("\n")[0])
                )
                candidate = (delivery["sender_id"], authored, history, delivery["nodes"], legacy_turns)
                if received.setdefault(index, candidate) != candidate:
                    received[index] = None
        self._received[cache_key] = received
        return received


def select_dialogue(
    con,
    pair_id,
    transcript,
    destination,
    *,
    latest=False,
    before_seq=None,
    source_id=None,
    recipient_id=None,
    pair=None,
    new_recipient=False,
):
    source, messages = transcript.source, transcript.messages
    # A transcript can be edited or truncated. Resume from the furthest confirmed receipt
    # whose source prefix still exists rather than skipping unverified turns.
    pair, source_id, recipient_id, dest_provider = _resolve_participant_pair_ids(
        con,
        pair,
        pair_id,
        source,
        destination,
        source_id=source_id,
        recipient_id=recipient_id,
        new_recipient=new_recipient,
    )
    start = 0
    if not latest and pair_id and pair_id != "new" and source_id and recipient_id:
        for boundary, checksum in con.execute(
            "SELECT DISTINCT boundary,digest FROM edges WHERE sender_id=? "
            "AND recipient_id=? AND receipt_status='confirmed' AND rewound=0 "
            "AND (scope IS NULL OR scope IN ('since','latest')) "
            "AND boundary<=? AND (? IS NULL OR seq<?) "
            "ORDER BY boundary DESC",
            (
                source_id,
                recipient_id,
                len(messages),
                before_seq,
                before_seq,
            ),
        ):
            if transcript.checksum(boundary) == checksum:
                start = boundary
                break
    if latest:
        # An explicit choice covers turns handed over outside Agent Baton, so it
        # ignores the checkpoint and quotes from the most recent reply.
        replies = [i for i, (role, _) in enumerate(messages) if role == "assistant"]
        start = replies[-1] if replies else len(messages)
    received = transcript.received(con, pair_id, source_id)
    extra_providers = ()
    if recipient_id is None and dest_provider == source.provider:
        extra_providers = (dest_provider,)
    if pair and source_id and source_id in pair["by_id"]:
        assistant_speaker = member_short_label(
            pair, pair["by_id"][source_id], extra_providers=extra_providers
        )
    elif extra_providers:
        assistant_speaker = f"{source.provider} #1"
    else:
        assistant_speaker = source.provider
    dialogue = Dialogue()
    omitted = set()
    for index, (role, text) in enumerate(messages):
        key = transcript.keys[index]
        parents = dialogue.tips.copy()
        visible = index >= start
        speaker = "Me" if role == "user" else assistant_speaker
        if received.get(index):
            sender, authored, history, nodes, legacy_turns = received[index]
            returning = False
            if nodes is not None and history:
                snapshot = Dialogue.from_json(nodes)
                # A receipt cannot be the cause of its own quoted history.
                if key not in snapshot.nodes:
                    dialogue.include(snapshot)
                    if not visible or returning:
                        omitted.update(k for k, (_, _, content) in snapshot.nodes.items() if content)
                    parents.extend(snapshot.tips)
                    text = authored
            elif returning or not history:
                text = authored
            elif legacy_turns:
                # Old packets have no provenance. Keep their original linear
                # expansion without deduplicating similarly worded turns.
                for n, chunk in enumerate(HISTORY_TURN_SEPARATOR.split(history)):
                    who, _, content = chunk.partition(": ")
                    legacy_key = f"{key}:{n}"
                    dialogue.add(legacy_key, parents, who, content)
                    if not visible:
                        omitted.add(legacy_key)
                    parents = [legacy_key]
                text = authored
        dialogue.add(key, parents, speaker, text, (source.provider, source.id, role))
        if not visible:
            omitted.add(key)
        dialogue.tips = [key]
    dialogue.omit(omitted)
    if recipient_id:
        dialogue.omit(known_turns(con, recipient_id, dialogue))
    return dialogue


def route_preview(
    con,
    pair_id,
    transcript,
    destination,
    *,
    source_id=None,
    recipient_id=None,
    pair=None,
    new_recipient=False,
):
    source, messages = transcript.source, transcript.messages
    # At the same transcript boundary, record_transfer may reuse a saved packet or
    # rebuild it against older checkpoints, depending on the submitted note.
    pair, resolved_source_id, resolved_recipient_id, dest_provider = _resolve_participant_pair_ids(
        con,
        pair,
        pair_id,
        source,
        destination,
        source_id=source_id,
        recipient_id=recipient_id,
        new_recipient=new_recipient,
    )
    def summarize(turns):
        if not turns:
            return dict(turns=0, speaker="", snippet="")
        speaker, text = turns[-1]
        return dict(
            turns=len(turns),
            speaker=speaker,
            snippet=compact_line(text, limit=60),
        )

    since_dialogue = select_dialogue(
        con,
        pair_id,
        transcript,
        dest_provider,
        latest=False,
        source_id=resolved_source_id,
        recipient_id=resolved_recipient_id,
        pair=pair,
        new_recipient=new_recipient,
    )
    latest_dialogue = select_dialogue(
        con,
        pair_id,
        transcript,
        dest_provider,
        latest=True,
        source_id=resolved_source_id,
        recipient_id=resolved_recipient_id,
        pair=pair,
        new_recipient=new_recipient,
    )
    return dict(since=summarize(since_dialogue.turns()), latest=summarize(latest_dialogue.turns()))


def known_turns(con, recipient_id, dialogue):
    # Empty checkpoints preserve ancestry but convey no text.
    target = con.execute("SELECT provider,session_id FROM nodes WHERE id=?", (recipient_id,)).fetchone()
    known = {key for key, origin in dialogue.origins.items() if target and origin[:2] == tuple(target)}
    for nodes, in con.execute("""SELECT nodes FROM sends JOIN send_dialogues USING(seq)
            WHERE recipient_id=? AND receipt_status='confirmed' AND NOT rewound""", (recipient_id,)):
        known.update(k for k, (_, _, text) in Dialogue.from_json(nodes).nodes.items() if text)
    return known


def _member_display_title(provider, sid, fallback):
    try:
        return session(provider, sid).title or fallback
    except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
        return fallback


def _extract_recent_draft_targets(saved_draft):
    extra = set()
    if not isinstance(saved_draft, dict):
        return extra
    saved_routes = saved_draft.get("routes")
    if not isinstance(saved_routes, dict):
        return extra
    for value in saved_routes.values():
        if not isinstance(value, str) or not value:
            continue
        try:
            parsed = parse_route_choice(value)
        except BatonError:
            continue
        if parsed.get("k") in ("recent", "join") and parsed.get("pr") in PROVIDERS and parsed.get("s"):
            extra.add((parsed["pr"], parsed["s"]))
    return extra


def _extract_active_recent_draft_target(saved_draft):
    if not isinstance(saved_draft, dict):
        return set()
    provider = saved_draft.get("provider")
    saved_routes = saved_draft.get("routes")
    if provider not in PROVIDERS or not isinstance(saved_routes, dict):
        return set()
    value = saved_routes.get(provider)
    if not isinstance(value, str) or not value:
        return set()
    try:
        parsed = parse_route_choice(value)
    except BatonError:
        return set()
    if parsed.get("k") in ("recent", "join") and parsed.get("pr") == provider and parsed.get("s"):
        return {(parsed["pr"], parsed["s"])}
    return set()


def collect_recent_options(providers, accept, limit, timeout=15):
    """Prefetch four sessions per provider; only the caller touches the Baton DB."""
    messages = queue.Queue()
    finished = object()
    stops = {p: threading.Event() for p in providers}
    capacity = {p: threading.Semaphore(4) for p in providers}
    deadline = time.monotonic() + timeout

    def produce(provider):
        stop = stops[provider]
        try:
            sessions = iter(recent_sessions(provider))
            while not stop.is_set() and time.monotonic() < deadline:
                if not capacity[provider].acquire(timeout=0.05):
                    continue
                if stop.is_set():
                    break
                try:
                    target = next(sessions)
                except StopIteration:
                    break
                messages.put((provider, target))
        except Exception:
            # An unavailable provider must not discard the other columns.
            pass
        finally:
            messages.put((provider, finished))

    threads = [threading.Thread(target=produce, args=(p,), daemon=True) for p in providers]
    pending = set(providers)
    counts = Counter()
    try:
        for thread in threads:
            thread.start()
        while pending:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                provider, value = messages.get(timeout=remaining)
            except queue.Empty:
                break
            if provider not in pending:
                continue
            if value is finished:
                pending.remove(provider)
                continue
            if accept(provider, value):
                counts[provider] += 1
                if limit is not None and counts[provider] >= limit:
                    stops[provider].set()
                    pending.remove(provider)
            capacity[provider].release()
    finally:
        for stop in stops.values():
            stop.set()
        for thread in threads:
            if thread.ident is not None:
                thread.join(timeout=0.1)
    return pending


def preferred_recipients(con, pair_id=None):
    query = """
        SELECT m.id, COALESCE(r.recipient_id,
            (SELECT CASE WHEN sender_id=m.id THEN recipient_id ELSE sender_id END
             FROM edges WHERE receipt_status='confirmed' AND (sender_id=m.id OR recipient_id=m.id) ORDER BY seq DESC,ordinal LIMIT 1))
        FROM nodes m LEFT JOIN route_preferences r ON r.sender_id=m.id
        WHERE m.session_id IS NOT NULL"""
    return dict(con.execute(query + " AND m.id=?", (pair_id,)) if pair_id else con.execute(query))


def new_project_label(con, provider, pair, source_member_id, source):
    cwd = pair["cwd"] if pair else source.cwd
    target_cwd, project = adapter(provider).workspace(
        con, pair, source_member_id or source.provider, source
    )
    if not project:
        folder = source.cwd or source.origin_cwd or cwd
        main = git_common_root(folder, include_subdirectories=True)
        name = Path(main or folder or "").name or "作業フォルダ"
        return None, f"{provider} で新しい会話を始めるには、{name} のフォルダ登録が必要です。"
    if target_cwd == os.path.realpath(cwd):
        return "新規会話", None
    main = git_common_root(cwd, include_subdirectories=True)
    folder = "メインの作業フォルダ" if main and target_cwd == os.path.realpath(main) else target_cwd
    return f"新規会話（{folder}）", None


def routes(
    con,
    source,
    *,
    offer_recent=False,
    recent_limit=20,
    extra_recent=None,
    primary_recent=None,
    known_active=None,
    on_primary=None,
    terminal=False,
    board=False,
):
    pair = find_pair(con, source.provider, source.id)
    source_member = member_of_session(pair, source.provider, source.id) if pair else None
    source_member_id = source_member["id"] if source_member else None
    options = []
    workspace_checks = []
    transcript = None
    if not terminal and not board:
        try:
            transcript = DialogueSnapshot(source, source.messages())
        except (BatonError, OSError, ValueError, TypeError, sqlite3.Error):
            transcript = None
    preview_cache = {}

    def preview_for(
        key,
        dest_provider,
        *,
        src_id=None,
        recip_id=None,
        target_pair=None,
        new_recipient=False,
    ):
        if transcript is None:
            return None
        # New recipients share the dialogue, except for same-app speaker labels.
        category = (dest_provider == source.provider) if new_recipient else dest_provider
        cache_key = (key, category, src_id, recip_id, new_recipient)
        if cache_key not in preview_cache:
            try:
                preview_cache[cache_key] = route_preview(
                    con,
                    key,
                    transcript,
                    dest_provider,
                    source_id=src_id,
                    recipient_id=recip_id,
                    pair=target_pair,
                    new_recipient=new_recipient,
                )
            except (BatonError, OSError, ValueError, TypeError, sqlite3.Error):
                preview_cache[cache_key] = None
        return preview_cache[cache_key]

    def add(
        value,
        provider,
        title,
        label,
        *,
        kind="recent",
        session_id=None,
        member_id=None,
        short_label=None,
        ordinal=None,
        pending=False,
        slot_id=None,
        preview_key="new",
        preview_src_id=None,
        preview_recip_id=None,
        preview_pair=None,
        preview_new_recipient=False,
    ):
        item = dict(
            value=value,
            title=title,
            label=label,
            provider=provider,
            kind=kind,
            sessionId=session_id,
        )
        if member_id is not None:
            item["memberId"] = member_id
            item["shortLabel"] = short_label
        if ordinal is not None:
            item["ordinal"] = ordinal
        if pending:
            item["pending"] = True
        if slot_id is not None:
            item["slotId"] = slot_id
        preview = preview_for(
            preview_key,
            provider,
            src_id=preview_src_id,
            recip_id=preview_recip_id,
            target_pair=preview_pair,
            new_recipient=preview_new_recipient,
        )
        if preview is not None:
            item["preview"] = preview
        options.append(item)
        return value

    origin_member_id = None
    auto_return_slot_id = None
    key = pair["id"] if pair else "new"
    preferred_member_id = origin_member_id
    if pair and not preferred_member_id and source_member_id:
        preferred_member_id = preferred_recipients(con, key).get(source_member_id)
    if preferred_member_id and pair:
        pref_member = pair["by_id"].get(preferred_member_id)
        if not pref_member or not pref_member["active"] or preferred_member_id == source_member_id:
            preferred_member_id = None

    confirmed_peers = {r[0] for r in con.execute("""
        SELECT CASE WHEN sender_id=? THEN recipient_id ELSE sender_id END FROM edges
        WHERE receipt_status='confirmed' AND (sender_id=? OR recipient_id=?)""",
        (source_member_id, source_member_id, source_member_id))} if source_member_id else set()
    defaults = {}
    new_chat_notice = None
    linked_other_providers = []
    linked_same_providers = []
    auto_other_providers = []
    auto_same_providers = []
    recent_positions = {}

    for provider in PROVIDERS:
        same_provider_members = (
            [p for p in pair["participants"] if p["provider"] == provider] if pair else []
        )
        other_members = [
            p for p in same_provider_members if p["id"] != source_member_id
        ]
        multiple_of_provider = len(same_provider_members) >= 2
        provider_default = None
        preferred_value = None
        first_linked_value = None

        for member in other_members:
            short = member_short_label(pair, member)
            value = encode_route_member(key, provider, member["id"])
            if member["session_id"] is not None:
                m_title = (
                    _member_display_title(provider, member["session_id"], pair["title"])
                    if multiple_of_provider and not board
                    else pair["title"]
                )
                title = f"{short} · {m_title}"
                label = (
                    f"{short} · {m_title}（連携済み）"
                    if multiple_of_provider
                    else f'{pair["title"]}（連携済み）'
                )
                add(
                    value,
                    provider,
                    title,
                    label,
                    kind="linked",
                    session_id=member["session_id"],
                    member_id=member["id"],
                    short_label=short,
                    ordinal=member["ordinal"],
                    pending=False,
                    preview_key=key,
                    preview_src_id=source_member_id,
                    preview_recip_id=member["id"],
                    preview_pair=pair,
                )
            else:
                draft = con.execute(
                    "SELECT pasted,note,scope,sender_id FROM deliveries WHERE recipient_id=? AND rewound=0 AND receipt_status='pending' "
                    "ORDER BY (sender_id=?) DESC,seq DESC LIMIT 1", (member["id"], source_member_id)
                ).fetchone()
                if not draft:
                    continue
                status = "貼り付け済み・送信未確認" if draft["pasted"] else "貼り付け未確認の下書き"
                excerpt = " ".join(draft["note"].split())[:48]
                label = f"{status} · {excerpt}" if excerpt else status
                if multiple_of_provider:
                    label = f"{short} · {label}"
                title = label
                add(
                    value,
                    provider,
                    title,
                    label,
                    kind="linked",
                    session_id=None,
                    member_id=member["id"],
                    short_label=short,
                    ordinal=member["ordinal"],
                    pending=True,
                    preview_key=key,
                    preview_src_id=source_member_id,
                    preview_recip_id=member["id"],
                    preview_pair=pair,
                )
                if draft["sender_id"] == source_member_id:
                    options[-1]["draftNote"] = draft["note"]
                    options[-1]["draftScope"] = draft["scope"] or "since"
            if member["id"] in confirmed_peers:
                first_linked_value = first_linked_value or value
            if member["id"] == preferred_member_id:
                preferred_value = value

        if first_linked_value:
            if provider == source.provider:
                linked_same_providers.append(provider)
            else:
                linked_other_providers.append(provider)

        new_value = None
        label = "新規会話"
        if on_primary and REGISTRY[provider]["state"] == "hidden":
            label = None
        elif adapter(provider).project_workspace and not terminal:
            if board:
                # Reserve the slot immediately. A project-dependent option is
                # neither a confirmed selection nor usable until checked.
                workspace_checks.append(provider)
            else:
                label, notice = new_project_label(con, provider, pair, source_member_id, source)
                if notice and not first_linked_value:
                    new_chat_notice = notice
        if label:
            new_value = add(
                encode_route_new(key, provider),
                provider,
                f"{provider} · {label}",
                label,
                kind="new",
                preview_key=key,
                preview_src_id=source_member_id,
                preview_recip_id=None,
                preview_pair=pair,
                preview_new_recipient=True,
            )
            if provider in workspace_checks:
                options[-1]["checkingWorkspace"] = True

        if new_value:
            if provider == source.provider:
                auto_same_providers.append(provider)
            else:
                auto_other_providers.append(provider)

        recent_positions[provider] = len(options)
        provider_default = preferred_value or first_linked_value or new_value
        if provider_default:
            defaults[provider] = provider_default

    return_defaults = {}
    preferred_provider = (
        pair["by_id"][preferred_member_id]["provider"]
        if pair and preferred_member_id and preferred_member_id in pair["by_id"]
        else None
    )
    ranked_providers = (
        linked_other_providers
        + linked_same_providers
        + auto_other_providers
        + auto_same_providers
    )
    confirmed_tokens = []
    if pair and source_member and source_member["session_id"] == source.id:
        confirmed_tokens = [
            f"{row['seq']}:{row['created_ms'] or 0}:{pair['id']}"
            for row in con.execute(
                "SELECT s.seq, d.created_ms FROM deliveries s LEFT JOIN drafts d USING(seq) "
                "JOIN nodes m ON m.id=s.recipient_id "
                "WHERE s.pair=? AND s.sender_id=? AND s.receipt_status='confirmed' AND s.rewound=0 "
                "AND m.session_id IS NOT NULL",
                (pair["id"], source_member["id"]),
            )
        ]
    participants_payload = (
        [
            dict(
                memberId=p["id"],
                provider=p["provider"],
                sessionId=p["session_id"],
                ordinal=p["ordinal"],
                label=p["label"],
                shortLabel=member_short_label(pair, p),
                pending=p["session_id"] is None,
            )
            for p in pair["participants"]
        ]
        if pair
        else []
    )
    details = dict(
        unresolvedReturn=False,
        pairId=pair["id"] if pair else None,
        sourceMemberId=source_member_id,
        members=dict(pair["members"]) if pair else {},
        participants=participants_payload,
        confirmedTokens=confirmed_tokens,
        newChatNotice=new_chat_notice,
    )

    def payload(items, choices):
        # Recent candidates can supply a fallback for a provider without a
        # linked or new route. A return route is the last fallback.
        choices = {provider: choices[provider] for provider in recent_positions if provider in choices}
        for provider, value in return_defaults.items():
            choices.setdefault(provider, value)
        default_provider = (
            preferred_provider
            if preferred_provider in choices
            else next((p for p in ranked_providers if p in choices), next(iter(choices), ""))
        )
        return dict(
            options=items, default=choices.get(default_provider, ""),
            defaultProvider=default_provider, defaults=choices, **details,
        )

    if not offer_recent:
        if on_primary is not None:
            on_primary(payload(options.copy(), defaults))
        return payload(options, defaults)

    owners = {}
    def eligible_recent(provider, sid):
        target = (provider, sid)
        if target == (source.provider, source.id) or any(o.get("sessionId")==sid and o["provider"]==provider for o in options):
            return False
        owner = owners.get(target)
        return owner is None or owner[0] != key

    def make_recent_item(provider, target):
        owner = owners.get((provider, target.id))
        value = (encode_route_recent(owner[0], provider, target.id, kind="join") if owner
                 else encode_route_recent(key, provider, target.id))
        label = f"{target.title}（#{owner[1]} へ合流）" if owner else target.title
        item = dict(
            value=value,
            title=f"{provider} · {label}",
            label=label,
            provider=provider,
            kind="recent",
            sessionId=target.id,
        )
        if owner:
            item["joinGroupNumber"] = owner[1]
            item["memberId"] = owner[2]
        preview = (dict(dependsOnTransfer=True) if owner and pair else preview_for(
            key, provider, src_id=source_member_id, target_pair=pair, new_recipient=True,
        ))
        if preview is not None:
            item["preview"] = preview
        return value, item

    cached_extra_recent = {}
    primary_items = options
    if on_primary is not None or board:
        if primary_recent:
            primary_by_provider = defaultdict(list)
            primary_defaults = dict(defaults)
            for extra_provider, sid in sorted(primary_recent):
                if extra_provider not in recent_positions or not eligible_recent(extra_provider, sid):
                    continue
                target = _load_unarchived_recent_session(extra_provider, sid, known_active=known_active)
                cached_extra_recent[(extra_provider, sid)] = target
                if not target:
                    continue
                value, item = make_recent_item(extra_provider, target)
                primary_by_provider[extra_provider].append(item)
                if "joinGroupNumber" not in item:
                    primary_defaults.setdefault(extra_provider, value)
            primary_items = []
            start = 0
            for provider, position in recent_positions.items():
                primary_items.extend(options[start:position])
                start = position
                primary_items.extend(primary_by_provider[provider])
            primary_items.extend(options[start:])
            if on_primary:
                on_primary(payload(primary_items, primary_defaults))
        elif on_primary:
            on_primary(payload(options.copy(), defaults))

    recent_items = defaultdict(list)
    recent_ids = defaultdict(set)

    def add_recent(provider, target):
        value, item = make_recent_item(provider, target)
        recent_items[provider].append(item)
        recent_ids[provider].add(target.id)
        if "joinGroupNumber" not in item:
            defaults.setdefault(provider, value)

    def accept(provider, target):
        try:
            if eligible_recent(provider, target.id):
                add_recent(provider, target)
                return True
        except (BatonError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
            pass
        return False

    if board:
        # Only an explicitly saved, off-board destination needs a targeted
        # lookup. The board already owns all visible recent sessions.
        items = primary_items
        if workspace_checks:
            for provider in workspace_checks:
                try:
                    if not source.cwd and not source.title:
                        source = session(source.provider, source.id)
                    label, notice = new_project_label(con, provider, pair, source_member_id, source)
                except (BatonError, OSError, ValueError, TypeError, sqlite3.Error):
                    label, notice = None, f"{provider} の新規会話用の作業フォルダを確認できませんでした。"
                option = next(o for o in items if o["provider"] == provider and o["kind"] == "new")
                option.pop("checkingWorkspace")
                if label:
                    option.update(title=f"{provider} · {label}", label=label)
                else:
                    items.remove(option)
                    if defaults.get(provider) == option["value"]:
                        defaults.pop(provider)
                        details["newChatNotice"] = notice
            if on_primary:
                on_primary(payload(items, defaults))
        # A failed preview must not invalidate an otherwise usable form.
        try:
            transcript = DialogueSnapshot(source, source.messages())
        except (BatonError, OSError, ValueError, TypeError, sqlite3.Error):
            return payload(items, defaults)
        recent_previews = {}
        for provider in recent_positions:
            preview = preview_for(key, provider, src_id=source_member_id, target_pair=pair, new_recipient=True)
            if preview is not None:
                recent_previews[provider] = preview
        for option in items:
            if option["kind"] == "linked":
                preview = preview_for(key, option["provider"], src_id=source_member_id,
                                      recip_id=option["memberId"], target_pair=pair)
            elif pair and option.get("joinGroupNumber"):
                preview = dict(dependsOnTransfer=True)
            else:
                preview = recent_previews.get(option["provider"])
            if preview is not None:
                option["preview"] = preview
        return dict(payload(items, defaults), recentPreviews=recent_previews)

    listed = [p for p in recent_positions if not on_primary or REGISTRY[p]["state"] == "visible"]
    expired = collect_recent_options(listed, accept, recent_limit)
    expanded_options = []
    start = 0
    for provider, position in recent_positions.items():
        expanded_options.extend(options[start:position])
        start = position
        for extra_provider, sid in sorted(extra_recent or ()):
            if extra_provider == provider and sid not in recent_ids[provider] and eligible_recent(provider, sid):
                if (provider, sid) in cached_extra_recent:
                    target = cached_extra_recent[(provider, sid)]
                elif provider in expired:
                    continue
                else:
                    target = _load_unarchived_recent_session(provider, sid)
                if target:
                    add_recent(provider, target)
        expanded_options.extend(recent_items[provider])
    expanded_options.extend(options[start:])
    return payload(expanded_options, defaults)
