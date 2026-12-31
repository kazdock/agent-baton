"""Session nodes and immutable packet snapshots. Neighborhoods are read projections."""
import sqlite3
import time
import uuid
from contextlib import closing
from pathlib import Path
from external import BatonError

# v7 is the public baseline. Future upgrades must migrate in place and
# preserve handoffs, receipt boundaries and drafts. The v6 reset is legacy only.
SCHEMA_VERSION = 7


def create_tables(db):
    for statement in """
    CREATE TABLE nodes(id TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT,
        label TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL, UNIQUE(provider,session_id));
    CREATE TABLE sends(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient_id TEXT NOT NULL REFERENCES nodes(id), note TEXT NOT NULL, body TEXT NOT NULL,
        receipt_status TEXT NOT NULL DEFAULT 'pending' CHECK(receipt_status IN ('pending','confirmed','dismissed')),
        pasted INTEGER NOT NULL DEFAULT 0, rewound INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX by_recipient ON sends(recipient_id,receipt_status);
    CREATE TABLE send_sources(seq INTEGER NOT NULL REFERENCES sends(seq) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK(ordinal>0), sender_id TEXT NOT NULL REFERENCES nodes(id),
        scope TEXT NOT NULL CHECK(scope IN ('since','latest','ref')), boundary INTEGER NOT NULL,
        digest TEXT NOT NULL, PRIMARY KEY(seq,ordinal), UNIQUE(seq,sender_id));
    CREATE INDEX by_sender ON send_sources(sender_id,seq);
    CREATE TABLE route_preferences(sender_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        recipient_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE);
    CREATE VIEW deliveries AS SELECT s.*, x.sender_id, x.sender_id AS pair,
        x.scope, x.boundary, x.digest FROM sends s JOIN send_sources x USING(seq) WHERE x.ordinal=1;
    CREATE VIEW edges AS SELECT s.*,x.sender_id,x.scope,x.boundary,x.digest,x.ordinal
        FROM sends s JOIN send_sources x USING(seq) WHERE s.receipt_status!='dismissed' AND NOT s.rewound;
    CREATE VIEW incidents AS SELECT sender_id AS center,seq FROM edges
        UNION SELECT recipient_id,seq FROM edges;
    CREATE VIEW timeline AS SELECT i.center AS pair,d.seq,d.sender_id,d.recipient_id,d.scope,
        d.boundary,d.digest,d.note,d.body,d.receipt_status,d.pasted,d.rewound
        FROM incidents i JOIN deliveries d USING(seq)
    """.split(";"):
        db.execute(statement)
    db.execute(
        "CREATE TABLE IF NOT EXISTS send_dialogues("
        "seq INTEGER PRIMARY KEY REFERENCES sends(seq) ON DELETE CASCADE, nodes TEXT NOT NULL)"
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS drafts(
            seq INTEGER PRIMARY KEY REFERENCES sends(seq) ON DELETE CASCADE,
            created_ms INTEGER NOT NULL,
            target_offset INTEGER NOT NULL,
            needs_title INTEGER NOT NULL DEFAULT 0)"""
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS codex_title_aliases("
        "session_id TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY(title,session_id))"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS history_summaries("
        "pair TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, "
        "cache_key TEXT NOT NULL, summary TEXT NOT NULL, updated_ms INTEGER NOT NULL, "
        "PRIMARY KEY(pair,cache_key))"
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS form_drafts(
            provider TEXT NOT NULL, session_id TEXT NOT NULL, revision TEXT NOT NULL,
            content TEXT NOT NULL, pending_seq INTEGER REFERENCES sends(seq) ON DELETE SET NULL,
            PRIMARY KEY(provider,session_id))"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS antigravity_targets(
            seq INTEGER PRIMARY KEY REFERENCES sends(seq) ON DELETE CASCADE,
            cwd TEXT NOT NULL, project_id TEXT NOT NULL)"""
    )



def remembers_receipts(db):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='remember_receipt'").fetchone() is not None


