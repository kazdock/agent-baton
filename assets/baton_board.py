"""Build board snapshots, progress, conversation history and summary caches."""

import contextlib
import dataclasses
import fcntl
import hashlib
import json
import sqlite3
import time
from baton_adapters import ADAPTERS, Abbreviated, adapter, database, received_prompt, session
from baton_common import (
    ANTIGRAVITY_DROPPED_CHARS, SPEAKER_LINE, STALLED_MS, UNKNOWN_TARGET_OFFSET, board_read_time,
    compact_line, digest, strip_send_history,
)
from baton_receipts import (
    RECEIPT_ROWS, inspect_participant, observe, receipt_in, reconcile_receipt, schedule_receipt_watch,
)
from baton_routes import member_short_label, preferred_recipients
from baton_store import SCHEMA_VERSION, group, remembers_receipts
from baton_transfer import resolve_saved_cards
from collections import Counter, OrderedDict
from dialogue import Dialogue
from external import BatonError
from pathlib import Path
from providers import STATE
from typing import Optional


def untransferred_count(messages, sent_rows):
    transferred_boundary = 0
    for sent in sent_rows:
        if "scope" in sent.keys() and sent["scope"] == "ref":
            continue
        boundary = sent["boundary"]
        if (
            boundary > transferred_boundary
            and boundary <= len(messages)
            and digest(messages[:boundary]) == sent["digest"]
        ):
            transferred_boundary = boundary
    return len(messages) - transferred_boundary


