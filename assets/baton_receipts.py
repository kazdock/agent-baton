"""Discover and confirm deliveries, and watch the durable receipt queue."""

import dataclasses
import external
import fcntl
import hashlib
import os
import select
import sqlite3
import subprocess
import sys
import time
from baton_adapters import ADAPTERS, ConversationReader, adapter, received_prompt
from baton_common import (
    HANDOFF_OPEN, HISTORY_CLOSE, identified_prompt, normalize_newlines, strip_send_history,
)
from baton_store import bind_slot, find_participant, group, slot_has_sender
from external import BatonError
from pathlib import Path
from providers import SETTINGS_REVISION, STATE, settings_revision
from typing import Optional


ENTRY_POINT = Path(__file__).with_name("baton.py")


def receipt_in(provider, messages, body, note, start):
    for index in range(start, len(messages)):
        role, text = messages[index]
        if role == "user":
            prompt = received_prompt(provider, text, body, note)
            if prompt is not None:
                return index, prompt
    return None


def locate_receipt(target, body, start=0, *, note=None):
    messages = target.messages()
    match = receipt_in(
        target.provider, messages, body, note if note is not None else body, start
    )
    return (match[0] if match else None), messages


def observe(con, pair, *, inspections=None, lock=None):
    # Receipts improve the displayed status and deduplicate retries. A missing
    # log or an ambiguous optional lookup must not block a known route.
    try:
        return refresh(con, pair, inspections=inspections, lock=lock)
    except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
        return None, None, "状態未確認"


def recipient_candidates(provider, pair, packet, since):
    return adapter(provider).candidates(pair, packet, since)


_DEFAULT_RECIPIENT_CANDIDATES = recipient_candidates


def broad_recipient_candidates(provider, pair, since, limit=50):
    return adapter(provider).broad_candidates(pair, since, limit)


def fresh_receipt(provider, info, body, note, since):
    messages, times = info["messages"], info["times"]
    threshold = max(0, since - 5000) if since is not None else None
    start = 0
    while match := receipt_in(provider, messages, body, note, start):
        index = match[0]
        if threshold is None:
            return match
        timestamp = times[index] if index < len(times) else None
        if timestamp is not None:
            if timestamp >= threshold:
                return match
        elif not any(t is not None and t < threshold for t in times[index + 1:]):
            last = info["last_event_ms"]
            if last is None or last >= threshold:
                return match
        start = index + 1
    return None


def discover_recipient(provider, pair, packet, since=None, *, note=None, con=None, outbound=None,
                       inspections=None, misses=None):
    if packet == note:
        # A common prompt alone is not an identity. Offer the origin picker.
        return None

    same_group_sids = {
        p["session_id"]
        for p in pair.get("bound", ())
        if p["provider"] == provider and p["session_id"] is not None
    }
    seen = set()
    if outbound is not None:
        sender = pair["by_id"][outbound["sender_id"]]
        if sender["provider"] == provider:
            seen.add(sender["session_id"])

    exhaustive = adapter(provider).exhaustive_discovery

    def match_candidates(ids):
        matches = []
        for sid in ids:
            if sid in seen:
                continue
            seen.add(sid)
            # Route discovery excludes existing members. A journal receipt may target one.
            if sid in same_group_sids and outbound is None:
                continue
            try:
                reader = adapter(provider).reader(sid)
                revision = reader.revision()
                key = ("discovery", outbound["seq"], sid, since, hash((packet, note))) if misses is not None else None
                if revision is None and exhaustive:
                    raise BatonError("受領候補を確認できません。")
                if revision is None or (misses is not None and misses.get(key) == revision):
                    continue
                info = reader.inspect()
                if info["completeness"] != "full" or reader.revision() != revision:
                    if exhaustive:
                        raise BatonError("受領候補の履歴が変化しました。")
                    continue
                match = fresh_receipt(provider, info, packet, note if note is not None else packet, since)
                if match is None:
                    cache_receipt_miss(misses, key, revision, info)
                else:
                    matches.append((sid, match[0]))
                    if inspections is not None:
                        info["revision"] = revision
                        inspections[provider, sid] = info
            except (BatonError, ValueError, KeyError, OSError, sqlite3.Error):
                if exhaustive:
                    raise
                continue
        return matches

    search_pair = pair
    if adapter(provider).project_workspace and con is not None and outbound is not None:
        search_pair = adapter(provider).search_scope(con, outbound, pair)
    candidates = recipient_candidates(provider, search_pair, packet, since)
    if outbound is not None:
        candidates = list(same_group_sids) + list(candidates)
    matches = match_candidates(candidates)
    if (
        (not matches or outbound is not None)
        and since is not None
        and recipient_candidates is _DEFAULT_RECIPIENT_CANDIDATES
    ):
        matches.extend(match_candidates(broad_recipient_candidates(provider, pair, since)))
    if len(matches) > 1:
        raise BatonError("同じ転送文を受信した会話が複数あり、戻り先を特定できません。")
    if not matches:
        return None
    return matches[0] if outbound is not None else matches[0][0]