def connect(path):
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    try:
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version != SCHEMA_VERSION:
            with db:
                db.execute("BEGIN IMMEDIATE")
                version = db.execute("PRAGMA user_version").fetchone()[0]
                if version == 6:
                    # Hold the writer lock while a separate reader snapshots committed data including WAL.
                    backup = Path(f"{path}.v6.bak")
                    # A previous migration may have stopped after copying but before COMMIT.
                    # Preserve that file and snapshot the current v6 data again.
                    try:
                        with backup.open("xb"):
                            pass
                    except FileExistsError:
                        backup = Path(f"{backup}.{uuid.uuid4().hex}")
                        with backup.open("xb"):
                            pass
                    try:
                        with closing(sqlite3.connect(path)) as src, closing(sqlite3.connect(backup)) as dst:
                            src.backup(dst)
                            if dst.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                                raise BatonError("旧DBを退避できませんでした")
                    except BaseException:
                        backup.unlink()
                        raise
                    for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
                        db.execute('DROP TABLE "' + table.replace('"','""') + '"')
                elif version not in (0, SCHEMA_VERSION):
                    raise BatonError("未対応のBatonデータベースです")
                if version != SCHEMA_VERSION:
                    create_tables(db)
                    db.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        db.execute("PRAGMA foreign_keys=ON")
        # Older databases remembered paste attempts. Rebuild once from confirmed
        # packets, then cover automatic receipts, manual confirmation and binding.
        if not remembers_receipts(db):
            with db:
                db.execute("BEGIN IMMEDIATE")
                if remembers_receipts(db):
                    return db
                db.execute("DELETE FROM route_preferences")
                db.execute("""INSERT OR REPLACE INTO route_preferences
                    SELECT sender_id, recipient_id FROM deliveries
                    WHERE receipt_status='confirmed' AND NOT rewound ORDER BY seq""")
                db.execute("""CREATE TRIGGER remember_receipt
                    AFTER UPDATE OF receipt_status ON sends
                    WHEN NEW.receipt_status='confirmed' AND OLD.receipt_status='pending' AND NOT NEW.rewound
                    BEGIN
                        INSERT OR REPLACE INTO route_preferences
                        SELECT sender_id, NEW.recipient_id FROM send_sources
                        WHERE seq=NEW.seq AND ordinal=1;
                    END""")
        return db
    except BaseException:
        db.close()
        raise


def find_participant(db, provider, sid):
    row = db.execute("SELECT * FROM nodes WHERE provider=? AND session_id=?", (provider, sid)).fetchone()
    return dict(row) if row else None


def ensure_node(db, provider, sid, title="", cwd=""):
    node = find_participant(db, provider, sid)
    if node:
        if title or cwd:
            db.execute("UPDATE nodes SET title=?,cwd=? WHERE id=?", (title,cwd,node["id"]))
        return node["id"]
    key = str(uuid.uuid4())
    db.execute("INSERT INTO nodes(id,provider,session_id,title,cwd,created_ms) VALUES(?,?,?,?,?,?)",
               (key,provider,sid,title,cwd,time.time_ns()//1_000_000))
    return key


def group(db, key, *, history=False):
    # A direct neighborhood for navigation. History also needs co-senders of the same event.
    related = ("SELECT sender_id FROM edges JOIN incidents USING(seq) WHERE center=:key"
               if history else "SELECT sender_id FROM edges WHERE recipient_id=:key")
    rows = db.execute(f"""SELECT * FROM nodes WHERE id IN (
        SELECT :key UNION {related} UNION SELECT recipient_id FROM edges WHERE sender_id=:key
        ) ORDER BY created_ms,id""", {"key":key})
    active = []
    counts = {}
    for row in rows:
        pr = row["provider"]
        counts[pr] = counts.get(pr,0)+1
        active.append(dict(row, ordinal=counts[pr], active=True))
    by_id = {m["id"]:m for m in active}
    if key not in by_id or len(active)<2:
        return None
    bound = [m for m in active if m["session_id"]]
    return dict(id=key, title=by_id[key]["title"], cwd=by_id[key]["cwd"],
                members={m["provider"]:m["session_id"] for m in bound},
                participants=active, all_participants=active, by_id=by_id, bound=bound,
                pending_slots=[m for m in active if not m["session_id"]])


def find_pair(db, provider, sid):
    node = find_participant(db,provider,sid)
    return group(db,node["id"]) if node else None


def slot_has_sender(db, member_id, sender_id):
    return db.execute(
        "SELECT 1 FROM sends JOIN send_sources USING(seq) WHERE recipient_id=? AND sender_id=?",
        (member_id, sender_id),
    ).fetchone() is not None


def bind_slot(db, key, member_id, sid):
    row = db.execute("SELECT provider FROM nodes WHERE id=? AND session_id IS NULL",(member_id,)).fetchone()
    if not row:
        raise BatonError("紐付け先が変更されました")
    owner = find_participant(db,row[0],sid)
    if not owner:
        db.execute("UPDATE nodes SET session_id=? WHERE id=?", (sid,member_id))
        return member_id
    dest = owner["id"]
    if slot_has_sender(db, member_id, dest):
        raise BatonError("送信元には紐付けできません")
    db.execute("UPDATE sends SET recipient_id=? WHERE recipient_id=?", (dest,member_id))
    db.execute("UPDATE route_preferences SET recipient_id=? WHERE recipient_id=?", (dest,member_id))
    # Unbound slots cannot be sources. Repair saved slot targets before deleting the slot.
    import json
    for r in db.execute("SELECT rowid,content FROM form_drafts WHERE instr(content,?)", (member_id,)).fetchall():
        draft = json.loads(r["content"])
        for pr, raw in draft["routes"].items():
            route = json.loads(raw)
            if route.get("m")==member_id:
                route["m"]=dest
                draft["routes"][pr]=json.dumps(route)
        db.execute("UPDATE form_drafts SET content=? WHERE rowid=?", (json.dumps(draft), r["rowid"]))
    db.execute("DELETE FROM nodes WHERE id=?", (member_id,))
    return dest


def checkpoint(db, send):
    db.execute("UPDATE sends SET pasted=1 WHERE seq=? AND rewound=0", (send["seq"],))