def build_overview(con, pair, send_rows, inspections):
    now_ms = time.time_ns() // 1_000_000
    pending_by_recipient = {}
    latest_confirmed_by_recipient = {}
    confirmed_directions = set()
    outbound_by_sender = {}
    delivered_directions = set()
    for row in send_rows:
        # send_rows is ordered by seq DESC
        sender_id = row["sender_id"]
        recipient_id = row["recipient_id"]
        direction = (sender_id, recipient_id)
        is_confirmed = row["receipt_status"] == "confirmed"
        is_pending = row["receipt_status"] == "pending"
        if row["pasted"] or is_confirmed:
            delivered_directions.add(direction)
        if is_confirmed:
            confirmed_directions.add(direction)
            latest_confirmed_by_recipient.setdefault(recipient_id, row)
        elif is_pending and direction not in confirmed_directions:
            # A newer delivery in this direction takes precedence over older drafts,
            # and a later handoff sent back from the recipient supersedes an older unconfirmed draft.
            if (recipient_id, sender_id) not in delivered_directions:
                pending_by_recipient.setdefault(recipient_id, row)
        if row["pasted"] and row["scope"] != "ref":
            outbound_by_sender.setdefault(sender_id, []).append(row)

    ordered_members = [
        p
        for p in pair["participants"]
        if p["session_id"] is not None or p["id"] in pending_by_recipient
    ]

    agent_items = []
    last_event_timestamps = []
    for member in ordered_members:
        mid = member["id"]
        provider = member["provider"]
        sid = member["session_id"]
        short = member_short_label(pair, member)
        pending = pending_by_recipient.get(mid)
        base_item = dict(
            memberId=mid,
            provider=provider,
            sessionId=sid,
            ordinal=member["ordinal"],
            shortLabel=short,
        )
        if not sid:
            pasted = bool(pending and pending["pasted"])
            note = (pending["note"] or "").strip() if pending else ""
            agent_items.append(
                dict(
                    base_item,
                    linked=False,
                    state="draft_pasted" if pasted else "draft_unpasted",
                    activityMs=pending["created_ms"] if pending else None,
                    lastReplyMs=None,
                    snippet=compact_line(note, limit=42)
                    or ("入力欄に下書きを貼り付け済み（送信を確認）" if pasted else "下書きの貼り付け未確認"),
                    untransferredTurns=0,
                )
            )
            continue

        info = inspect_participant(provider, sid, inspections)
        if info is None:
            if pending:
                pasted = bool(pending["pasted"])
                note = (pending["note"] or "").strip()
                agent_items.append(
                    dict(
                        base_item,
                        linked=True,
                        state="draft_pasted" if pasted else "draft_unpasted",
                        activityMs=pending["created_ms"],
                        lastReplyMs=None,
                        snippet=compact_line(note, limit=42)
                        or ("下書き貼り付け済み" if pasted else "貼り付け未確認"),
                        untransferredTurns=0,
                    )
                )
            else:
                agent_items.append(
                    dict(
                        base_item,
                        linked=True,
                        state="unknown",
                        activityMs=None,
                        lastReplyMs=None,
                        snippet="ローカルログを読み込めませんでした",
                        untransferredTurns=0,
                    )
                )
            continue

        messages = info["messages"]
        times = info["times"]
        last_event_ms = info["last_event_ms"]
        last_event_timestamps.append(last_event_ms)
        last_reply_idx = next(
            (i for i in range(len(messages) - 1, -1, -1) if messages[i][0] == "assistant"),
            None,
        )
        last_reply_ms = None
        if last_reply_idx is not None:
            last_reply_ms = times[last_reply_idx]
            if last_reply_ms is None and last_reply_idx == len(messages) - 1:
                last_reply_ms = last_event_ms

        untransferred = untransferred_count(messages, outbound_by_sender.get(mid, []))

        def working_snippet():
            if messages and messages[-1][0] == "user":
                last_user_text = messages[-1][1]
                incoming = latest_confirmed_by_recipient.get(mid)
                if incoming:
                    authored = received_prompt(
                        provider, last_user_text, incoming["body"], incoming["note"]
                    )
                    if authored is not None:
                        return compact_line(authored or incoming["note"], limit=42) or "転送内容を確認・応答中…"
                return compact_line(last_user_text, limit=42) or "応答を生成中…"
            return "応答を生成中…"

        def classify_waiting():
            fresh_ms = last_event_ms or (times[-1] if times else None)
            since_ms = info["active_since_ms"] or (times[-1] if times else None) or last_event_ms
            if fresh_ms is not None and (now_ms - fresh_ms) >= STALLED_MS:
                return "stalled", since_ms or fresh_ms
            return "working", since_ms or fresh_ms

        if pending:
            pasted = bool(pending["pasted"])
            note = (pending["note"] or "").strip()
            agent_items.append(
                dict(
                    base_item,
                    linked=True,
                    state="draft_pasted" if pasted else "draft_unpasted",
                    activityMs=pending["created_ms"],
                    lastReplyMs=last_reply_ms,
                    snippet=compact_line(note, limit=42)
                    or ("入力欄に下書きを貼り付け済み（送信を確認）" if pasted else "下書きの貼り付け未確認"),
                    untransferredTurns=0,
                )
            )
            continue

        if info["in_progress"]:
            state, since_ms = classify_waiting()
            agent_items.append(
                dict(
                    base_item,
                    linked=True,
                    state=state,
                    activityMs=since_ms,
                    lastReplyMs=last_reply_ms,
                    snippet=working_snippet(),
                    untransferredTurns=untransferred,
                )
            )
        elif messages and messages[-1][0] == "assistant":
            state = "replied_unread" if untransferred > 0 else "replied_transferred"
            agent_items.append(
                dict(
                    base_item,
                    linked=True,
                    state=state,
                    activityMs=last_reply_ms or last_event_ms,
                    lastReplyMs=last_reply_ms,
                    snippet=compact_line(messages[-1][1], limit=42) or "返答あり",
                    untransferredTurns=untransferred,
                )
            )
        else:
            agent_items.append(
                dict(
                    base_item,
                    linked=True,
                    state="idle",
                    activityMs=last_event_ms,
                    lastReplyMs=last_reply_ms,
                    snippet=(
                        compact_line(messages[-1][1], limit=42)
                        if messages
                        else "まだ発言はありません"
                    ),
                    untransferredTurns=0,
                )
            )

    def recent_key(item):
        return item["activityMs"] or 0

    working = sorted(
        [a for a in agent_items if a["state"] == "working"],
        key=recent_key,
        reverse=True,
    )
    unpasted = sorted(
        [a for a in agent_items if a["state"] == "draft_unpasted"],
        key=recent_key,
        reverse=True,
    )
    pasted = sorted(
        [a for a in agent_items if a["state"] == "draft_pasted"],
        key=recent_key,
        reverse=True,
    )
    unread = sorted(
        [a for a in agent_items if a["state"] == "replied_unread"],
        key=recent_key,
        reverse=True,
    )
    stalled = sorted(
        [a for a in agent_items if a["state"] == "stalled"],
        key=recent_key,
        reverse=True,
    )
    transferred = sorted(
        [a for a in agent_items if a["state"] == "replied_transferred"],
        key=recent_key,
        reverse=True,
    )

    reply_candidates = [a for a in agent_items if a["lastReplyMs"] is not None]
    latest_reply = (
        max(
            reply_candidates,
            key=lambda a: (a["lastReplyMs"] or 0, a["state"] == "replied_unread"),
        )
        if reply_candidates
        else None
    )

    if working:
        providers_list = [a["provider"] for a in working]
        labels = [a["shortLabel"] for a in working]
        primary = working[0]
        lead = dict(
            kind="working",
            providers=providers_list,
            primaryProvider=primary["provider"],
            memberIds=[a["memberId"] for a in working],
            primaryMemberId=primary["memberId"],
            label=f"{'・'.join(labels)} 作業中",
            section="working",
            activityMs=primary["activityMs"],
        )
    elif unpasted:
        primary = unpasted[0]
        lead = dict(
            kind="draft_unpasted",
            providers=[primary["provider"]],
            primaryProvider=primary["provider"],
            memberIds=[primary["memberId"]],
            primaryMemberId=primary["memberId"],
            label=f"{primary['shortLabel']} 未貼付",
            section="action",
            activityMs=primary["activityMs"],
        )
    elif pasted:
        primary = pasted[0]
        lead = dict(
            kind="draft_pasted",
            providers=[primary["provider"]],
            primaryProvider=primary["provider"],
            memberIds=[primary["memberId"]],
            primaryMemberId=primary["memberId"],
            label=f"{primary['shortLabel']} 送信待ち",
            section="action",
            activityMs=primary["activityMs"],
        )
    elif unread:
        primary = unread[0]
        lead = dict(
            kind="replied",
            providers=[primary["provider"]],
            primaryProvider=primary["provider"],
            memberIds=[primary["memberId"]],
            primaryMemberId=primary["memberId"],
            label=f"{primary['shortLabel']} 返答あり",
            section="action",
            activityMs=primary["activityMs"],
        )
    elif stalled:
        primary = stalled[0]
        lead = dict(
            kind="stalled",
            providers=[primary["provider"]],
            primaryProvider=primary["provider"],
            memberIds=[primary["memberId"]],
            primaryMemberId=primary["memberId"],
            label=f"{primary['shortLabel']} 応答停滞",
            section="waiting",
            activityMs=primary["activityMs"],
        )
    elif transferred:
        primary = transferred[0]
        lead = dict(
            kind="replied",
            providers=[primary["provider"]],
            primaryProvider=primary["provider"],
            memberIds=[primary["memberId"]],
            primaryMemberId=primary["memberId"],
            label=f"{primary['shortLabel']} 返答済",
            section="waiting",
            activityMs=primary["activityMs"],
        )
    else:
        primary = agent_items[0] if agent_items else None
        lead = dict(
            kind="idle",
            providers=[primary["provider"]] if primary else [],
            primaryProvider=primary["provider"] if primary else None,
            memberIds=[primary["memberId"]] if primary else [],
            primaryMemberId=primary["memberId"] if primary else None,
            label=f"{primary['shortLabel']} 待機中" if primary else "転送先を選択",
            section="waiting",
            activityMs=primary["activityMs"] if primary else None,
        )

    lead["latestReplyProvider"] = latest_reply["provider"] if latest_reply else None
    lead["latestReplyMemberId"] = latest_reply["memberId"] if latest_reply else None
    lead["latestReplyMs"] = latest_reply["lastReplyMs"] if latest_reply else None

    last_route = None
    if send_rows:
        last_sender = pair["by_id"][send_rows[0]["sender_id"]]
        last_recipient = pair["by_id"][send_rows[0]["recipient_id"]]
        last_route = f"{member_short_label(pair, last_sender)} → {member_short_label(pair, last_recipient)}"
    timestamps = [
        t
        for t in (
            lead["activityMs"],
            lead["latestReplyMs"],
            *last_event_timestamps,
            *(a["activityMs"] for a in agent_items),
            *(a["lastReplyMs"] for a in agent_items),
            *(r["created_ms"] for r in send_rows[:1]),
        )
        if t is not None
    ]
    return dict(
        lead=lead,
        lastRoute=last_route,
        sortMs=max(timestamps) if timestamps else 0,
        agents=agent_items,
    )