def refresh(con, pair, *, inspections=None, lock=None):
    # Each direction can advance while drafts from either side await submission.
    sends = con.execute(
        "SELECT * FROM timeline WHERE pair=? AND rewound=0 AND ("
        "receipt_status='pending' OR seq=("
        "SELECT MAX(seq) FROM timeline WHERE pair=? AND rewound=0 AND receipt_status!='dismissed'"
        ")) ORDER BY seq",
        (pair["id"], pair["id"]),
    ).fetchall()
    status = (None, None, "未送信")
    if inspections is None:
        inspections = {}
    for send in sends:
        try:
            status = refresh_send(con, pair, send, inspections, lock=lock)
        except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
            status = (None, None, "状態未確認")
            continue
        recipient = pair["by_id"].get(send["recipient_id"])
        if recipient and recipient["session_id"] is None and status[1]:
            pair = group(con, pair["id"])
    return status


RECEIPT_ROWS = """
    SELECT s.*, p.provider, p.session_id, COALESCE(d.target_offset,0) AS target_offset,
           d.created_ms
      FROM deliveries s JOIN nodes p ON p.id=s.recipient_id LEFT JOIN drafts d USING(seq)
     WHERE s.receipt_status='pending' AND s.rewound=0
"""


def receipt_position(row, info):
    """Find one eligible post. Earlier positions require a timestamp on the post itself."""
    offset = row["target_offset"]
    created = row["created_ms"]
    since = created - 5000 if created is not None else None
    positions = []
    earlier = []
    for i, (role, text) in enumerate(info["messages"]):
        ts = info["times"][i]
        if role != "user" or (ts is not None and since is not None and ts < since):
            continue
        if i < offset and (ts is None or since is None):
            continue
        if received_prompt(row["provider"], text, row["body"], row["note"]) is not None:
            (earlier if i < offset else positions).append(i)
    matches = positions or earlier
    return matches[0] if len(matches) == 1 else None


def receipt_conflict(con, row, sid, index, info):
    others = con.execute("""
        SELECT s.seq,s.body,s.note,s.receipt_status,p.session_id,d.target_offset,d.created_ms
          FROM sends s JOIN nodes p ON p.id=s.recipient_id LEFT JOIN drafts d USING(seq)
         WHERE p.provider=? AND s.seq!=? AND s.rewound=0 AND s.receipt_status!='dismissed'
           AND (p.session_id=? OR (p.session_id IS NULL AND s.receipt_status='pending'))
    """, (row["provider"], row["seq"], sid))
    messages, ts = info["messages"], info["times"][index]
    for other in others:
        if other["session_id"] is None and other["body"] == other["note"]:
            continue
        if ts is not None and other["created_ms"] and ts < other["created_ms"] - 5000:
            continue
        offset = other["target_offset"] or 0
        if offset > index and (ts is None or other["created_ms"] is None):
            continue
        if received_prompt(row["provider"], messages[index][1], other["body"], other["note"]) is None:
            continue
        if other["receipt_status"] == "confirmed":
            prior = receipt_in(row["provider"], messages, other["body"], other["note"], offset)
            if prior and prior[0] != index:
                continue
        return True
    return False