def active_sends(con, pair_id):
    return con.execute(
        "SELECT s.*, d.created_ms "
        "FROM timeline s LEFT JOIN drafts d USING(seq) WHERE s.pair=? AND s.rewound=0 ORDER BY s.seq DESC",
        (pair_id,),
    ).fetchall()


def summaries(con, pair, *, reconcile=True, inspections=None, observed=None):
    if not pair:
        return []
    if inspections is None:
        inspections = {}
    if reconcile:
        _, _, observed = observe(con, pair, inspections=inspections)
    pair = group(con, pair["id"], history=True)
    if not pair:
        return []
    send_rows = active_sends(con, pair["id"])
    transfers = []
    can_rewind = set()
    for row in send_rows:
        sender_id = row["sender_id"]
        recipient_id = row["recipient_id"]
        sender_member = pair["by_id"][sender_id]
        recipient_member = pair["by_id"][recipient_id]
        direction = (sender_id, recipient_id)
        rewind = bool(row["pasted"]) and direction not in can_rewind
        if rewind:
            can_rewind.add(direction)
        transfers.append(
            dict(
                token=f"{row['seq']}:{row['created_ms'] or 0}:{pair['id']}",
                sender=sender_member["provider"],
                recipient=recipient_member["provider"],
                senderId=sender_id,
                recipientId=recipient_id,
                senderLabel=member_short_label(pair, sender_member),
                recipientLabel=member_short_label(pair, recipient_member),
                note=row["note"] or "会話の差分",
                scope=row["scope"],
                pasted=bool(row["pasted"]),
                confirmed=row["receipt_status"] == "confirmed",
                receiptStatus=row["receipt_status"],
                rewind=rewind,
            )
        )
    status = "次はあなた · 転送先を選択"
    recipient = None
    active_transfers = [t for t in transfers if t["receiptStatus"] != "dismissed"]
    if active_transfers:
        last = active_transfers[0]
        recipient = last["recipient"]
        recipient_label = last["recipientLabel"]
        if observed == "返答あり":
            status = f"次はあなた · {recipient_label} から返答あり"
        elif observed == "相手側に新しい返答":
            status = f"次はあなた · {recipient_label} に新しい返答"
        elif observed == "相手側に新しい投稿":
            status = f"{recipient_label} · 新しい投稿への返答待ち"
        elif last["confirmed"]:
            status = (
                f"{recipient_label} · 返答待ち"
                if observed == "返答待ち"
                else f"{recipient_label} · 送信済み"
            )
        elif last["pasted"]:
            status = f"次はあなた · {recipient_label} で送信を確認"
        else:
            status = f"次はあなた · {recipient_label} に貼り付け"
    overview = build_overview(con, pair, send_rows, inspections)
    participants_payload = [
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
    return [
        dict(
            id=pair["id"],
            title=pair["title"],
            provider=recipient,
            status=status,
            sessions=pair["members"],
            participants=participants_payload,
            transfers=transfers,
            overview=overview,
        )
    ]


HISTORY_CACHE_VERSION = "v2"


def history_cache_key(kind, *parts):
    payload = json.dumps([HISTORY_CACHE_VERSION, kind, *parts], ensure_ascii=False)
    short = hashlib.sha256(payload.encode()).hexdigest()[:16]
    if kind == "act" and parts:
        return f"{HISTORY_CACHE_VERSION}:act:{parts[0]}:{short}"
    return f"{HISTORY_CACHE_VERSION}:{kind}:{short}"


def history_tail_cache_key(member_id, start, seg_digest):
    payload = json.dumps(
        [HISTORY_CACHE_VERSION, "tail", member_id, start, seg_digest],
        ensure_ascii=False,
    )
    short = hashlib.sha256(payload.encode()).hexdigest()[:16]
    return f"{HISTORY_CACHE_VERSION}:tail:{member_id}:{start}:{short}"


def read_history_messages(provider, sid):
    return adapter(provider).reader(sid).messages()


def legacy_packet_matches(row, note, dialogue):
    if dialogue is None:
        return False
    history = "\n".join(f"{speaker}: {text}" for speaker, text in dialogue.turns())
    return row["body"] == "\n\n".join(part for part in (note, history) if part)


def trim_chunk(text, limit=650):
    text = text.strip()
    if len(text) <= limit:
        return text
    head = int(limit * 0.65)
    tail = limit - head - 10
    return text[:head].rstrip() + "\n…(中略)…\n" + text[-tail:].lstrip()


def split_history_turns(history_text):
    turns = []
    for chunk in SPEAKER_LINE.split(history_text.strip()):
        chunk = chunk.strip()
        if not chunk:
            continue
        speaker, _, content = chunk.partition(": ")
        turns.append((speaker, content.strip() if content else chunk))
    return turns


def excerpt_turns(turns, *, max_chars=2400):
    if not turns:
        return ""
    selected = turns
    if len(turns) > 7:
        selected = [*turns[:2], ("…", f"({len(turns) - 7}件の発言を省略)"), *turns[-5:]]
    per_turn = max(220, min(650, max_chars // max(1, len(selected))))
    lines = [
        f"{speaker}: {trim_chunk(text, per_turn)}" if speaker != "…" else text
        for speaker, text in selected
    ]
    joined = "\n".join(lines)
    return trim_chunk(joined, max_chars)


def make_activity_event(
    member_id,
    provider,
    member_label,
    segment,
    cached,
    *,
    phase="before_send",
    key_kind="act",
    tail_start=None,
    stale_summary=None,
):
    turns = [("Me" if role == "user" else member_label, text) for role, text in segment]
    seg_digest = digest(segment)
    if key_kind == "tail" and tail_start is not None:
        act_key = history_tail_cache_key(member_id, tail_start, seg_digest)
    else:
        act_key = history_cache_key(key_kind, member_id, seg_digest)
    summary = cached.get(act_key)
    return dict(
        _messages=segment,
        id=act_key,
        kind="activity",
        provider=provider,
        memberId=member_id,
        memberLabel=member_label,
        phase=phase,
        turns=len(turns),
        waitingReply=phase == "pending" and segment[-1][0] == "user",
        excerpt=excerpt_turns(turns),
        fallback=fallback_from_turns(turns),
        summary=summary,
        staleSummary=None if summary else stale_summary,
    )


def fallback_from_turns(turns):
    for speaker, text in turns:
        if speaker == "Me":
            line = compact_line(text)
            if line:
                return line
    for _, text in reversed(turns):
        line = compact_line(text)
        if line:
            return line
    return f"{len(turns)}件のやり取り"


def fallback_transfer(note):
    return compact_line(note) or "会話の差分を転送"


def transfer_cache_key(row, history_text):
    content = [row["sender_id"], row["recipient_id"], row["note"] or "", history_text]
    digest_value = hashlib.sha256(json.dumps(content, ensure_ascii=False).encode()).hexdigest()
    return history_cache_key("send", str(row["seq"]), digest_value)


def reconcile_board_receipts(con, inspections, lock, pair_id=None, misses=None):
    # New-session discovery is handled asynchronously for the board. Opening
    # a group's history can also reconcile its unbound slots immediately.
    clause = " AND s.seq IN (SELECT seq FROM incidents WHERE center=?)" if pair_id else " AND p.session_id IS NOT NULL"
    seqs = con.execute("SELECT seq FROM (" + RECEIPT_ROWS + clause + ") ORDER BY seq",
                       (pair_id,) if pair_id else ()).fetchall()
    promoted = set()
    for (seq,) in seqs:
        try:
            # A previous receipt can bind this slot or change its title eligibility.
            row = con.execute(RECEIPT_ROWS + " AND s.seq=?", (seq,)).fetchone()
            if row and reconcile_receipt(con, row, inspections, lock=lock, misses=misses):
                promoted.add(seq)
        except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
            continue
    return promoted


@dataclasses.dataclass(frozen=True)
class BoardProgress:
    # The legacy counter measures messages since sending, not independent turns.
    remaining: Optional[int] = None
    state: Optional[str] = None
    turns: int = 0

    def apply(self, member):
        if self.remaining is not None:
            member["untransferredTurns"] = self.remaining
        member["progress"] = dict(state=self.state, turns=self.turns) if self.state else dict(state="unknown")


def board_progress(con, provider, info, sent, received):
    """Compare transcript positions. Transfer numbers order drafts, not deliveries."""
    messages = info["messages"]
    # A newer confirmed transfer must verify before we can rely on an older
    # position. Once it does, obsolete records need not verify forever.
    latest = max(row["seq"] for row in (*sent, *received))
    outgoing = incoming = 0
    verified = False
    for row in sent:  # largest boundary first
        end = row["boundary"]
        if end <= outgoing and row["seq"] != latest:
            continue
        if 0 < end <= len(messages) and digest(messages[:end]) == row["digest"]:
            outgoing = max(outgoing, end)
            verified |= row["seq"] == latest

    for row in received:  # largest recorded receipt offset first
        offset = row["target_offset"]
        if offset < max(outgoing, incoming) and row["seq"] != latest:
            continue
        if not 0 <= offset < len(messages):
            continue
        # Auto-confirmation pins the post. Do not move the anchor to a later
        # copy or guess a post when manual confirmation left only an offset.
        role, text = messages[offset]
        timestamp = info["times"][offset]
        if role != "user" or (timestamp is not None and timestamp < row["created_ms"] - 5000):
            continue
        packet = con.execute("SELECT body,note FROM sends WHERE seq=?", (row["seq"],)).fetchone()
        if packet and received_prompt(provider, text, packet["body"], packet["note"]) is not None:
            incoming = max(incoming, offset + 1)
            verified |= row["seq"] == latest

    remaining = len(messages) - outgoing if sent else None
    if not verified:
        return BoardProgress(remaining)

    tail = messages[max(incoming, outgoing):]
    turns = sum(role == "user" for role, _ in tail)
    if incoming > outgoing:
        # Replies to a received prompt belong to the handoff itself.
        zero = "synced"
    else:
        zero = "handed_off"
        if tail and tail[0][0] != "user":
            turns += 1  # A reply arriving after a mid-turn send is unshared.
    return BoardProgress(remaining, "solo" if turns else zero, turns)


class BoardDigests:
    """Cache only derived counts, keyed by transcript revision and confirmed transfers."""
    MAX_ENTRIES = 4096
    VERSION = 5

    def __init__(self, cache_path=None):
        self.entries = OrderedDict()
        self.receipt_misses = {}
        self.cache_path = cache_path
        self.loaded = False
        self.dirty = {}
        self.last_used = {}

    @contextlib.contextmanager
    def database(self):
        # All cache connections are short-lived and share this lock, including recovery.
        with self.cache_path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                with contextlib.closing(sqlite3.connect(self.cache_path, timeout=0.05)) as db, db:
                    db.execute("PRAGMA journal_mode=WAL")
                    db.execute("PRAGMA synchronous=NORMAL")
                    if db.execute("PRAGMA user_version").fetchone()[0] != self.VERSION:
                        db.execute("BEGIN IMMEDIATE")
                        db.execute("DROP TABLE IF EXISTS digests")
                        db.execute("CREATE TABLE digests(provider, sid, revision,"
                                   " remaining INTEGER, state TEXT, turns INTEGER, used INTEGER, PRIMARY KEY(provider, sid))")
                        db.execute(f"PRAGMA user_version={self.VERSION}")
                    yield db
            except sqlite3.DatabaseError as error:
                if (getattr(error, "sqlite_errorcode", None) in (11, 26)
                        or str(error) in ("file is not a database", "database disk image is malformed")):
                    for suffix in ("-wal", "-shm", ""):
                        Path(str(self.cache_path) + suffix).unlink(missing_ok=True)
                raise

    def load(self):
        self.loaded = True
        if not self.cache_path:
            return
        try:
            if not self.cache_path.exists():
                return
            with self.database() as db:
                for provider, sid, revision, remaining, state, turns in db.execute(
                    "SELECT provider,sid,revision,remaining,state,turns FROM digests "
                    "ORDER BY used DESC LIMIT ?", (self.MAX_ENTRIES,)
                ):
                    self.entries[provider, sid] = revision, BoardProgress(remaining, state, turns)
                self.entries = OrderedDict(reversed(list(self.entries.items())))
        except (sqlite3.Error, OSError):
            pass

    def flush(self):
        if not self.dirty:
            return
        try:
            with self.database() as db:
                db.executemany("UPDATE digests SET used=? WHERE provider=? AND sid=?",
                               ((used, *key) for key, used in self.last_used.items() if key not in self.dirty))
                for key, (sig, result) in self.dirty.items():
                    db.execute("INSERT OR REPLACE INTO digests VALUES (?,?,?,?,?,?,?)",
                               (*key, sig, result.remaining, result.state, result.turns, self.last_used[key]))
                db.execute("DELETE FROM digests WHERE rowid IN (SELECT rowid FROM digests "
                           "ORDER BY used DESC,rowid DESC LIMIT -1 OFFSET ?)", (self.MAX_ENTRIES,))
        except (sqlite3.Error, OSError, OverflowError):
            pass
        finally:
            self.dirty.clear()
            self.last_used.clear()

    def progress(self, con, provider, sid, hint, inspections, sent, received):
        key = provider, sid
        if key in inspections:
            info = inspections[key]
            return board_progress(con, provider, info, sent, received) if info else None
        reader = adapter(provider).reader(sid, hint)
        revision = reader.revision()
        if revision is None:
            return None
        signature = digest([revision, [tuple(row) for row in sent], [tuple(row) for row in received]])
        if not self.loaded:
            self.load()
        old = self.entries.get(key)
        if old and old[0] == signature:
            result = old[1]
        else:
            info = reader.inspect()
            if info["completeness"] != "full" or reader.revision() != revision:
                return None
            result = board_progress(con, provider, info, sent, received)
            self.entries[key] = signature, result
            if self.cache_path:
                self.dirty[key] = signature, result
        self.entries.move_to_end(key)
        if self.cache_path:
            self.last_used[key] = time.time_ns()
        if len(self.entries) > self.MAX_ENTRIES:
            evicted, _ = self.entries.popitem(last=False)
            self.dirty.pop(evicted, None)
            self.last_used.pop(evicted, None)
        return result


def _resolve_offlist_members(offlist_by_provider):
    resolved = {}
    for provider, sids in offlist_by_provider.items():
        if sids and provider in ADAPTERS:
            resolved.update(adapter(provider).resolve_offlist(sids))
    return resolved


def board_groups(con, *, promoted=(), lightweight=False):
    # Project direct neighborhoods for the existing board IPC. Each center owns its own list.
    prefs = preferred_recipients(con)
    nodes = {r["id"]:dict(r) for r in con.execute("SELECT * FROM nodes")}
    result = {}
    for r in con.execute("""SELECT e.seq,e.sender_id,e.recipient_id,e.receipt_status,e.pasted,
            CASE WHEN e.receipt_status='pending' THEN e.note END AS note,d.created_ms
            FROM edges e JOIN drafts d USING(seq) ORDER BY e.seq DESC,e.ordinal"""):
        a,b = nodes[r["sender_id"]],nodes[r["recipient_id"]]
        confirmed = r["receipt_status"]=="confirmed"
        for center,other in ((a,b),(b,a)):
            if not center["session_id"]:
                continue
            key = center["id"]
            g = result.setdefault(key,dict(id=key,number=0,title=center["title"],members=[],pendingSlots=[],
                edges=[],lastConfirmed=None,unconfirmed=[],newlyConfirmed=[],latest=None,count=0,
                hasUnconfirmed=False,neighbors={key:center},links={},events={}))
            g["neighbors"][other["id"]]=other
            link = g["links"].setdefault(other["id"],dict(fromMemberId=a["id"],toMemberId=b["id"],
                fromProvider=a["provider"],toProvider=b["provider"],fromId=a["session_id"],toId=b["session_id"],
                confirmed=False,latestConfirmed=confirmed,lastNumber=r["seq"],both=False))
            link["firstFrom"]=a["id"]
            link["both"] |= link["fromMemberId"]!=a["id"]
            link["confirmed"] |= confirmed
            if r["seq"] in g["events"]:
                g["events"][r["seq"]]["senderIds"].append(a["id"])
                g["events"][r["seq"]]["senderLabel"]+=" + "+a["provider"]
                continue
            event = dict(sender=a["provider"],recipient=b["provider"],senderId=a["id"],senderIds=[a["id"]],recipientId=b["id"],
                senderLabel=a["provider"],recipientLabel=b["provider"],number=r["seq"],note=r["note"] or "",
                token=f"{r['seq']}:{r['created_ms']}:{a['id']}",createdMs=r["created_ms"],pasted=bool(r["pasted"]),
                confirmed=confirmed,justConfirmed=r["seq"] in promoted,summary=fallback_transfer(r["note"] or ""))
            g["events"][r["seq"]]=event
            g["count"]+=1
            g["latest"]=g["latest"] or event
            if confirmed:
                g["lastConfirmed"]=g["lastConfirmed"] or event
                if r["seq"] in promoted:
                    g["newlyConfirmed"].append(event)
            else:
                g["hasUnconfirmed"]=True
                g["unconfirmed"].append(event)
    sent = {r[0] for r in con.execute("SELECT DISTINCT sender_id FROM edges WHERE receipt_status='confirmed' AND scope!='ref'")}
    for g in result.values():
        g.pop("events")
        g["edges"]=list(g.pop("links").values())
        counts=Counter()
        neighbors = g.pop("neighbors").values()
        totals = Counter(m["provider"] for m in neighbors)
        for m in sorted(neighbors,key=lambda m:(m["created_ms"],m["id"])):
            pr=m["provider"]
            counts[pr]+=1
            short = m["label"] or (f"{pr} #{counts[pr]}" if totals[pr] > 1 else pr)
            member=dict(memberId=m["id"],provider=pr,ordinal=counts[pr],shortLabel=short,label=m["label"])
            if m["session_id"]:
                g["members"].append(dict(member,id=m["session_id"],title=m["title"] or None,
                    preferredRecipientId=prefs.get(m["id"]),hasConfirmedOutbound=m["id"] in sent))
            else:
                g["pendingSlots"].append(member)
    return list(result.values())


def board_draft_targets(con):
    # Publish identity only. Do not distribute note text or an editable revision
    # to every column, and don't advertise an already received draft.
    targets = []
    for provider, sid, content in con.execute("""
            SELECT f.provider,f.session_id,f.content FROM form_drafts f
              LEFT JOIN sends s ON s.seq=f.pending_seq
             WHERE f.pending_seq IS NULL OR s.receipt_status='pending'"""):
        draft = resolve_saved_cards(con, json.loads(content))
        target = draft.get("provider")
        targets.append(dict(provider=provider, id=sid, target=target,
                            route=draft.get("routes", {}).get(target)))
    return targets


def enrich_board(con, groups, visible_sessions, inspections, cache, paths, offlist_resolver):
    offlist_by_provider = {}
    progress = {}
    for item in groups:
        for member in item["members"]:
            provider, sid, mid = member["provider"], member["id"], member["memberId"]
            if visible_sessions is not None and (provider, sid) not in visible_sessions:
                offlist_by_provider.setdefault(provider, set()).add(sid)
                continue
            if mid in progress:
                continue
            progress[mid] = None
            sent = con.execute(
                "SELECT seq,boundary,digest FROM edges WHERE sender_id=? "
                "AND receipt_status='confirmed' AND scope!='ref' ORDER BY boundary DESC,seq DESC", (mid,)
            ).fetchall()
            received = con.execute(
                "SELECT seq,target_offset,created_ms FROM sends JOIN drafts USING(seq) "
                "WHERE recipient_id=? AND receipt_status='confirmed' AND rewound=0 "
                "AND EXISTS (SELECT 1 FROM send_sources x WHERE x.seq=sends.seq AND x.scope!='ref') "
                "ORDER BY target_offset DESC,seq DESC", (mid,)
            ).fetchall()
            if not sent and not received:
                continue
            progress[mid] = BoardProgress()
            try:
                if cache is None:
                    info = inspect_participant(provider, sid, inspections)
                    if info:
                        progress[mid] = board_progress(con, provider, info, sent, received)
                else:
                    progress[mid] = cache.progress(con, provider, sid, paths.get((provider, sid)),
                                                   inspections, sent, received) or BoardProgress()
            except (OSError, ValueError, BatonError, sqlite3.Error, TypeError, AttributeError, IndexError, KeyError, OverflowError):
                continue
    for item in groups:
        for member in item["members"]:
            result = progress.get(member["memberId"])
            if result:
                result.apply(member)
    if visible_sessions is not None and offlist_by_provider:
        resolver = offlist_resolver or _resolve_offlist_members
        try:
            offlist_info = resolver(offlist_by_provider) or {}
        except (OSError, ValueError, BatonError, TypeError, AttributeError, KeyError, sqlite3.Error):
            offlist_info = {}
        for item in groups:
            for member in item["members"]:
                key = (member["provider"], member["id"])
                info = offlist_info.get(key)
                if not info:
                    continue
                if info.get("availability"):
                    member["availability"] = info["availability"]
                if info.get("title"):
                    member["title"] = info["title"]
                if info.get("updatedAtMs") is not None:
                    member["updatedAtMs"] = info["updatedAtMs"]


def board_snapshot(pair_id=None, *, visible_sessions=None, cache=None, paths=None, desktop_jobs=None, refresh_since=0, offlist_resolver=None, lightweight=False):
    path = STATE / "baton.sqlite"
    if not path.exists() and pair_id is None:
        return dict(groups=[], draftTargets=[], readAt=board_read_time())

    def snapshot(con):
        inspections = {}
        promoted = ()
        if not lightweight:
            with (STATE / "send.lock").open("a") as lock:
                promoted = reconcile_board_receipts(con, inspections, lock, pair_id,
                                                    cache.receipt_misses if cache else None)
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    schedule_receipt_watch(con)
        # Stamp the read, not completion: slow adapter work must never roll
        # membership back after a more recent receipt or deletion.
        read_at = board_read_time()
        con.execute("BEGIN")
        if pair_id is not None:
            return history(con, pair_id, reconcile=False, desktop_jobs=desktop_jobs, refresh_since=refresh_since)
        groups = board_groups(con, promoted=promoted, lightweight=lightweight)
        targets = board_draft_targets(con)
        con.commit()
        if not lightweight:
            enrich_board(con, groups, visible_sessions, inspections, cache, paths, offlist_resolver)
        return dict(groups=groups, draftTargets=targets, readAt=read_at)

    mode = "ro" if lightweight else "rw"
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True,
                                           timeout=0.05 if lightweight else 5)) as con:
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        version = con.execute("PRAGMA user_version").fetchone()[0]
        if version == SCHEMA_VERSION and con.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' "
            "AND name IN ('history_summaries','send_dialogues','nodes','send_sources')"
        ).fetchone()[0] == 4 and remembers_receipts(con):
            return snapshot(con)
    if lightweight:
        # Let the normal refresh perform any migration, without holding all
        # the streaming columns behind a write lock.
        raise BatonError("転送履歴を準備しています。")
    with contextlib.closing(database()) as con:
        return snapshot(con)


def history(con, pair_id, *, reconcile=True, desktop_jobs=None, refresh_since=0):
    pair = group(con, pair_id)
    if not pair:
        raise BatonError("指定した会話が見つかりません。")
    summary_rows = summaries(con, pair, reconcile=reconcile)
    if not summary_rows:
        raise BatonError("指定した会話が見つかりません。")
    summary = summary_rows[0]
    pair = group(con, pair_id, history=True)

    cached = {}
    cached_tail_by_prefix = {}
    stale_keys = set()
    for cache_key, text, updated_ms in con.execute(
        "SELECT cache_key, summary, updated_ms FROM history_summaries WHERE pair=? ORDER BY updated_ms DESC",
        (pair_id,),
    ):
        if updated_ms < refresh_since:
            stale_keys.add(cache_key)
        cached[cache_key] = text
        parts = cache_key.split(":")
        if (
            len(parts) == 5
            and parts[0] == HISTORY_CACHE_VERSION
            and parts[1] == "tail"
        ):
            cached_tail_by_prefix.setdefault(":".join(parts[:4]), text)
    rows = con.execute(
        "SELECT s.*, COALESCE(d.target_offset, 0) AS target_offset, d.created_ms, g.nodes "
        "FROM timeline s LEFT JOIN drafts d USING(seq) LEFT JOIN send_dialogues g ON g.seq=s.seq "
        "WHERE s.pair=? AND s.rewound=0 ORDER BY s.seq ASC",
        (pair_id,),
    ).fetchall()

    logs = {}
    log_errors = set()
    member_titles = {}
    for member in pair["bound"]:
        mid = member["id"]
        provider, sid = member["provider"], member["session_id"]
        try:
            sess = session(provider, sid)
            member_titles[mid] = sess.title
            logs[mid] = sess.messages()
        except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
            try:
                logs[mid] = read_history_messages(provider, sid)
            except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
                log_errors.add(mid)

    lanes = []
    for row in rows:
        for mid in (row["sender_id"], row["recipient_id"]):
            if mid not in lanes:
                lanes.append(mid)
    for member in pair["bound"]:
        if member["id"] not in lanes:
            lanes.append(member["id"])

    ordered_lanes = [p["id"] for p in pair["participants"] if p["id"] in lanes]
    for mid in lanes:
        if mid not in ordered_lanes:
            ordered_lanes.append(mid)

    def label_for(mid):
        return member_short_label(pair, pair["by_id"][mid])

    cursors = {mid: 0 for mid in lanes}
    activity_logs = {mid: list(messages) for mid, messages in logs.items()}
    received_until = {}
    engaged = set()
    last_raw = {}
    unmatched_boundaries = set()
    events = []

    for row in rows:
        sender_id = row["sender_id"]
        recipient_id = row["recipient_id"]
        sender_member = pair["by_id"][sender_id]
        recipient_member = pair["by_id"][recipient_id]
        sender_provider = sender_member["provider"]
        recipient_provider = recipient_member["provider"]
        recipient_label = label_for(recipient_id)
        note = row["note"] or ""
        body = row["body"] or ""
        history_text = strip_send_history(note, body)
        snapshot = Dialogue.from_json(row["nodes"]) if row["nodes"] is not None else None
        history_turns = snapshot.turns() if snapshot else split_history_turns(history_text)

        recipient_msgs = logs.get(recipient_id)
        receipt = None
        known_offset = row["target_offset"] != UNKNOWN_TARGET_OFFSET
        if recipient_msgs is not None and known_offset:
            if row["receipt_status"] != "dismissed":
                search_start = max(
                    cursors[recipient_id],
                    received_until.get(recipient_id, 0),
                    row["target_offset"],
                )
                receipt = receipt_in(recipient_provider, recipient_msgs, body, note, search_start)
            if recipient_id in engaged:
                stop = (
                    receipt[0]
                    if receipt is not None
                    else min(row["target_offset"], len(recipient_msgs))
                    if row["receipt_status"] != "confirmed"
                    else None
                )
                start = cursors.get(recipient_id, 0)
                if stop is not None and start < stop:
                    events.append(
                        make_activity_event(
                            recipient_id,
                            recipient_provider,
                            recipient_label,
                            activity_logs[recipient_id][start:stop],
                            cached,
                        )
                    )
                    cursors[recipient_id] = stop

        senders = con.execute(
            "SELECT sender_id, boundary, digest FROM send_sources WHERE seq=? ORDER BY ordinal",
            (row["seq"],),
        ).fetchall()
        for mid, boundary, checksum in senders:
            member = pair["by_id"][mid]
            messages = logs.get(mid)
            if (messages is not None and boundary <= len(messages)
                    and digest(messages[:boundary]) == checksum):
                unmatched_boundaries.discard(mid)
                segment = activity_logs[mid][cursors[mid]:boundary]
                cursors[mid] = max(cursors[mid], boundary)
            else:
                if messages is not None:
                    unmatched_boundaries.add(mid)
                # A combined packet can also contain inherited turns from other sessions.
                origin = (member["provider"], member["session_id"])
                if snapshot:
                    segment = [(snapshot.origins[k][2], snapshot.nodes[k][2])
                               for k in snapshot.ordered_nodes()
                               if snapshot.nodes[k][2] and snapshot.origins.get(k, ())[:2] == origin]
                elif len(senders) == 1:
                    segment = [("user" if who == "Me" else "assistant", text) for who, text in history_turns]
                else:
                    segment = []
                if segment:
                    fingerprint = digest(segment)
                    if last_raw.get(mid) == fingerprint:
                        segment = []
                    last_raw[mid] = fingerprint
            if segment:
                events.append(make_activity_event(mid, member["provider"], label_for(mid), segment, cached))
            engaged.add(mid)

        t_key = transfer_cache_key(row, history_text)
        if history_text:
            diff_preview = excerpt_turns(history_turns, max_chars=900)
            t_excerpt = (
                f"依頼文:\n{note}\n\n直前の会話差分:\n{diff_preview}"
                if note
                else f"直前の会話差分:\n{diff_preview}"
            )
        else:
            t_excerpt = f"依頼文:\n{note}" if note else ""

        receipt_detail = None
        if row["receipt_status"] == "pending" and recipient_msgs:
            body_ws = " ".join(body.split())
            stripped_body_ws = (
                " ".join(ANTIGRAVITY_DROPPED_CHARS.sub("", body).split())
                if ANTIGRAVITY_DROPPED_CHARS.search(body)
                else None
            )
            for role, text in recipient_msgs:
                if role == "user" and isinstance(text, Abbreviated):
                    prefix = text.removesuffix("\n［ログ末尾省略］")
                    prefix_ws = " ".join(prefix.split()) if prefix else ""
                    stripped_prefix_ws = (
                        " ".join(ANTIGRAVITY_DROPPED_CHARS.sub("", prefix).split())
                        if prefix and stripped_body_ws is not None
                        else ""
                    )
                    if (prefix_ws and body_ws.startswith(prefix_ws)) or (
                        stripped_prefix_ws and stripped_body_ws.startswith(stripped_prefix_ws)
                    ):
                        receipt_detail = "受信ログの末尾が省略されているため、全文の受領を確認できません"
                        break

        events.append(
            dict(
                id=t_key,
                kind="transfer",
                seq=row["seq"],
                token=f"{row['seq']}:{row['created_ms'] or 0}:{pair['id']}",
                sender=sender_provider,
                recipient=recipient_provider,
                senderId=sender_id,
                recipientId=recipient_id,
                senderLabel=" + ".join(member_short_label(pair,pair["by_id"][m[0]]) for m in senders),
                senderIds=[m[0] for m in senders],
                recipientLabel=recipient_label,
                note=note,
                scope=row["scope"],
                pasted=bool(row["pasted"]),
                confirmed=row["receipt_status"] == "confirmed",
                receiptStatus=row["receipt_status"],
                receiptDetail=receipt_detail,
                excerpt=t_excerpt,
                fallback=fallback_transfer(note),
                summary=cached.get(t_key),
            )
        )

        if receipt is not None:
            index, authored = receipt
            received_until[recipient_id] = index + 1
            if authored.strip() and authored.strip() != note.strip():
                # Keep user edits for the next activity without changing checkpoint hashes.
                activity_logs[recipient_id][index] = ("user", authored)
                cursors[recipient_id] = index
            else:
                cursors[recipient_id] = index + 1
            engaged.add(recipient_id)
        elif recipient_msgs is not None and known_offset and row["receipt_status"] != "confirmed":
            cursors[recipient_id] = max(cursors.get(recipient_id, 0), row["target_offset"])

    last_recipient_id = rows[-1]["recipient_id"] if rows else None
    tail_order = [mid for mid in lanes if mid != last_recipient_id]
    if last_recipient_id in lanes:
        tail_order.append(last_recipient_id)

    for mid in tail_order:
        msgs = logs.get(mid)
        if not msgs:
            continue
        start = cursors.get(mid, 0)
        tail = activity_logs[mid][start:]
        if not tail:
            continue
        member = pair["by_id"][mid]
        tail_prefix = f"{HISTORY_CACHE_VERSION}:tail:{mid}:{start}"
        events.append(
            make_activity_event(
                mid,
                member["provider"],
                label_for(mid),
                tail,
                cached,
                phase="pending",
                key_kind="tail",
                tail_start=start,
                stale_summary=cached_tail_by_prefix.get(tail_prefix),
            )
        )

    notices = []
    for mid in ordered_lanes:
        member = pair["by_id"][mid]
        short = label_for(mid)
        if member["session_id"] is None and member["active"]:
            notices.append(
                f"{short} の会話が未連携のため、貼り付け以降の追加対話を取得できていません"
            )
        elif mid in log_errors:
            notices.append(
                f"{short} のローカルログを読み込めないため、最新の追加対話を取得できていません"
            )
        elif mid in unmatched_boundaries:
            notices.append(
                f"{short} の転送位置を照合できないため、未転送の欄に転送前の発言が含まれることがあります"
            )

    lane_providers = []
    for mid in ordered_lanes:
        p = pair["by_id"][mid]["provider"]
        if p not in lane_providers:
            lane_providers.append(p)
    participant_lanes = [
        dict(
            memberId=mid,
            provider=pair["by_id"][mid]["provider"],
            sessionId=pair["by_id"][mid]["session_id"],
            ordinal=pair["by_id"][mid]["ordinal"],
            label=pair["by_id"][mid]["label"],
            shortLabel=label_for(mid),
            title=member_titles.get(mid),
            pending=pair["by_id"][mid]["session_id"] is None and pair["by_id"][mid]["active"],
        )
        for mid in ordered_lanes
    ]

    for event in events:
        messages = event.pop("_messages", [])
        if desktop_jobs is not None:
            import history_ai
            history_ai.project(event, messages, cached, desktop_jobs, compact_line, stale_keys)

    if desktop_jobs is not None:
        events = [event for event in events if event["kind"] == "transfer" or event["exchanges"]]

    return dict(
        id=summary["id"],
        title=summary["title"],
        provider=summary["provider"],
        status=summary["status"],
        sessions=summary["sessions"],
        participants=lane_providers,
        participantLanes=participant_lanes,
        transfers=summary["transfers"],
        events=events,
        notices=notices,
    )