def cache_receipt_miss(misses, key, revision, info):
    if misses is None or not info.get("cache_miss", True):
        return
    if len(misses) >= 4096:
        misses.clear()
    misses[key] = revision


@dataclasses.dataclass(frozen=True)
class ReceiptEvidence:
    session_id: str
    index: int
    reader: Optional[ConversationReader]
    revision: Optional[str]
    following_role: str


def first_post_receipt(con, row):
    """A submitted first turn can prove one handoff, never a readable history."""
    body, provider = row["body"], row["provider"]
    history = strip_send_history(row["note"], body)
    if not row["pasted"] or not HANDOFF_OPEN.match(history) or not history.endswith(HISTORY_CLOSE):
        return None
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    posts = adapter(provider).call("first_post_receipts", handoff=HANDOFF_OPEN.match(history)[0])["posts"]
    matches = []
    for post in posts:
        text = post.get("text")
        if text is not None:
            if hashlib.sha256(text.encode("utf-8")).hexdigest() != post["sha256"]:
                return None
            if identified_prompt(normalize_newlines(text), normalize_newlines(history),
                                 HANDOFF_OPEN.match(history)[0]) is None:
                continue
        elif post["sha256"] != digest:
            continue
        matches.append((post["id"], text or body))
    if len(matches) != 1:
        return None
    sid, posted = matches[0]
    # Never merge an existing participant based only on a first post.
    if find_participant(con, provider, sid) or receipt_conflict(
            con, row, sid, 0, {"messages": [("user", posted)], "times": [None]}):
        return None
    return ReceiptEvidence(sid, 0, None, None, "")


def plan_receipt(con, row, inspections, misses=None):
    provider, sid = row["provider"], row["session_id"]
    if provider not in ADAPTERS:
        return None
    if not sid and row["pasted"] and adapter(provider).supports("first_post_receipts"):
        return first_post_receipt(con, row)
    if not adapter(provider).supports("read_messages"):
        return None
    if not sid:
        pair = group(con, row["pair"])
        found = discover_recipient(provider, pair, row["body"], row["created_ms"],
                                   note=row["note"], con=con, outbound=row,
                                   inspections=inspections, misses=misses)
        if not found:
            return None
        sid, _ = found
    try:
        reader = adapter(provider).reader(sid)
        revision = reader.revision()
    except (BatonError, sqlite3.Error):
        return None
    if revision is None:
        return None
    key = (row["seq"], sid, row["target_offset"], row["created_ms"], hash((row["body"], row["note"])))
    if misses is not None and misses.get(key) == revision:
        return None
    cached = inspections.get((provider, sid))
    if cached is None or cached.get("revision") != revision:
        inspections.pop((provider, sid), None)
    info = inspect_participant(provider, sid, inspections, reader)
    if not info:
        return None
    index = receipt_position(row, info)
    if reader.revision() != revision:
        inspections.pop((provider, sid), None)
        return None
    info["revision"] = revision
    if index is None:
        cache_receipt_miss(misses, key, revision, info)
        return None
    if receipt_conflict(con, row, sid, index, info):
        return None
    messages = info["messages"]
    return ReceiptEvidence(sid, index, reader, revision,
                           messages[index + 1][0] if index + 1 < len(messages) else "")