def save_summaries(con, pair_id, items):
    pair = group(con, pair_id)
    if not pair:
        return {}
    valid_member_ids = set(pair["by_id"].keys())
    now_ms = time.time_ns() // 1_000_000
    with con:
        for key, text in items.items():
            if isinstance(key, str) and isinstance(text, str):
                cleaned = " ".join(text.split()).strip()
                if cleaned:
                    parts = key.split(":")
                    if (
                        len(parts) == 5
                        and parts[0] == HISTORY_CACHE_VERSION
                        and parts[1] == "tail"
                        and parts[2] in valid_member_ids
                    ):
                        con.execute(
                            "DELETE FROM history_summaries WHERE pair=? AND cache_key LIKE ? AND cache_key!=?",
                            (pair_id, f"{HISTORY_CACHE_VERSION}:tail:{parts[2]}:%", key),
                        )
                    con.execute(
                        "INSERT INTO history_summaries(pair,cache_key,summary,updated_ms) VALUES(?,?,?,?) "
                        "ON CONFLICT(pair,cache_key) DO UPDATE SET summary=excluded.summary, updated_ms=excluded.updated_ms",
                        (pair_id, key, cleaned, now_ms),
                    )
    return {}


def clear_summaries(con, pair_id):
    with con:
        con.execute("DELETE FROM history_summaries WHERE pair=?", (pair_id,))
    return {}


def board_focus(provider, pid, session_only, capture=None):
    target = adapter(provider)
    params = dict(pid=pid)
    if target.spec.get("desktopCapture"):
        params.update(board=True, sessionOnly=session_only)
        if capture is not None:
            params["capture"] = capture
    focus = target.call("foreground_session", **params)
    return dict(focus, provider=provider, id=target.validate(focus["id"]))