def claim_receipt(con, row, evidence):
    """Caller serializes writers and checks that the evidence snapshot is still current."""
    sid, index = evidence.session_id, evidence.index
    try:
        # A submitted first post is a point-in-time receipt, independent of
        # later selection changes. History-based matches require a stable revision.
        if evidence.reader is not None and evidence.reader.revision() != evidence.revision:
            return False
    except (OSError, BatonError, ValueError, sqlite3.Error):
        return False
    provider, pair_id = row["provider"], row["pair"]
    owner = find_participant(con, provider, sid)
    if owner and slot_has_sender(con, row["recipient_id"], owner["id"]):
        return False
    claimed = con.execute(
        "UPDATE sends SET receipt_status='confirmed', pasted=1 WHERE seq=? "
        "AND recipient_id=? AND receipt_status='pending' AND rewound=0",
        (row["seq"], row["recipient_id"]),
    )
    if not claimed.rowcount:
        return False
    if row["session_id"] is None:
        bind_slot(con, pair_id, row["recipient_id"], sid)
    con.execute("UPDATE drafts SET target_offset=? WHERE seq=?", (index, row["seq"]))
    return True


def reconcile_receipt(con, row, inspections, *, lock=None, misses=None):
    version = con.execute("PRAGMA data_version").fetchone()[0]
    try:
        with external.budget(4):
            evidence = plan_receipt(con, row, inspections, misses)
    except (BatonError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, OverflowError):
        # Missing or malformed provider logs must not block unrelated receipts.
        return None
    if not evidence:
        return None
    if lock is not None:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return None
    try:
        with con:
            if not con.in_transaction:
                con.execute("BEGIN IMMEDIATE")
            if con.execute("PRAGMA data_version").fetchone()[0] != version:
                return None
            current = con.execute(RECEIPT_ROWS + " AND s.seq=?", (row["seq"],)).fetchone()
            if not current or dict(current) != dict(row) or not claim_receipt(con, row, evidence):
                return None
        return evidence
    finally:
        if lock is not None:
            fcntl.flock(lock, fcntl.LOCK_UN)


def refresh_send(con, pair, send, inspections, *, lock=None):
    member = pair["by_id"][send["recipient_id"]]
    provider, sid = member["provider"], member["session_id"]
    draft = con.execute("SELECT * FROM drafts WHERE seq=?", (send["seq"],)).fetchone()
    offset = draft["target_offset"] if draft else 0
    evidence = None
    if send["receipt_status"] == "pending":
        row = con.execute(RECEIPT_ROWS + " AND s.seq=?", (send["seq"],)).fetchone()
        if row:
            evidence = reconcile_receipt(con, row, inspections, lock=lock)
    if evidence:
        sid, following = evidence.session_id, evidence.following_role
    else:
        info = inspect_participant(provider, sid, inspections) if sid else None
        messages = info["messages"] if info else []
        receipt = (receipt_in(provider, messages, send["body"], send["note"], offset)
                   if send["receipt_status"] == "confirmed" else None)
        if not receipt:
            if send["pasted"] and draft and len(messages) > offset:
                return provider, sid, "相手側に新しい返答" if messages[-1][0] == "assistant" else "相手側に新しい投稿"
            return provider, sid, "手動送信待ち" if draft else "送信を確認中"
        index = receipt[0] + 1
        following = messages[index][0] if index < len(messages) else ""
    return provider, sid, ("返答待ち" if not following else
                           "返答あり" if following == "assistant" else "送信済み")


def inspect_participant(provider, sid, inspections, reader=None):
    key = provider, sid
    if key not in inspections:
        try:
            info = (reader or adapter(provider).reader(sid)).inspect()
            inspections[key] = info if info["completeness"] == "full" else None
        except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
            inspections[key] = None
    return inspections[key]


PENDING_RECEIPTS = """
    FROM sends s JOIN drafts d USING(seq) JOIN nodes m ON m.id=s.recipient_id
    WHERE s.receipt_status='pending' AND s.rewound=0 AND m.session_id IS NULL
"""


def schedule_receipt_watch(con, seq=None):
    query = "SELECT 1 " + PENDING_RECEIPTS
    if seq is not None:
        query += " AND s.seq=?"
    if not con.execute(query + " LIMIT 1", () if seq is None else (seq,)).fetchone():
        return
    # Callers hold send.lock, including the board recovery path.
    with (STATE / "receipt.lock").open("a") as worker:
        try:
            fcntl.flock(worker, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if seq is not None:
                wake_receipt_watcher(seq)
            return
    start_watcher("watch-receipts")


def wake_receipt_watcher(seq):
    # Fixed-size writes fit within PIPE_BUF and preserve concurrent notifications.
    try:
        fd = os.open(STATE / "receipt.fifo", os.O_WRONLY | os.O_NONBLOCK)
        try:
            return os.write(fd, seq.to_bytes(8, "little")) == 8
        finally:
            os.close(fd)
    except OSError:
        return False  # The draft remains in the durable queue.


def check_pending_receipt(con, seq, lock, misses=None):
    row = con.execute(RECEIPT_ROWS + " AND s.seq=?", (seq,)).fetchone()
    return not row or bool(reconcile_receipt(con, row, {}, lock=lock, misses=misses))


def watch_receipts(con):
    with (STATE / "receipt.lock").open("a") as worker, (STATE / "send.lock").open("a") as lock:
        try:
            fcntl.flock(worker, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        fifo = STATE / "receipt.fifo"
        try:
            os.mkfifo(fifo, 0o600)
        except FileExistsError:
            pass
        # Open before reading jobs so a concurrent schedule either wakes us or
        # is visible to our first query. Holding both ends avoids EOF on idle.
        with os.fdopen(os.open(fifo, os.O_RDWR | os.O_NONBLOCK), "rb", buffering=0) as wake:
            run_receipt_queue(con, worker, lock, wake)


def run_receipt_queue(con, worker, lock, wake):
    misses = {}
    retries = {}
    script = ENTRY_POINT
    installed = script.stat()
    while True:
        try:
            current = script.stat()
        except FileNotFoundError:
            return
        if (not os.path.samestat(current, installed) or current.st_mtime_ns != installed.st_mtime_ns
                or settings_revision() != SETTINGS_REVISION):
            fcntl.flock(lock, fcntl.LOCK_EX)
            fcntl.flock(worker, fcntl.LOCK_UN)
            schedule_receipt_watch(con)
            return
        jobs = {row[0] for row in con.execute("SELECT s.seq " + PENDING_RECEIPTS)}
        if not jobs:
            # Serialize exit with scheduling so a new draft always has a worker.
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not con.execute("SELECT 1 " + PENDING_RECEIPTS + " LIMIT 1").fetchone():
                fcntl.flock(worker, fcntl.LOCK_UN)
                return
            fcntl.flock(lock, fcntl.LOCK_UN)
            continue
        retries = {seq: value for seq, value in retries.items() if seq in jobs}
        for seq in sorted(jobs):
            now = time.monotonic()
            due, started = retries.get(seq, (now, now))
            if now < due:
                continue
            try:
                if check_pending_receipt(con, seq, lock, misses):
                    retries.pop(seq, None)
                    continue
            except (BatonError, OSError, ValueError, KeyError, sqlite3.Error):
                pass
            # Start at one second and double between scans, accounting only
            # for this draft's active watch since discovery or its last recopy.
            elapsed = now - started
            limit = 60 if elapsed < 3600 else 900
            retries[seq] = time.monotonic() + min(1 + elapsed, limit), started
        if not retries:
            continue
        timeout = max(0, min(due for due, _ in retries.values()) - time.monotonic())
        if select.select([wake], [], [], timeout)[0]:
            data = wake.read(8192)
            for pos in range(0, len(data), 8):
                retries.pop(int.from_bytes(data[pos:pos + 8], "little"), None)


def start_watcher(command):
    try:
        subprocess.Popen(
            [sys.executable, "-B", str(ENTRY_POINT), command], start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError:
        pass  # The pending work remains in the database.
