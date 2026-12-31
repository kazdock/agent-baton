import base64
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import hashlib
import json
import os
import plistlib
import re
from pathlib import Path
import selectors
import shutil
import sqlite3
import subprocess
import sys
import errno
import time
import threading
import tempfile
import unittest
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests/fixtures"
CODEX = str(UUID(int=1))
AG = str(UUID(int=2))
CLAUDE = "local_" + str(UUID(int=3))
SECOND = "local_" + str(UUID(int=4))


def without_handoff(body):
    return re.sub(r'<reference_conversations handoff="[0-9a-f]{20}">', "<reference_conversations>", body, count=1)


def packet(note, *blocks):
    return note + "\n\n<reference_conversations>\n" + "\n".join(blocks) + "\n</reference_conversations>"


def conversation(source, sid, *turns, branch=""):
    attrs = f' source="{source}"' if source else ""
    if sid:
        attrs += f' session_id="{sid}"'
    return "\n".join([f"<conversation{attrs}{branch}>", *turns, "</conversation>"])


class DesktopScenarios(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.assets = self.home / "backend"
        self.assets.mkdir()
        shutil.copytree(ROOT / "adapters", self.home / "adapters")
        for manifest in (self.home / "adapters").glob("*/manifest.json"):
            spec = json.loads(manifest.read_text())
            spec["command"] = [sys.executable, "-B", str(FIXTURES / "run_cli.py"), str(manifest.with_name("adapter.py"))]
            manifest.write_text(json.dumps(spec))
        for path in (ROOT / "assets").glob("*.py"):
            shutil.copy(path, self.assets)
        desktop = self.assets / "desktop"
        desktop.write_text(f"#!{sys.executable}\n" + (FIXTURES / "desktop.py").read_text())
        desktop.chmod(0o755)
        self.env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1"}
        self.logs = {}
        self.codex = self.home / ".codex/state_1.sqlite"
        self.codex.parent.mkdir()
        self.logs[CODEX] = self.codex.with_suffix(".jsonl")
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("CREATE TABLE threads(id,name,title,cwd,rollout_path,updated_at,archived,source,originator,updated_at_ms,thread_source,first_user_message)")
            db.execute("INSERT INTO threads VALUES(?,?,?,?,?,123,0,'appServer','Codex Desktop',123000,'user','question')",
                       (CODEX, "Design", "Design", str(self.home), str(self.logs[CODEX])))
        self.append(CODEX, "assistant", "original answer")
        self.ag = self.home / ".gemini/antigravity"
        self.logs[AG] = self.ag / "brain" / AG / ".system_generated/logs/transcript_full.jsonl"
        self.logs[AG].parent.mkdir(parents=True)
        with closing(sqlite3.connect(self.ag / "conversation_summaries.db")) as db, db:
            db.execute("CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,"
                       "nesting_depth,parent_conversation_id,source,last_modified_time,project_id,status,killed)")
            db.execute("INSERT INTO conversation_summaries VALUES(?,?,?,0,'','','2026-01-01','','CASCADE_RUN_STATUS_IDLE',0)",
                       (AG, "Review", json.dumps([self.home.as_uri()])))
        self.append(AG, "assistant", "review result")
        self.metadata = self.home / "Library/Application Support/Claude/claude-code-sessions"
        self.metadata.mkdir(parents=True)
        self.add_claude(CLAUDE, "Existing")
        self.focus("Antigravity", AG)

    def add_claude(self, sid, title, **metadata):
        cli = sid.removeprefix("local_")
        (self.metadata / (sid + ".json")).write_text(json.dumps(dict(
            sessionId=sid, cliSessionId=cli, title=title, cwd=str(self.home),
            lastActivityAt=1700000000000, isArchived=False, **metadata)))
        log = self.home / ".claude/projects/project" / (cli + ".jsonl")
        log.parent.mkdir(parents=True, exist_ok=True)
        log.touch()
        self.logs[sid] = log
        self.focus("Claude", sid)

    def focus(self, provider, sid):
        (self.home / provider).write_text(sid)

    def append(self, sid, role, text):
        if sid == CODEX:
            kind = "UserMessage" if role == "user" else "AgentMessage"
            row = dict(type="event_msg", payload=dict(type="item_completed", item=dict(type=kind, content=text)))
        elif sid == AG and role == "user":
            row = dict(type="USER_INPUT", source="USER_EXPLICIT", status="DONE",
                       content=f"<USER_REQUEST>\n{text}\n</USER_REQUEST>")
        elif sid == AG:
            row = dict(type="PLANNER_RESPONSE", source="MODEL", status="DONE", content=text)
        else:
            row = dict(type=role, message=dict(role=role, content=text))
        with self.logs[sid].open("a") as output:
            print(json.dumps(row), file=output)

    def command(self, script, *args):
        return [sys.executable, "-B", str(FIXTURES / "run_cli.py"), str(self.assets / script), *args]

    def baton(self, *args, payload=None, error=False):
        proc = subprocess.run(self.command("baton.py", *args), env=self.env,
                              input=payload if isinstance(payload, str) else json.dumps(payload),
                              capture_output=True, text=True, timeout=10)
        if error:
            self.assertNotEqual(proc.returncode, 0)
            return proc.stderr
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def cli(self, *answers, stdout=False, flags=()):
        proc = subprocess.run(self.command("cli.py", *flags, *(["--stdout"] if stdout else [])), env=self.env,
                              input="\n".join(answers) + "\n", capture_output=True,
                              text=True, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_doctor_separates_real_history_from_incomplete_evidence_without_exposing_content(self):
        """A missing role or unread mapping must not count as success or authorize a paste."""
        self.append(CLAUDE, "user", "private request")
        self.append(CLAUDE, "assistant", "private answer")
        (self.home / "Claude-sidebar.json").write_text(json.dumps({"states": {"unmatched": True}}))
        (self.home / "composer").write_text("draft")
        output = self.cli(flags=("doctor", "--json"))
        for value in ("private request", "private answer", "Existing", CODEX, AG, CLAUDE, str(self.home)):
            self.assertNotIn(value, output)
        checks = {r["provider"]: r["checks"] for r in json.loads(output)["reports"]}
        self.assertEqual(checks["Claude"]["read_messages"]["status"], "pass")
        self.assertEqual(checks["Codex"]["read_messages"]["status"], "warn")
        self.assertNotEqual(checks["Claude"]["unread"]["status"], "pass")
        self.assertEqual(checks["Claude"]["paste"]["status"], "unknown")
        self.assertEqual((self.home / "composer").read_text(), "draft")

    def test_doctor_finds_a_complete_exchange_but_preserves_history_read_errors(self):
        """An incomplete sample can be skipped, while malformed logs affect only history."""
        self.add_claude(SECOND, "Earlier")
        earlier = self.metadata / (SECOND + ".json")
        earlier.write_text(json.dumps(dict(json.loads(earlier.read_text()), lastActivityAt=1600000000000)))
        self.append(SECOND, "user", "request")
        self.append(SECOND, "assistant", "answer")
        self.append(CLAUDE, "assistant", "partial")
        def diagnose():
            return json.loads(self.cli(flags=("doctor", "Claude", "--json")))["reports"][0]["checks"]
        checks = diagnose()
        self.assertEqual(checks["read_messages"]["status"], "pass")
        self.assertEqual(checks["read_messages"]["attempts"], 2)
        self.append(CLAUDE, "assistant", ["unexpected block"])
        checks = diagnose()
        self.assertEqual(checks["list_sessions"]["status"], "pass")
        self.assertEqual(checks["read_messages"]["status"], "warn")
        self.assertEqual(checks["read_messages"]["reason"], "unavailable")

    def test_explicit_paste_probe_checks_the_displayed_codex_conversation(self):
        """An explicit probe only writes an unsent test draft to the matching conversation."""
        self.append(CODEX, "user", "probe question")
        self.codex_screen(["probe question"])
        (self.home / "Library/Application Support/Agent Baton").mkdir(parents=True, exist_ok=True)
        flags = ("adapter", "verify", "Codex", "--paste-probe", CODEX, "--json")
        checks = json.loads(self.cli(flags=flags))["checks"]
        self.assertEqual(checks["paste"]["status"], "pass")
        composer = self.home / "composer"
        self.assertTrue(composer.read_text().startswith("Agent Baton test "))
        composer.write_text("keep")
        self.codex_screen(["other"], title="Unrelated")
        run = subprocess.run(self.command("cli.py", *flags), env=self.env, capture_output=True, timeout=10)
        self.assertNotEqual(json.loads(run.stdout)["checks"]["paste"]["status"], "pass")
        self.assertEqual(composer.read_text(), "keep")

    def copied_text(self, output):
        payload = output.split("\x1b]52;c;", 1)[1].split("\a", 1)[0]
        return base64.b64decode(payload, validate=True).decode("utf-8")

    def seed_transfer(self, provider, sid, target, tid):
        """Set up an existing direct connection without invoking a desktop adapter."""
        self.baton("list")
        with closing(sqlite3.connect(self.home / "Library/Application Support/Agent Baton/baton.sqlite")) as db, db:
            def node(pr, session_id):
                db.execute("INSERT OR IGNORE INTO nodes(id,provider,session_id,created_ms) VALUES(lower(hex(randomblob(16))),?,?,0)",
                           (pr, session_id))
                return db.execute("SELECT id FROM nodes WHERE provider=? AND session_id=?", (pr, session_id)).fetchone()[0]
            src, dest = node(provider,sid), node(target,tid)
            seq = db.execute("INSERT INTO sends(recipient_id,note,body,receipt_status,pasted) VALUES(?,'fixture','fixture','confirmed',1)",(dest,)).lastrowid
            db.execute("INSERT INTO send_sources VALUES(?,1,?,'since',0,'')",(seq,src))
            db.execute("INSERT INTO drafts VALUES(?,1,0,0)",(seq,))
            return dict(pairId=src)

    def test_ambiguous_receipts_allow_normal_transfer_without_claiming_a_slot(self):
        """A card transfer with ambiguous receipts preserves the two unbound recipient slots."""
        self.seed_transfer("Antigravity", AG, "Claude", CLAUDE)
        self.add_claude(SECOND, "Other sender")
        self.append(SECOND, "assistant", "second answer")
        packets = []
        for provider, sid in (("Antigravity", AG), ("Claude", SECOND)):
            route = self.route(provider, sid, "Codex", None)
            packets.append(self.baton("paste", "--copy-only", provider, sid, "--route", route, payload="review")["body"])
        old_join = self.route("Codex", CODEX, "Claude", CLAUDE)
        for body in packets:
            self.append(CODEX, "user", body)
        options = self.baton("current", "Codex", "--id", CODEX)["options"]
        self.assertFalse(any(o["kind"] == "return" for o in options))
        self.assertTrue(any(o["sessionId"] == CLAUDE for o in options))
        self.baton("paste", "--copy-only", "Codex", CODEX, "--route", old_join, payload="new transfer")
        with closing(sqlite3.connect(self.home / "Library/Application Support/Agent Baton/baton.sqlite")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nodes WHERE provider='Codex' AND session_id IS NULL").fetchone()[0], 2)

    def test_archived_codex_receipt_accepts_only_the_complete_edited_quotation(self):
        """An off-list receipt preserves edits, restores desktop Markdown, and requires the last turn."""
        url = "https://example.org/project"
        self.append(AG, "assistant", "review " + url + "\n\tlast paragraph")
        route = self.route("Antigravity", AG, "Codex", CODEX)
        sent = self.baton("paste", "--copy-only", "Antigravity", AG, "--route", route, payload="review this")
        posted = "updated: " + sent["body"].replace(url, f"[{url}]({url})").replace("\t", "&#x9;")
        envelope = "# Files mentioned by the user:\n\n## pic.png: /tmp/pic.png\n\n## My request:\n\n"
        self.append(CODEX, "user", envelope + posted[:posted.index("last paragraph")])
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("UPDATE threads SET archived=1")
        self.assertTrue(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])
        self.append(CODEX, "user", envelope + posted)
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])
        history = self.baton("board-history", sent["pairId"])
        self.assertTrue(next(e for e in history["events"] if e["kind"] == "transfer")["confirmed"])

    def codex_screen(self, *turns, title="Design"):
        (self.home / "codex-snapshot.json").write_text(json.dumps(dict(title=title, messages=turns)))

    def test_codex_board_open_distinguishes_launch_from_arrival(self):
        """Only the requested Codex thread on screen can acknowledge side replies."""
        sdk = self.assets / "adapter_sdk.py"
        sdk.write_text(sdk.read_text().replace('"/usr/bin/open"', 'str(NATIVE)'))
        self.append(CODEX, "user", "visible request")
        args = ("board-open", "Codex", CODEX, "Design")
        self.assertFalse(self.baton(*args)["verified"])
        self.assertEqual((self.home / "launched-url").read_text(), "codex://threads/" + CODEX)
        self.codex_screen(["a different conversation"])
        self.assertFalse(self.baton(*args)["verified"])
        self.codex_screen(["visible request"])
        self.assertTrue(self.baton(*args)["verified"])

    def test_codex_foreground_uses_rendered_evidence_for_a_previous_title(self):
        """Both shortcut routes recognize an old header with matching rendered turns."""
        self.codex.with_name("session_index.jsonl").write_text(
            json.dumps(dict(id=CODEX, thread_name="Earlier title")) + "\n")
        path = self.codex.parent / "attachments" / CODEX / "Pasted text.txt"
        path.parent.mkdir(parents=True)
        path.write_text("compare the two implementations")
        self.append(CODEX, "user", r"> review \[the design\]\(file:///tmp/spec.md\)")
        self.append(CODEX, "user", f'# Files pasted by the user:\n\n## "preview…": {path}\n\n'
                    "Pasted text contains the user's request.\n\n## My request:\n")
        self.codex_screen(["review ", "the design"], ["Pasted text.txt", path.read_text()], title="Earlier title")
        for flags in ([], ["--session-only"]):
            self.assertEqual(self.baton("board-focus", "Codex", "1", *flags)["id"], CODEX)
        self.codex_screen(["Pasted text.txt"], title="Earlier title")
        self.assertIn("照合できません", self.baton("board-focus", "Codex", "1", "--session-only", error=True))

    def test_codex_foreground_distinguishes_rendered_rules_from_literal_code(self):
        self.append(CODEX, "user", "Review this\n\n---\n\n```\n---\nexample\n```")
        self.codex_screen(["Review this", "---", "example"])
        self.assertEqual(self.baton("board-focus", "Codex", "1")["id"], CODEX)
        self.codex_screen(["Review this", "example"])
        self.assertIn("照合できません", self.baton("board-focus", "Codex", "1", error=True))

    def test_board_focus_matches_captured_evidence_without_recapturing_the_foreground(self):
        self.append(CODEX, "user", "compare this draft")
        self.codex_screen(["compare this draft"])
        args = ("board-focus", "Codex", "123", "--captured-stdin")
        capture = dict(operation="snapshot", status=0, out=(self.home / "codex-snapshot.json").read_text(), err="")
        self.codex_screen(["a different conversation"])
        self.assertEqual(self.baton(*args, payload=capture)["id"], CODEX)
        capture["out"] = (self.home / "codex-snapshot.json").read_text()
        self.assertIn("照合できません", self.baton(*args, payload=capture, error=True))
        tab = dict(id=CLAUDE, sideTabKey="side-session")
        result = self.baton("board-focus", "Claude", "123", "--captured-stdin",
                            payload=dict(operation="board-current", status=0, out=json.dumps(tab), err=""))
        self.assertEqual(result, dict(tab, provider="Claude"))

    def test_codex_scrolled_turns_only_identify_a_unique_current_conversation(self):
        """A scrolled shortcut needs consecutive turns and rejects an ambiguous same-title chat."""
        for text in ("examine the deployment", "了解", "a newer request"):
            self.append(CODEX, "user", text)
        self.codex_screen(["examine the deployment"], ["了解"])
        self.assertEqual(self.baton("board-focus", "Codex", "1")["id"], CODEX)
        for turns in ((["了解"],), (["unrelated"], ["了解"])):
            self.codex_screen(*turns)
            self.assertIn("照合できません", self.baton("board-focus", "Codex", "1", error=True))
        rival = str(UUID(int=8))
        rival_log = self.home / "rival.jsonl"
        rival_log.write_text("\n".join(self.logs[CODEX].read_text().splitlines()[:-1]) + "\n")
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("INSERT INTO threads SELECT ?, name,title,cwd,?,updated_at,archived,source,"
                       "originator,updated_at_ms,thread_source,first_user_message FROM threads WHERE id=?",
                       (rival, str(rival_log), CODEX))
        self.codex_screen(["examine the deployment"], ["了解"])
        for flags in ([], ["--session-only"]):
            self.assertIn("照合できません", self.baton("board-focus", "Codex", "1", *flags, error=True))
        # The rival's latest turns look exactly like an older part of the first
        # chat. Reopening the intended destination fails in this fixture.
        (self.home / "codex-open-fails").touch()
        (self.home / "composer").write_text("my draft")
        result = self.paste("Antigravity", AG, "Codex", rival)
        self.assertEqual(result["status"], "送信先未確認")
        self.assertEqual(self.body(), "my draft")

    def test_codex_missing_archived_log_keeps_the_current_pass_source(self):
        """An unreadable archived namesake does not disable unique current-title identification."""
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("INSERT INTO threads(id,name,title,cwd,rollout_path,archived) VALUES(?,?,?,?,?,1)",
                       (str(UUID(int=8)), "Design", "Design", str(self.home), str(self.home / "gone.jsonl")))
        self.codex_screen(["not yet logged"])
        self.assertEqual(self.baton("board-focus", "Codex", "1", "--session-only")["id"], CODEX)

    def test_codex_destination_with_old_title_and_partly_visible_transcript(self):
        """An old header with a clipped turn and a complete adjacent turn verifies the destination."""
        self.codex.with_name("session_index.jsonl").write_text(
            json.dumps(dict(id=CODEX, thread_name="Old header")) + "\n")
        self.append(CODEX, "user", "Review the design and include the migration notes.")
        self.append(CODEX, "user", "Compare the two deployments")
        self.codex_screen(["Review ", "the design"], ["Compare the two deployments"], title="Old header")
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertEqual(result["status"], "手動送信待ち")
        self.assertIn("review result", self.body())

    def test_codex_foreground_respects_the_inherited_rollout_boundary(self):
        """A shortcut joins turns across a verified split and excludes abandoned history."""
        original = self.codex.parent / f"rollout-original-{CODEX}.jsonl"
        self.logs[CODEX] = original
        meta = dict(type="session_meta", payload=dict(id=CODEX))
        original.write_text(json.dumps(meta) + "\n")
        self.append(CODEX, "user", "inherited request")
        base = dict(thread_id=CODEX, end_byte_offset=original.stat().st_size, end_ordinal_exclusive=2)
        self.append(CODEX, "user", "abandoned request")
        self.logs[CODEX] = self.codex.parent / f"rollout-split-{CODEX}.jsonl"
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("UPDATE threads SET rollout_path=? WHERE id=?", (str(self.logs[CODEX]), CODEX))
        split = dict(type="session_meta", payload=dict(id=CODEX, history_base=base))
        self.logs[CODEX].write_text(json.dumps(split) + "\n")
        for text in ("continued request", "latest request"):
            self.append(CODEX, "user", text)
        self.codex_screen(["inherited request"], ["continued request"])
        self.assertEqual(self.baton("board-focus", "Codex", "1")["id"], CODEX)
        self.codex_screen(["abandoned request"], ["continued request"])
        self.assertIn("照合できません", self.baton("board-focus", "Codex", "1", error=True))

    def test_history_confirms_a_codex_text_attachment_only_from_the_attachment_directory(self):
        """A manual paste confirms the full managed text file, including when it arrives after its envelope."""
        route = self.route("Antigravity", AG, "Codex", CODEX)
        sent = self.baton("paste", "--copy-only", "Antigravity", AG, "--route", route, payload="review")
        path = self.codex.parent / "attachments" / CODEX / "Pasted text.txt"
        path.parent.mkdir(parents=True)
        other = self.home / "outside.txt"
        other.write_text(sent["body"])
        path.symlink_to(other)
        self.append(CODEX, "user", f'# Files pasted by the user:\n\n## "preview…": {path}\n\n'
                    "Pasted text contains the user's request.\n\n## My request:\n")
        def confirmed():
            return self.baton("board-history", sent["pairId"])["transfers"][0]["confirmed"]
        self.assertFalse(confirmed())
        path.unlink()
        path.write_text(sent["body"])
        self.assertTrue(confirmed())

    def test_escaped_claude_paste_and_truncated_antigravity_history(self):
        """Claude's quoted paste can be verified while an incomplete Antigravity request remains pending."""
        self.append(AG, "assistant", '<pasted_content id="a">\nquoted\n</pasted_content>')
        first = self.paste("Antigravity", AG, "Claude", CLAUDE)
        self.append(CLAUDE, "user", self.body().replace("<pasted_content", r"<\pasted_content")
                    .replace("</pasted_content", r"<\/pasted_content"))
        self.assertTrue(self.baton("board-history", first["pairId"])["transfers"][0]["confirmed"])
        self.append(CLAUDE, "assistant", "reviewed")
        sent = self.paste("Claude", CLAUDE, "Antigravity", AG)
        with self.logs[AG].open("a") as log:
            print(json.dumps(dict(type="USER_INPUT", status="DONE", source="USER_EXPLICIT",
                                  content="<USER_REQUEST>\n" + self.body()[:40] + "\n<truncated 150 bytes>\n\n"
                                          "NOTE: The output was truncated because it was too long.")), file=log)
        self.append(AG, "assistant", "later reply")
        history = self.baton("board-history", sent["pairId"])
        event = next(e for e in history["events"] if e.get("token") == sent["token"])
        self.assertFalse(event["confirmed"])
        self.assertIn("省略", event["receiptDetail"])
        self.assertFalse(any("読み込めない" in msg for msg in history["notices"]))

    def test_edited_quote_requires_manual_confirmation(self):
        route = self.route("Codex", CODEX, "Antigravity", AG)
        first, second = (self.baton("paste", "--copy-only", "Codex", CODEX, "--route", route, payload=note)
                         for note in ("draft", "updated"))
        quote = second["body"].split("\n\n", 1)[1].replace("original answer", "reformatted answer")
        self.append(AG, "user", "explain <reference_conversations>\n" + quote + "additional comment\n</reference_conversations>")
        self.append(AG, "assistant", "review finished")
        events = self.baton("board-history", second["pairId"])["events"]
        confirmed = {e["token"]: e["confirmed"] for e in events if e["kind"] == "transfer"}
        self.assertFalse(confirmed[first["token"]])
        self.assertFalse(confirmed[second["token"]])
        self.baton("confirm", second["token"])
        self.assertTrue(next(t for t in self.baton("board-history", second["pairId"])["transfers"] if t["token"] == second["token"])["confirmed"])

    def test_identified_truncated_log_stays_pending(self):
        self.append(CODEX, "assistant", "\ue0b2 stdout \x1b result")
        sent = self.paste("Codex", CODEX, "Antigravity", AG, note="review")
        visible = self.body().partition(" result</assistant>")[0].replace("review", "edited request", 1)
        visible = visible.replace("\ue0b2", "").replace("\x1b", "")
        with self.logs[AG].open("a") as log:
            print(json.dumps(dict(type="USER_INPUT", status="DONE", source="USER_EXPLICIT",
                                  content="<USER_REQUEST>\n" + visible + "\n<truncated 55 bytes>\n\n"
                                          "NOTE: The output was truncated because it was too long.")), file=log)
        self.assertFalse(self.baton("board-history", sent["pairId"])["transfers"][0]["confirmed"])

    def test_antigravity_receipt_tolerates_dropped_pua_and_control_characters(self):
        """Antigravity stripping PUA/control characters still confirms receipt and strips return quotes."""
        prompt_line = "\ue0b2 repo \ue0b0 main \ue0b0 exit=2\x1b"
        self.append(CODEX, "user", f"check log:\n{prompt_line}")
        self.append(CODEX, "assistant", "analysis done")
        first = self.paste("Codex", CODEX, "Antigravity", AG, note="レビューしてほしい")
        # Reopen a pending transfer created before identifiers were introduced.
        legacy = without_handoff(self.body())
        with closing(sqlite3.connect(self.home / "Library/Application Support/Agent Baton/baton.sqlite")) as db, db:
            db.execute("UPDATE sends SET body=? WHERE body=?", (legacy, self.body()))
        stripped = legacy.replace("\ue0b2", "").replace("\ue0b0", "").replace("\x1b", "")
        self.assertNotEqual(stripped, self.body())
        self.append(AG, "user", stripped)
        self.append(AG, "assistant", "ag reply")

        history = self.baton("board-history", first["pairId"])
        event = next(e for e in history["events"] if e.get("token") == first["token"])
        self.assertTrue(event["confirmed"])
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])

        returned = self.baton(
            "paste", "--copy-only", "Antigravity", AG, "--route",
            self.route("Antigravity", AG, "Codex", CODEX), payload="次へ進もう",
        )
        self.assertNotIn("analysis done", returned["body"])
        self.assertIn("ag reply", returned["body"])

        self.append(CODEX, "user", returned["body"])
        self.append(CODEX, "assistant", f"follow-up:\n{prompt_line}")
        second = self.paste("Codex", CODEX, "Antigravity", AG, note="確認して")
        edited_stripped = (
            self.body()
            .replace("\ue0b2", "")
            .replace("\ue0b0", "")
            .replace("\x1b", "")
            .replace("確認して", "確認して\n補足あり", 1)
        )
        self.append(AG, "user", edited_stripped)
        self.append(AG, "assistant", "ag second reply")

        history2 = self.baton("board-history", first["pairId"])
        event2 = next(e for e in history2["events"] if e.get("token") == second["token"])
        self.assertTrue(event2["confirmed"])
        returned2 = self.baton(
            "paste", "--copy-only", "Antigravity", AG, "--route",
            self.route("Antigravity", AG, "Codex", CODEX), payload="戻す",
        )
        self.assertNotIn("follow-up:", returned2["body"])
        self.assertIn("補足あり", returned2["body"])
        self.assertIn("ag second reply", returned2["body"])

    def test_one_history_refresh_confirms_shared_slot_and_preserves_existing_chat_title(self):
        """Every received draft for the slot is confirmed together and keeps the user's title."""
        route = self.route("Codex", CODEX, "Claude", None)
        first = self.baton("paste", "--copy-only", "Codex", CODEX, "--route", route, payload="first")
        self.append(CODEX, "assistant", "another answer")
        second = self.baton("paste", "--copy-only", "Codex", CODEX, "--route", route, payload="second")
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            # Recreate two journal entries addressing the same, still unbound member.
            db.execute("UPDATE sends SET recipient_id=(SELECT recipient_id FROM sends ORDER BY seq LIMIT 1)")
        self.append(CLAUDE, "user", "ongoing conversation")
        for draft in (first, second):
            self.append(CLAUDE, "user", draft["body"])
        history = self.baton("board-history", first["pairId"])
        self.assertEqual([t["confirmed"] for t in history["transfers"]], [True, True])
        self.assertEqual(self.baton("current", "Claude", "--id", CLAUDE)["title"], "Existing")

    def test_same_provider_receipt_excludes_the_sender_from_discovery(self):
        """Pasting a copy into the source chat cannot hide the receipt in the destination."""
        self.add_claude(SECOND, "Destination")
        self.append(CLAUDE, "assistant", "ready for review")
        route = self.route("Claude", CLAUDE, "Claude", None)
        sent = self.baton("paste", "--copy-only", "Claude", CLAUDE, "--route", route, payload="review")
        for sid in (CLAUDE, SECOND):
            self.append(sid, "user", sent["body"])
        history = self.baton("board-history", sent["pairId"])
        transfer, = history["transfers"]
        self.assertTrue(transfer["confirmed"])
        self.assertEqual({m["sessionId"] for m in history["participantLanes"]}, {CLAUDE, SECOND})

    def test_offset_recovery_requires_a_fresh_unique_post(self):
        """Searching before a shifted offset never claims an older or duplicate matching post."""
        route = self.route("Antigravity", AG, "Codex", CODEX)
        sent = self.baton("paste", "--copy-only", "Antigravity", AG, "--route", route, payload="review")
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            created, = db.execute("SELECT created_ms FROM drafts").fetchone()
            db.execute("UPDATE drafts SET target_offset=10")
        raw = self.logs[CODEX].read_text()
        self.append(CODEX, "user", sent["body"])
        post = json.loads(self.logs[CODEX].read_text().splitlines()[-1])
        def check(*times):
            self.logs[CODEX].write_text(raw + "".join(json.dumps(dict(post, timestamp=t)) + "\n" for t in times))
            return self.baton("board-history", sent["pairId"])["transfers"][0]["confirmed"]
        self.assertFalse(check(created - 60_000))
        self.assertFalse(check(created + 2000, created + 3000))
        self.assertTrue(check(created - 3000))

    def external_adapter(self, *, bundled=False, enabled=True):
        root = self.home if bundled else self.home / "Library/Application Support/Agent Baton"
        folder = root / "adapters/example-app"
        folder.mkdir(parents=True)
        shutil.copy(FIXTURES / "adapter.py", folder)
        (folder / "manifest.json").write_text(json.dumps(dict(
            protocolVersion=1, id="example-app", name="External Test", bundleIds=["org.example.test"],
            command=[sys.executable, "-IB", "adapter.py"],
            capabilities=["list_sessions", "resolve_session", "read_messages", "foreground_session", "paste"])))
        (folder / "messages").write_text("[]")
        (folder / "mode").write_text("ok")
        if not enabled:
            return folder
        settings = self.home / "Library/Application Support/Agent Baton/adapters.json"
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text(json.dumps([dict(id="example-app", state="visible")]))
        return folder

    def test_adapter_settings_control_execution_and_keep_linked_members(self):
        """Only enabled adapters run, hidden columns skip polling, and saved links survive disabling."""
        self.external_adapter(enabled=False)
        def configure(state=None):
            args = [sys.executable, "-B", str(self.assets / "providers.py")]
            if state:
                args.append("--save")
            rows = [dict(id="example-app", state=state), dict(id="Claude", state="disabled")]
            return json.loads(subprocess.check_output(args, input=json.dumps(rows), text=True, env=self.env))
        self.assertEqual(configure()[-1]["state"], "disabled")
        self.assertNotIn("example-app", self.inventory())
        configure("visible")
        self.assertEqual(configure()[0]["id"], "example-app")
        self.seed_transfer("Codex", CODEX, "example-app", "chat-1")
        configure("hidden")
        self.assertIn("example-app", self.inventory("--provider", "example-app"))
        with self.inventory_worker("--baton") as refresh:
            snapshot = refresh()
            self.assertNotIn("example-app", snapshot)
            self.assertNotIn("Claude", snapshot)
        configure("disabled")
        snapshot = self.inventory("--baton")
        self.assertNotIn("example-app", snapshot)
        self.assertIn("example-app", [m["provider"] for m in snapshot["baton"]["groups"][0]["members"]])

    def test_distribution_controls_initial_trust_without_reserving_removed_ids(self):
        """Installed packages win collisions, but replacing one with user code requires explicit activation."""
        command = [sys.executable, "-B", str(self.assets / "providers.py")]
        def catalog(*args, rows=None):
            return json.loads(subprocess.check_output([*command, *args], env=self.env,
                                                      input=json.dumps(rows), text=True))
        folder = self.external_adapter(bundled=True, enabled=False)
        self.external_adapter(enabled=False)
        self.assertEqual([item["state"] for item in catalog()], ["visible"] * 4)
        catalog("--save", rows=[dict(id="example-app", state="visible")])
        folder.rename(self.home / "removed")
        self.assertEqual(next(a["state"] for a in catalog() if a["id"] == "example-app"), "disabled")
        (self.home / "adapters").rename(self.home / "without-bundles")
        self.assertEqual(self.inventory(), {})
        self.assertEqual([item["id"] for item in catalog()], ["example-app"])

    def test_external_round_trip_requires_stable_complete_receipt(self):
        """Only a stable, complete post advances the cursor and removes its quote on return."""
        folder = self.external_adapter()
        peer = ("example-app", "chat-1")
        self.assertEqual(self.baton("board-focus", peer[0], "123")["id"], peer[1])
        route = self.route("Codex", CODEX, *peer)
        first = self.baton("paste", "Codex", CODEX, "--route", route, payload="review")
        self.assertIn("original answer", first["body"])
        self.assertIn("invalid_response", first["detail"])
        (folder / "messages").write_text(json.dumps([
            dict(role="user", text=first["body"] + "\nadded text"),
            dict(role="assistant", text="external response")]))
        for mode in ("partial", "moving"):
            (folder / "mode").write_text(mode)
            current = self.baton("current", "Codex", "--id", CODEX)
            self.assertNotIn(first["token"], current["confirmedTokens"])
        (folder / "mode").write_text("ok")
        reverse = self.route(*peer, "Codex", CODEX)
        reply = self.baton("paste", "--copy-only", *peer, "--route", reverse, payload="continue")
        self.assertNotIn("original answer", reply["body"])
        for part in ("review", "added text", "external response", 'source="example-app"'):
            self.assertIn(part, reply["body"])
        self.append(CODEX, "user", reply["body"])
        self.append(CODEX, "assistant", "second answer")
        route = self.route("Codex", CODEX, *peer)
        (folder / "mode").write_text("broken")
        delta = self.baton("paste", "Codex", CODEX, "--route", route, payload="again")
        self.assertIn("second answer", delta["body"])
        self.assertNotIn("original answer", delta["body"])
        self.assertNotIn("external response", delta["body"])
        self.assertNotIn("second answer", delta["diagnostic"])

    def test_new_destination_only_binds_one_exact_submitted_first_post(self):
        """A destination without history can confirm one unique posted handoff, never a draft or partial match."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["capabilities"] = ["list_sessions", "resolve_session", "new_session", "prepare_composer",
                                "check_composer", "paste", "first_post_receipts"]
        manifest.write_text(json.dumps(spec))
        sent = self.paste(target="example-app", target_id=None)
        body = (folder / "composer").read_bytes()
        post = dict(id="chat-1", sha256=hashlib.sha256(body).hexdigest())
        for posts in ([], [dict(post, sha256=hashlib.sha256(body[:-1]).hexdigest())],
                      [post, dict(post, id="chat-2")]):
            (folder / "messages").write_text(json.dumps(posts))
            current = self.baton("current", "Codex", "--id", CODEX)
            self.assertNotIn(sent["token"], current["confirmedTokens"])
        (folder / "messages").write_text(json.dumps([post]))
        self.baton("watch-receipts")
        current = self.baton("current", "Codex", "--id", CODEX)
        self.assertIn("chat-1", [item["sessionId"] for item in current["options"] if item["kind"] == "linked"])

    def test_posted_handoff_allows_note_edits_but_rejects_modified_quotes(self):
        """A submitted first post can change the request while preserving the identified quotation."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["capabilities"] = ["list_sessions", "resolve_session", "new_session", "prepare_composer",
                                "check_composer", "paste", "first_post_receipts"]
        manifest.write_text(json.dumps(spec))
        sent = self.paste(target="example-app", target_id=None)
        edited = (folder / "composer").read_text().replace("please review", "revised request") + "\nextra"
        for text in (edited.replace("original answer", "changed"), edited):
            post = dict(id="chat-1", text=text, sha256=hashlib.sha256(text.encode()).hexdigest())
            (folder / "messages").write_text(json.dumps([post]))
            current = self.baton("current", "Codex", "--id", CODEX)
            linked = [item["sessionId"] for item in current["options"] if item["kind"] == "linked"]
            self.assertEqual("chat-1" in linked, text == edited)

    def test_latest_exchange_previews_but_forwards_only_a_complete_answer(self):
        """A visible exchange can return its completed reply without forwarding the prompt or claiming history."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["capabilities"] = ["list_sessions", "resolve_session", "latest_exchange"]
        manifest.write_text(json.dumps(spec))
        provider, sid = "example-app", "chat-1"
        route = self.route(provider, sid, "Codex", CODEX)
        args = ("paste", "--copy-only", provider, sid, "--route", route)
        prompt = packet("review", "prior conversation").replace("<reference_conversations>",
            '<reference_conversations handoff="01234567890123456789">')
        for state in ("partial", "complete"):
            (folder / "messages").write_text(json.dumps(dict(state=state, prompt=prompt, reply="response body")))
            view = self.mobile("preview", provider=provider, id=sid)
            self.assertEqual((view["userPrompt"], view["quotedBlocks"], view["assistantReply"]),
                             ("review", 1, "response body"))
            if state == "partial":
                self.baton(*args, "--scope", "latest", error=True)
        self.baton(*args, "--scope", "since", error=True)
        sent = self.baton(*args, "--scope", "latest", payload="read this")
        self.assertIn("response body", sent["body"])
        self.assertNotIn("prior conversation", sent["body"])
        self.assertNotIn("review", sent["body"])
        self.append(CODEX, "user", sent["body"])
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])
        (folder / "messages").write_text(json.dumps(dict(
            state="complete", prompt="different request", reply="response body")))
        repeated = self.baton(*args, "--scope", "latest", payload="read this")
        self.assertIn("response body", repeated["body"])
        self.assertNotIn("different request", repeated["body"])

    def test_external_missing_sessions_are_resolved_independently(self):
        """A missing session must not suppress resolution of another off-list member."""
        folder = self.external_adapter()
        for sid in ("gone-a", "gone-b"):
            self.seed_transfer("Codex", CODEX, "example-app", sid)
        (folder / "mode").write_text("removed")
        board = self.inventory("--baton")
        members = board["baton"]["groups"][0]["members"]
        self.assertEqual({m["id"]: m.get("availability") for m in members if m["provider"] == "example-app"},
                         {"gone-a": "missing", "gone-b": "missing"})

        self.seed_transfer("Codex", CODEX, "example-app", "chat-1")
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["capabilities"].remove("resolve_session")
        manifest.write_text(json.dumps(spec))
        (folder / "mode").write_text("archived")
        members = self.inventory("--baton")["baton"]["groups"][0]["members"]
        self.assertEqual({m["id"]: m.get("availability") for m in members if m["provider"] == "example-app"},
                         {"gone-a": "missing", "gone-b": "missing", "chat-1": "archived"})

    def test_external_paste_can_open_a_background_conversation(self):
        """An unavailable foreground probe does not prevent verified delivery to an explicit target."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["capabilities"].append("open_session")
        manifest.write_text(json.dumps(spec))
        (folder / "mode").write_text("background")
        route = self.route("Codex", CODEX, "example-app", "chat-1")
        draft = self.baton("paste", "Codex", CODEX, "--route", route, payload="review")
        self.assertIn("original answer", (folder / "composer").read_text())
        self.assertNotIn("body", draft)

    def test_external_unavailable_keeps_link_and_manual_delivery(self):
        """An unavailable linked recipient still permits a manual draft without losing the link."""
        folder = self.external_adapter()
        peer = ("example-app", "chat-1")
        self.seed_transfer("Codex", CODEX, *peer)
        route = self.route("Codex", CODEX, *peer)
        (folder / "adapter.py").write_text("raise SystemExit(3)")
        draft = self.baton("paste", "Codex", CODEX, "--route", route, payload="offline")
        self.assertIn("original answer", draft["body"])
        self.assertIn("exit", draft["detail"])
        shutil.copy(FIXTURES / "adapter.py", folder)
        (folder / "messages").write_text(json.dumps([dict(role="assistant", text="after recovery")]))
        history = self.baton("history", draft["pairId"])
        self.assertIn("after recovery", json.dumps(history))
        (folder / "manifest.json").write_text('{"protocolVersion":2}')
        self.assertEqual(self.baton("list")[0]["sessions"][peer[0]], peer[1])
        self.assertEqual(self.baton("copy", draft["token"])["body"], draft["body"])

    def test_inventory_death_reaps_blocked_adapter_tree(self):
        """Forced inventory shutdown also stops a blocked worker and its descendants."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        manifest.write_text(json.dumps(dict(json.loads(manifest.read_text()), worker=True)))
        (folder / "adapter.py").write_text("""
import os, subprocess, sys, time
from pathlib import Path
sys.stdin.readline()
child = subprocess.Popen(["/bin/sleep", "15"])
Path("tmp").write_text(f"{os.getpid()} {child.pid}")
Path("tmp").rename("ready")
time.sleep(15)
""")
        with subprocess.Popen(self.command("session_inventory.py", "--worker", "--provider", "example-app"),
                              stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, env=self.env) as proc:
            try:
                proc.stdin.write(b'{"id":1}\n')
                proc.stdin.flush()
                limit = time.monotonic() + 4
                while not (folder / "ready").exists():
                    self.assertLess(time.monotonic(), limit, "worker failed to start")
                    time.sleep(0.02)
            finally:
                proc.kill()
        limit = time.monotonic() + 2
        for pid in map(int, (folder / "ready").read_text().split()):
            while True:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                self.assertLess(time.monotonic(), limit, "orphaned worker or descendant")
                time.sleep(0.02)

    def test_bundled_adapter_timeout_isolated_and_reaped(self):
        """A hung subprocess tree cannot block other streamed columns or outlive the request."""
        folder = self.external_adapter(bundled=True)
        (folder / "mode").write_text("stuck")
        with subprocess.Popen(self.command("session_inventory.py", "--stream"), env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as process:
            first = json.loads(process.stdout.readline())
            self.assertNotEqual(first["provider"], "example-app")
            output, errors = process.communicate(timeout=8)
            self.assertEqual(process.returncode, 1, errors)
        snapshot = json.loads(output.splitlines()[-1])
        self.assertEqual(snapshot["Codex"]["sessions"][0]["id"], CODEX)
        self.assertIn("timeout", json.dumps(snapshot["example-app"]["diagnostics"]))
        pid = int((folder / "child").read_text())
        limit = time.monotonic() + 1
        while True:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            self.assertLess(time.monotonic(), limit, "adapter descendant still alive")
            time.sleep(0.02)

    def mobile(self, operation, **payload):
        response = subprocess.run([sys.executable, self.assets / "mobile.py", operation],
                                  env=self.env, text=True, input=json.dumps(payload),
                                  capture_output=True, check=True, timeout=15)
        return json.loads(response.stdout)

    def test_mobile_round_trip(self):
        """Mobile copies share receipt boundaries with the desktop without opening a Mac app."""
        (self.assets / "desktop").unlink()

        request = self.mobile
        source = dict(provider="Codex", id=CODEX)
        target = dict(provider="Claude", id=CLAUDE)
        routes = request("routes", **source)
        route = next(o["value"] for o in routes["options"] if o["sessionId"] == CLAUDE)
        first = request("transfer", **source, note="確認して", route=route)
        self.assertIn("original answer", first["body"])
        self.assertEqual(first["body"], request("pending", token=first["token"], action="copy")["body"])
        self.assertIn("error", request("pending", token=first["token"], action="restore"))
        self.append(CLAUDE, "user", first["body"])
        self.append(CLAUDE, "assistant", "レビューしました。")
        back = request("routes", **target)["default"]
        reply = request("transfer", **target, route=back, note="")
        self.assertIn("レビューしました。", reply["body"])
        self.assertNotIn("original answer", reply["body"])
        self.assertFalse((self.home / "composer").exists())

    def test_mobile_board_survives_a_stalled_adapter(self):
        """An unresponsive adapter must not time out the phone's whole board or the next Mac refresh."""
        folder = self.external_adapter()
        manifest = folder / "manifest.json"
        spec = json.loads(manifest.read_text())
        spec["timeoutMs"] = {"list_sessions": 30000}
        manifest.write_text(json.dumps(spec))
        (folder / "mode").write_text("stuck")
        with self.inventory_worker("--live", "--baton") as refresh:
            start = time.monotonic()
            board = refresh(mobile=True)
            self.assertLess(time.monotonic() - start, 20, "board missed the worker deadline")
            self.assertTrue(board["example-app"]["error"])
            self.assertEqual(board["Codex"]["sessions"][0]["id"], CODEX)
            (folder / "mode").write_text("ok")
            self.assertEqual(refresh()["example-app"]["sessions"][0]["id"], "chat-1")

    def test_mobile_combined_copy(self):
        """A multi-source preview is read-only and the same copy can be recovered after a lost response."""
        (self.assets / "desktop").unlink()
        self.append(AG, "user", "look again")
        self.append(AG, "assistant", "new review")
        route = self.route("Codex", CODEX, "Claude", CLAUDE)
        packet = dict(provider="Codex", id=CODEX, route=route, targetId=CLAUDE,
                      sources=[dict(provider="Codex", sessionId=CODEX, scope="since"),
                               dict(provider="Antigravity", sessionId=AG, scope="latest")])
        snapshot = self.mobile("packet", **packet, full=True)
        self.assertIn("original answer", snapshot["history"])
        self.assertIn("new review", snapshot["history"])
        self.assertNotIn("review result", snapshot["history"])
        self.assertFalse(self.baton("list"))
        self.append(CODEX, "assistant", "another update")
        self.assertIn("error", self.mobile("transfer", **packet, note="", version=snapshot["version"]))
        self.assertFalse(self.baton("list"))
        updated = self.mobile("packet", **packet, full=True)
        transfer = dict(**packet, note="check", requestId=str(UUID(int=8)), version=updated["version"])
        sent = self.mobile("transfer", **transfer)
        self.assertEqual(without_handoff(sent["body"]), "check\n\n" + without_handoff(updated["history"]))
        self.append(CODEX, "assistant", "arrived after the connection dropped")
        recovered = self.mobile("transfer", **transfer)
        self.assertEqual((sent["token"], sent["body"]), (recovered["token"], recovered["body"]))
        self.assertIn("error", self.mobile("transfer", **dict(transfer, note="different")))
        self.append(CLAUDE, "user", sent["body"])
        self.append(CLAUDE, "assistant", "received")
        self.mobile("routes", provider="Claude", id=CLAUDE)
        receipts = self.mobile("receipts", tokens=[sent["token"]])
        self.assertEqual(receipts["receipts"], [dict(token=sent["token"], provider="Claude", id=CLAUDE)])
        self.assertEqual(self.mobile("preview", provider="Claude", id=CLAUDE)["userPrompt"], "check")
        self.assertFalse((self.home / "composer").exists())

    def test_mobile_new_session_recovery(self):
        """A new slot can be retried, edited and bound without confirming an unrelated message."""
        (self.assets / "desktop").unlink()
        source = dict(provider="Codex", id=CODEX)
        new = self.route("Codex", CODEX, "Claude", None)
        initial = dict(**source, route=new, targetId=None)
        preview = self.mobile("packet", **initial, full=True)
        packet = dict(**initial, note="new", requestId=str(UUID(int=10)), version=preview["version"])
        sent = self.mobile("transfer", **packet)
        self.assertEqual(without_handoff(sent["body"]), "new\n\n" + without_handoff(preview["history"]))
        self.assertEqual(sent["token"], self.mobile("transfer", **packet)["token"])
        options = self.mobile("routes", **source)["options"]
        target = next(o for o in options if o.get("pending") and o["memberId"] == sent["memberId"])
        edit = dict(**source, route=target["value"], targetId=None,
                    note="edited", replace=sent["token"], requestId=str(UUID(int=11)))
        update = self.mobile("transfer", **edit)
        self.assertTrue(update["body"].startswith("edited"))
        self.assertIn("error", self.mobile("pending", action="copy", token=sent["token"]))
        bound = self.mobile("pending", action="bind", token=update["token"], provider="Claude", id=CLAUDE)
        self.assertFalse(bound["confirmed"])
        self.assertIn("error", self.mobile("transfer", **edit))
        self.assertIn("error", self.mobile("transfer", **source, route=target["value"], targetId=None, note=""))
        self.mobile("pending", token=update["token"], action="confirm")
        self.assertTrue(self.mobile("receipts", tokens=[update["token"]])["receipts"])
        self.mobile("pending", token=update["token"], action="delete-transfer")
        self.assertFalse(self.mobile("receipts", tokens=[update["token"]])["receipts"])

    def test_cli_round_trip_to_existing_chat(self):
        """An existing chat can receive a mobile packet and return only its reply."""
        (self.assets / "desktop").unlink()
        self.append(CODEX, "assistant", "実装しました。\n確認をお願いします。")
        first = self.cli("Design", "", "Existing", "", "")
        body = self.copied_text(first)
        self.assertEqual(body, self.cli("Design", "", "", "1", stdout=True))
        self.assertIn("実装しました。", body)
        self.assertEqual(body, self.copied_text(self.cli("Design", "", "", "1")))
        self.append(CLAUDE, "user", body)
        self.append(CLAUDE, "assistant", "レビューしました。")
        reply = self.cli("Existing", "", "", "", stdout=True)
        self.assertIn("レビューしました。", reply)
        self.assertNotIn("実装しました。", reply)
        self.assertFalse((self.home / "composer").exists())

    def test_copy_only_reuses_draft_and_reports_receipt_without_opening_desktop(self):
        """The paste CLI can prepare, repeat and recognize a transfer with no desktop helper."""
        (self.assets / "desktop").unlink()
        route = self.route("Codex", CODEX, "Claude", CLAUDE)
        args = ("paste", "--copy-only", "Codex", CODEX, "--route")
        first = self.baton(*args, route, payload="確認して")
        linked = self.route("Codex", CODEX, "Claude", CLAUDE)
        retry = self.baton(*args, linked, payload="確認して")
        self.assertEqual((retry["token"], retry["body"]), (first["token"], first["body"]))
        self.append(CLAUDE, "user", first["body"])
        self.assertTrue(self.baton(*args, linked, payload="確認して")["confirmed"])

    def test_cli_new_chat_and_pending_actions(self):
        """A mobile new-chat draft supports discard, manual checkpoint and later binding."""
        (self.assets / "desktop").unlink()
        answers = ("Design", "", "新規  [Claude]", "", "確認して")
        self.cli(*answers)
        self.cli("Design", "", "", "3")
        body = self.copied_text(self.cli(*answers))
        self.cli("Design", "", "", "2")
        self.append(CLAUDE, "user", body)
        self.append(CLAUDE, "assistant", "確認できました")
        self.assertIn("確認できました", self.cli("Existing", "", "", "", stdout=True))
        self.assertFalse((self.home / "composer").exists())

    def test_cli_replaces_pending_draft_with_latest_reply(self):
        original = self.cli("Design", "", "新規  [Claude]", "", "old note", stdout=True)
        cancelled = subprocess.run(self.command("cli.py"), env=self.env, capture_output=True,
                                   input="Design\n\n\n破棄して新しく\n\n", text=True, timeout=10)
        self.assertNotEqual(cancelled.returncode, 0)
        self.assertEqual(original, self.cli("Design", "", "", "1", stdout=True))
        self.append(CODEX, "user", "one more question")
        self.append(CODEX, "assistant", "new reply")
        body = self.cli("Design", "", "", "破棄して新しく", "", "new note",
                        flags=("--latest",), stdout=True)
        self.assertIn("new note", body)
        self.assertIn("new reply", body)
        self.assertNotIn("original answer", body)
        self.assertEqual(body, self.cli("Design", "", "", "1", stdout=True))
        self.cli("Design", "", "", "3")
        self.assertEqual([], self.baton("list"))

    def test_cli_manually_binds_after_marking_a_draft(self):
        self.cli("Design", "", "新規  [Claude]", "", "確認して")
        self.cli("Design", "", "", "2")
        self.cli("Design", "", "", "貼り付けた会話と", "", "Existing", "")
        linked = self.baton("list")[0]["sessions"]
        self.assertEqual(linked["Claude"], CLAUDE)

    def test_cli_can_select_older_linked_and_unlinked_sources(self):
        self.seed_transfer("Claude", CLAUDE, "Codex", CODEX)
        self.add_claude(SECOND, "Older unlinked")
        for n in range(10, 42):
            self.add_claude("local_" + str(UUID(int=n)), f"Recent {n}")
        self.append(CLAUDE, "assistant", "linked reply")
        self.append(SECOND, "assistant", "unlinked reply")
        self.assertIn("linked reply", self.cli("Existing", "", "", "", stdout=True))
        self.assertIn("unlinked reply", self.cli("Older unlinked", "", "新規  [Claude]", "", "",
                                                flags=("--all",), stdout=True))

    def test_cli_large_clipboard_packet_can_be_recovered_in_full(self):
        reply = "長文" * 12000
        self.append(CODEX, "assistant", reply)
        proc = subprocess.run(self.command("cli.py"), env=self.env, capture_output=True,
                              input="Design\n\nExisting\n\n\n", text=True, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--stdout", proc.stderr)
        body = self.copied_text(proc.stdout)
        self.assertIn(reply, body)
        self.assertEqual(body, self.cli("Design", "", "", "1", stdout=True))

    def test_recopy_wakes_receipt_watcher(self):
        """Copying an old draft again promptly detects its post during backoff."""
        route = self.route("Codex", CODEX, "Claude", None)
        draft = self.baton("paste", "--copy-only", "Codex", CODEX, "--route", route, payload="確認して")
        with subprocess.Popen(self.command("baton.py", "watch-receipts"), env=self.env,
                              stdout=subprocess.DEVNULL) as worker:
            try:
                time.sleep(9)  # The 1, 2 and 4 second retry intervals have elapsed.
                copied = self.baton("copy", draft["token"])["body"]
                self.assertEqual(copied, draft["body"])
                self.append(CLAUDE, "user", copied)
                self.assertEqual(worker.wait(timeout=4), 0)
                self.assertEqual(self.baton("list")[0]["sessions"]["Claude"], CLAUDE)
            finally:
                worker.kill()

    def test_board_resumes_receipt_for_old_cli_draft(self):
        """A board refresh recovers an interrupted watcher even after the old deadline."""
        body = self.cli("Design", "", "新規  [Claude]", "", "確認して", stdout=True)
        db_path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        with closing(sqlite3.connect(db_path)) as db:
            with db:
                db.execute("UPDATE drafts SET created_ms=created_ms-240000")
            self.append(CLAUDE, "user", body)
            board = subprocess.run([sys.executable, "-B", str(self.assets / "session_inventory.py"),
                                    "--provider", "Claude", "--baton"], env=self.env,
                                   capture_output=True, text=True, timeout=10)
            self.assertEqual(board.returncode, 0, board.stderr or board.stdout)
            deadline = time.monotonic() + 5
            while db.execute("SELECT receipt_status FROM sends").fetchone()[0] != "confirmed":
                self.assertLess(time.monotonic(), deadline, "board did not resume receipt discovery")
                time.sleep(0.05)
        self.assertEqual(self.baton("list")[0]["sessions"]["Claude"], CLAUDE)

    def test_ambiguous_and_discarded_receipts_stay_unbound(self):
        """Two matching chats cannot claim a draft, and discarding it ends discovery."""
        body = self.cli("Design", "", "新規  [Claude]", "", "確認して", stdout=True)
        self.add_claude(SECOND, "Second")
        self.append(CLAUDE, "user", body)
        self.append(SECOND, "user", body)
        row, = self.baton("list")
        self.assertFalse(row["transfers"][0]["confirmed"])
        self.cli("Design", "", "", "3")
        self.logs[SECOND].write_text("")
        self.baton("watch-receipts")
        self.assertEqual([], self.baton("list"))

    def test_slow_discovery_allows_board_and_parallel_transfer(self):
        """While a candidate log stalls, the board and a different sender can finish."""
        route = self.route("Antigravity", AG, "Codex", None)
        self.cli("Design", "", "新規  [Claude]", "", "確認して", stdout=True)
        log = self.logs[CLAUDE]
        log.unlink()
        os.mkfifo(log)
        with subprocess.Popen(self.command("baton.py", "watch-receipts"), env=self.env,
                              stdout=subprocess.DEVNULL) as worker:
            try:
                deadline = time.monotonic() + 5
                while True:
                    try:
                        fd = os.open(log, os.O_WRONLY | os.O_NONBLOCK)
                        break
                    except OSError as error:
                        if error.errno != errno.ENXIO or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.01)
                with os.fdopen(fd, "wb"):
                    board = self.inventory("--baton", "--provider", "Antigravity")
                    self.assertIn("groups", board["baton"])
                    result = self.baton("paste", "--copy-only", "Antigravity", AG,
                                        "--route", route, payload="parallel")
                    self.assertIn("review result", result["body"])
            finally:
                worker.kill()

    def test_cli_recognizes_new_destination_before_source_selection(self):
        """Opening the source picker links a newly created chat that received the copied text."""
        body = self.cli("Design", "", "新規  [Claude]", "", "確認して", stdout=True)
        self.append(CLAUDE, "user", body)
        self.append(CLAUDE, "assistant", "確認できました")
        picker = subprocess.run(self.command("cli.py"), input="", env=self.env,
                                capture_output=True, text=True, timeout=10)
        self.assertIn("Existing  ↔ Codex", picker.stderr)
        self.assertIn("Design  ↔ Claude", picker.stderr)

    def route(self, provider, sid, target, target_id):
        choices = self.baton("current", provider, "--id", sid)["options"]
        return next(item["value"] for item in choices if item["provider"] == target
                    and item["sessionId"] == target_id and (target_id or item["kind"] == "new"))

    def paste(self, provider="Codex", sid=CODEX, target="Claude", target_id=CLAUDE, note="please review", scope="since"):
        if target_id:
            self.focus(target, target_id)
        route = self.route(provider, sid, target, target_id)
        return self.baton("paste", provider, sid, "--route", route, "--scope", scope, payload=note)

    def body(self):
        return (self.home / "composer").read_text()

    def save(self, previous=None, revision="r1"):
        route = self.route("Codex", CODEX, "Claude", CLAUDE)
        draft = dict(note="please review", scope="since", provider="Claude", routes={"Claude": route}, revision=revision)
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous=previous, draft=draft))

    def draft(self):
        return self.baton("form-current", "Codex", "--id", CODEX)["draft"]

    def send_form(self):
        return self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision="r1"))

    def test_form_copy_keeps_a_trackable_draft_without_pasting(self):
        """Manual transfer from the board leaves the recipient untouched until the user pastes."""
        self.save()
        result = self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision="r1", copyOnly=True))
        self.assertIn("original answer", result["body"])
        self.assertFalse((self.home / "composer").exists())
        self.assertIsNotNone(self.draft())
        self.append(CLAUDE, "user", result["body"])
        self.assertIsNone(self.draft())

    def test_only_a_user_receipt_clears_the_submitted_form(self):
        self.save()
        self.send_form()
        self.assertIn("original answer", self.body())
        self.append(CLAUDE, "assistant", self.body())
        self.assertIsNotNone(self.draft())
        self.append(CLAUDE, "user", self.body())
        self.assertIsNone(self.draft())
        self.assertEqual(self.baton("current", "Claude", "--id", CLAUDE)["title"], "Existing")

    def test_delayed_receipt_preserves_newer_edits(self):
        self.save()
        self.send_form()
        self.save(previous="r1", revision="r2")
        self.append(CLAUDE, "user", self.body())
        draft = self.draft()
        self.assertIsNotNone(draft)
        self.assertEqual(draft["revision"], "r2")
        self.baton("form-clear", "Codex", "--id", CODEX, payload=dict(revision="r1"), error=True)
        draft = self.draft()
        self.assertIsNotNone(draft)
        self.assertEqual(draft["revision"], "r2")

    def test_form_candidate_failure_keeps_the_other_provider_results_in_order(self):
        # Exercise the real streaming CLI; all three providers must reach their read
        # before one fails. The available destinations must match the ordinary CLI.
        self.add_claude(SECOND, "Alternative")
        args = ("form-current", "Codex", "--id", CODEX)
        expected = self.baton(*args)["source"]["options"]
        self.env["TEST_RECENT"] = "fail"
        proc = subprocess.run(self.command("baton.py", *args, "--stream-primary"), env=self.env,
                              capture_output=True, text=True, timeout=10, check=True)
        self.assertTrue((self.home / "recent-Antigravity").exists())
        primary, final = map(json.loads, proc.stdout.splitlines())
        self.assertTrue(primary["source"]["options"])
        self.assertEqual(final["source"]["options"], [
            item for item in expected if item["kind"] != "recent" or item["provider"] != "Antigravity"
        ])

    def test_unresponsive_candidate_provider_cannot_hold_the_other_columns_open(self):
        self.add_claude(SECOND, "Available destination")
        self.env["TEST_RECENT"] = "stall"
        # The form must finish even when the adapter timeout exceeds its own deadline.
        manifest = self.home / "adapters/Antigravity/manifest.json"
        spec = json.loads(manifest.read_text())
        spec["timeoutMs"]["recent_sessions"] = 60000
        manifest.write_text(json.dumps(spec))
        cmd = self.command("baton.py", "form-current", "Codex", "--id", CODEX, "--stream-primary")
        proc = subprocess.run(cmd, env=self.env, capture_output=True, text=True, check=True, timeout=22)
        self.assertTrue((self.home / "recent-Antigravity").exists())
        primary, final = map(json.loads, proc.stdout.splitlines())
        self.assertTrue(primary["source"]["options"])
        recents = [o["sessionId"] for o in final["source"]["options"] if o["kind"] == "recent"]
        self.assertIn(SECOND, recents)
        self.assertNotIn(AG, recents)

    def test_stream_primary_form_includes_the_active_saved_unlinked_destination(self):
        self.add_claude(SECOND, "Saved target")
        options = self.baton("form-current", "Codex", "--id", CODEX)["source"]["options"]
        saved_route = next(item["value"] for item in options if item["kind"] == "recent" and item["sessionId"] == SECOND)
        inactive_route = next(item["value"] for item in options if item["kind"] == "recent" and item["sessionId"] == AG)
        draft = dict(note="resume draft", scope="since", provider="Claude",
                     routes={"Claude": saved_route, "Antigravity": inactive_route}, revision="r1")
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous=None, draft=draft))

        proc = subprocess.run(self.command("baton.py", "form-current", "Codex", "--id", CODEX, "--stream-primary"),
                              env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        primary, final = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([item["sessionId"] for item in primary["source"]["options"] if item["kind"] == "recent"], [SECOND])
        claude_recents = [item["sessionId"] for item in final["source"]["options"]
                          if item["kind"] == "recent" and item["provider"] == "Claude"]
        self.assertEqual(len(claude_recents), 2)
        self.assertCountEqual(claude_recents, [CLAUDE, SECOND])
        self.assertEqual([item["sessionId"] for item in final["source"]["options"]
                          if item["kind"] == "recent" and item["provider"] == "Antigravity"], [AG])

    def test_round_trip_removes_the_quote_only_for_its_author(self):
        self.paste("Antigravity", AG, note="earlier draft")
        self.paste("Antigravity", AG)
        self.append(CLAUDE, "user", self.body() + "\nadditional request")
        self.append(CLAUDE, "assistant", "response")
        self.paste("Claude", CLAUDE, "Antigravity", AG)
        self.assertNotIn("review result", self.body())
        for text in ("additional request", "response"):
            self.assertIn(text, self.body())
        self.add_claude(SECOND, "Observer")
        self.paste("Claude", CLAUDE, "Claude", SECOND)
        self.assertEqual(without_handoff(self.body()), packet("please review",
            conversation("Antigravity", AG, "<assistant>review result</assistant>"),
            conversation("Claude", CLAUDE, "<user>\n\nplease review\nadditional request\n\n</user>",
                         "<assistant>response</assistant>")))

    def test_round_trip_history_reaches_new_participant_in_conversation_order(self):
        self.paste("Antigravity", AG, note="Claude, review this")
        self.append(CLAUDE, "user", self.body())
        self.append(CLAUDE, "assistant", "review findings")
        self.paste("Claude", CLAUDE, "Antigravity", AG, note="revise the answer")
        self.append(AG, "user", self.body())
        self.append(AG, "assistant", "revised answer")
        self.paste("Antigravity", AG, target_id=None, note="what do you think?")
        self.assertEqual(without_handoff(self.body()), packet("what do you think?",
            conversation("Antigravity", AG, "<assistant>review result</assistant>"),
            conversation("Claude", CLAUDE, "<user>Claude, review this</user>", "<assistant>review findings</assistant>"),
            conversation("Antigravity", AG, "<user>revise the answer</user>", "<assistant>revised answer</assistant>")))

    def deliver(self, provider, sid, target, target_id, note, answer):
        self.paste(provider, sid, target, target_id, note)
        self.append(target_id, "user", self.body())
        self.append(target_id, "assistant", answer)

    def test_jev_key_alone_does_not_authorize_sending_dialogues(self):
        with self.jev_endpoint() as (port, states):
            result = self.observe("Codex", CODEX, port, consent=False)
            self.assertIsNone(result)
            self.assertFalse(states)

    def observe(self, provider, sid, port, *, stream=False, consent=True):
        if consent:
            state = self.home / "Library/Application Support/Agent Baton"
            state.mkdir(parents=True, exist_ok=True)
            (state / "jev.enabled").write_bytes(b"1")
        args = ["--stream"] if stream else []
        run = subprocess.run(self.command("tendencies.py", *args, provider, sid), capture_output=True,
                             text=True, timeout=10, check=True,
                             env=dict(self.env, TYPESAFE_API_KEY="fixture", TEST_JEV_PORT=str(port)))
        if stream:
            return [json.loads(line) for line in run.stdout.splitlines()]
        return json.loads(run.stdout)

    @contextmanager
    def jev_endpoint(self, replies=None):
        states = []

        class Jev(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                if self.path != "/v1/systemone" or self.headers["Authorization"] != "Bearer fixture":
                    self.send_error(403)
                    return
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                states.append(data["state"])
                answers = {}
                dialogue, work, focus = (replies or {}).get(data["state"].get("reply"), ("整理", "なし", 0.8))
                for name, q in data["questions"].items():
                    if q["type"] == "score" and isinstance(q["criteria"], list):
                        answers[name] = {"score": 3.0}
                    elif q["type"] == "choice":
                        choice = {"dialogue": dialogue, "work": work}[name]
                        if choice in q["criteria"]:
                            answers[name] = {"choice": choice}
                    elif q["type"] == "noul":
                        answers[name] = {"noul": focus if name == "focus" else 0.8}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"answers": answers}).encode())

        with HTTPServer(("127.0.0.1", 0), Jev) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                yield server.server_port, states
            finally:
                server.shutdown()
                worker.join()

    def test_observation_preserves_both_actions_and_distinguishes_status_from_unknown(self):
        """Each reply shows its main contribution, with a secondary action only for substantive work."""
        cases = [
            ("問題を再現し、設計に異議を提示", "反論", "検証", .9, "反論", "検証"),
            ("修正し一部は現状維持", "正当化", "反映", .5, "反映", "正当化"),
            ("前回の状態と次の案", "提案", "報告", .1, "提案", None),
            ("待機を再設定", "なし", "実行", .9, "実行", None),
            ("結果待ち", "なし", "報告", .5, "報告", None),
            ("…", "なし", "なし", .5, "その他", None),
        ]
        with self.jev_endpoint({r: (d, w, f) for r, d, w, f, _, _ in cases}) as (port, _):
            for batch in (cases[:4], cases[4:]):
                for reply, *_ in batch:
                    self.append(CODEX, "user", "状況は？")
                    self.append(CODEX, "assistant", reply)
                result = self.observe("Codex", CODEX, port)
                turns = result["lanes"][0]["turns"][-len(batch):]
                self.assertEqual([(t["action"], t.get("secondary")) for t in turns],
                                 [(a, b) for *_, a, b in batch])

    def test_observation_shows_all_replies_but_scores_only_recent_transfers(self):
        """The shared timeline keeps early handoffs and independent replies across the four-packet window."""
        for n in range(6):
            self.append(CODEX, "user", "continue")
            self.append(CODEX, "assistant", f"idea {n}")
            self.deliver("Codex", CODEX, "Claude", CLAUDE, "", f"review {n}")
            # A continuation without another user message still belongs to the sent turn.
            self.append(CODEX, "assistant", f"follow-up {n}")
        self.inventory("--baton")
        with self.jev_endpoint() as (port, states):
            initial, *updates, result = self.observe("Codex", CODEX, port, stream=True)
        slots = [t["slot"] for lane in initial["lanes"] for t in lane["turns"]]
        self.assertEqual(sorted(slots), list(range(len(slots))))
        self.assertTrue(any("turns" in patch for patch in updates))
        self.assertTrue(all("lanes" not in patch for patch in updates))
        ideas, reviews = [lane["turns"] for lane in result["lanes"]]
        self.assertEqual(len(reviews), 6)
        self.assertTrue(all(t["action"] for t in ideas + reviews))
        for idea, review in zip(ideas[-6:], reviews):
            self.assertEqual(review["fromSlots"], [idea["slot"]])
            self.assertLess(idea["slot"], review["slot"])
        events = next(s["handoffs"] for s in states if "handoffs" in s)
        self.assertEqual([e["reply"] for e in events], [f"review {n}" for n in range(2, 6)])

    def test_observation_uses_only_answered_handoffs_and_preserves_human_input(self):
        """The inspector distinguishes replies from forwarded text, drafts and unrelated activity."""
        self.deliver("Codex", CODEX, "Claude", CLAUDE, "", "second idea")
        response = self.baton("paste", "--copy-only", "Claude", CLAUDE, "--route",
                              self.route("Claude", CLAUDE, "Codex", CODEX), payload="compare both")
        self.append(CODEX, "user", response["body"])
        self.append(CODEX, "assistant", "comparison")
        self.paste("Codex", CODEX, "Antigravity", AG, "private draft")
        self.append(CLAUDE, "user", "other work")
        self.append(CLAUDE, "assistant", "unrelated answer")
        self.append(CODEX, "user", "waiting for this")
        self.inventory("--baton")
        with self.jev_endpoint() as (port, states):
            result = self.observe("Codex", CODEX, port)
        self.assertNotIn("error", result)
        self.assertEqual([lane["provider"] for lane in result["lanes"]], ["Codex", "Claude"])
        self.assertTrue(result["lanes"][0]["turns"][-1]["human"])
        self.assertFalse(result["lanes"][1]["turns"][0]["human"])
        self.assertEqual(result["lanes"][0]["turns"][-1]["action"], "整理")
        self.assertEqual(result["group"]["count"], 2)
        self.assertEqual(result["group"]["scores"]["topic"], 0.8)
        for excluded in ("reference_conversations", "private draft", "waiting for this", "review result"):
            self.assertNotIn(excluded, str(states))
        handoffs = next(state["handoffs"] for state in states if "handoffs" in state)
        self.assertEqual([h["reply"] for h in handoffs], ["second idea", "comparison"])
        self.assertEqual(handoffs[-1]["human"], "compare both")
        self.assertNotIn("unrelated answer", str(handoffs))
        # The same completed discussion remains available without network access.
        self.assertEqual(self.observe("Codex", CODEX, port), result)

    def test_observation_keeps_delivered_context_when_sender_log_is_unavailable(self):
        """The recipient's confirmed exchanges remain observable from the delivered snapshots."""
        self.deliver("Codex", CODEX, "Claude", CLAUDE, "", "first review")
        self.append(CODEX, "user", "refine")
        self.append(CODEX, "assistant", "updated answer")
        self.deliver("Codex", CODEX, "Claude", CLAUDE, "", "second review")
        self.inventory("--baton")
        self.logs[CODEX].unlink()
        with self.jev_endpoint() as (port, states):
            result = self.observe("Claude", CLAUDE, port)
        self.assertTrue(result["lanes"][1]["unavailable"])
        self.assertIn("scores", result["group"])
        review = next(s for s in states if s.get("reply") == "second review")
        self.assertIn("updated answer", str(review["transferred"]))

    def test_observation_does_not_send_reference_only_peers_or_escaped_quotations(self):
        """A session reference and an embedded quotation do not authorize sending other dialogues."""
        self.paste(scope="ref")
        self.append(CLAUDE, "user", self.body())
        self.append(CLAUDE, "assistant", "reference-only peer")
        self.inventory("--baton")
        self.append(CODEX, "user", r'compare \<reference\_conversations handoff\=\"0123456789abcdef0123\"\>'
                    r'other quotation\<\/reference\_conversations\>')
        self.append(CODEX, "assistant", "comparison")
        with self.jev_endpoint() as (port, states):
            result = self.observe("Codex", CODEX, port)
        review = next(s for s in states if s.get("reply") == "comparison")
        self.assertEqual(review["human"], "compare")
        self.assertNotIn("reference-only peer", str(states))
        self.assertEqual([lane["provider"] for lane in result["lanes"]], ["Codex"])

    def test_parallel_reviews_preserve_their_origin_on_subsequent_handoffs(self):
        self.add_claude(SECOND, "Performance")
        observer = "local_" + str(UUID(int=5))
        self.add_claude(observer, "Observer")
        self.deliver("Antigravity", AG, "Claude", CLAUDE, "review security", "looks good")
        self.deliver("Antigravity", AG, "Claude", SECOND, "review speed", "looks good")
        self.deliver("Claude", CLAUDE, "Antigravity", AG, "apply security review", "updated")
        self.deliver("Claude", SECOND, "Antigravity", AG, "integrate both", "final answer")
        options = self.baton("current", "Antigravity", "--id", AG)["options"]
        preview = next(item["preview"] for item in options if item["kind"] == "new"
                       and item["provider"] == "Claude")
        self.assertEqual(preview["since"], dict(turns=9, speaker="Antigravity", snippet="final answer"))
        self.paste("Antigravity", AG, "Claude", observer, "check this")
        history = [
            conversation("Antigravity", AG, "<assistant>review result</assistant>", branch=' index="1"'),
            conversation("Claude", CLAUDE, "<user>review security</user>", "<assistant>looks good</assistant>", branch=' index="2" parents="1"'),
            conversation("Antigravity", AG, "<user>apply security review</user>", "<assistant>updated</assistant>", branch=' index="3" parents="2"'),
            conversation("Claude", SECOND, "<user>review speed</user>", "<assistant>looks good</assistant>", branch=' index="4" parents="1"'),
            conversation("Antigravity", AG, "<user>integrate both</user>", "<assistant>final answer</assistant>", branch=' index="5" parents="3 4"'),
        ]
        self.assertEqual(without_handoff(self.body()), packet("check this", *history))

        self.append(observer, "user", self.body().replace("check this", "edited request", 1))
        self.append(observer, "assistant", "verified")
        self.paste("Claude", observer, target_id=None, note="next")
        self.assertEqual(without_handoff(self.body()), packet("next", *history,
            conversation("Claude", observer, "<user>edited request</user>", "<assistant>verified</assistant>",
                         branch=' index="6" parents="5"')))

    def test_two_successive_reviews_are_one_linear_conversation(self):
        self.add_claude(SECOND, "Performance")
        self.deliver("Antigravity", AG, "Claude", CLAUDE, "review security", "security findings")
        self.deliver("Claude", CLAUDE, "Antigravity", AG, "apply findings", "updated")
        self.deliver("Antigravity", AG, "Claude", SECOND, "review update", "speed findings")
        self.deliver("Claude", SECOND, "Antigravity", AG, "apply speed findings", "final answer")
        self.paste("Antigravity", AG, target_id=None, note="check this")
        self.assertEqual(without_handoff(self.body()), packet("check this",
            conversation("Antigravity", AG, "<assistant>review result</assistant>"),
            conversation("Claude", CLAUDE, "<user>review security</user>", "<assistant>security findings</assistant>"),
            conversation("Antigravity", AG, "<user>apply findings</user>", "<assistant>updated</assistant>"),
            conversation("Claude", SECOND, "<user>review update</user>", "<assistant>speed findings</assistant>"),
            conversation("Antigravity", AG, "<user>apply speed findings</user>", "<assistant>final answer</assistant>")))

    def test_independent_inputs_and_a_shared_origin_merge_without_repeating_history(self):
        # Codex's answer travels both directly to Antigravity and via Claude.
        self.deliver("Codex", CODEX, "Claude", CLAUDE, "review separately", "findings")
        self.deliver("Codex", CODEX, "Antigravity", AG, "combine with your research", "combined")
        self.deliver("Claude", CLAUDE, "Antigravity", AG, "include review", "complete")
        self.paste("Antigravity", AG, target_id=None, note="check")
        body = self.body()
        self.assertEqual(body.count("original answer"), 1)
        self.assertEqual(len(re.findall(r'parents="\d+ \d+"', body)), 2)
        for turn in ("<assistant>review result</assistant>", "<assistant>original answer</assistant>",
                     "<user>review separately</user>", "<assistant>findings</assistant>", "<assistant>complete</assistant>"):
            self.assertIn(turn, body)

        self.paste("Antigravity", AG, target_id=CLAUDE, note="last reply", scope="latest")
        self.assertEqual(without_handoff(self.body()), packet("last reply", conversation("Antigravity", AG, "<assistant>complete</assistant>")))

    def test_shared_quote_stays_omitted_on_return_and_incremental_handoffs(self):
        self.add_claude(SECOND, "Observer")
        self.deliver("Antigravity", AG, "Claude", CLAUDE, "investigate", "findings")
        self.deliver("Antigravity", AG, "Claude", SECOND, "read original", "initial response")
        self.deliver("Claude", CLAUDE, "Claude", SECOND, "compare", "combined response")
        self.paste("Claude", SECOND, "Antigravity", AG, "apply")
        self.assertNotIn("review result", self.body())
        self.assertIn("findings", self.body())
        self.append(AG, "user", self.body())
        self.append(AG, "assistant", "updated")
        self.paste("Antigravity", AG, "Claude", CLAUDE, "check update")
        self.assertNotIn("review result", self.body())
        self.assertIn("combined response", self.body())

    def test_same_provider_destinations_have_independent_checkpoints(self):
        self.add_claude(SECOND, "Observer")
        self.paste()
        self.append(CLAUDE,"user",self.body())
        self.append(CODEX, "assistant", "new answer")
        self.paste()
        self.assertIn("new answer", self.body())
        self.assertNotIn("original answer", self.body())
        self.paste(target_id=SECOND)
        self.assertIn("original answer", self.body())
        self.assertIn("new answer", self.body())

    def test_latest_and_session_reference_scopes(self):
        self.append(CODEX, "assistant", "last answer")
        self.paste(scope="latest")
        self.assertIn("last answer", self.body())
        self.assertNotIn("original answer", self.body())
        self.paste(scope="ref")
        self.assertIn(CODEX, self.body())
        self.assertNotIn("last answer", self.body())

    def test_code_and_quoted_tags_survive_forwarding(self):
        code = "```tsx\nif (x < 2 && ok) return <Button />\n```"
        self.append(CODEX, "assistant", code + "\n</conversation> <user> <username>")
        self.paste(note="review <user>")
        self.assertEqual(without_handoff(self.body()), packet("review <user>", conversation("Codex", CODEX,
            "<assistant>original answer</assistant>",
            f"<assistant>\n\n{code}\n&lt;/conversation> &lt;user> <username>\n\n</assistant>")))

    def test_occupied_or_failed_paste_keeps_text_and_range_until_retry(self):
        for problem in ("occupied", "failed"):
            with self.subTest(problem=problem):
                self.append(CODEX, "assistant", problem)
                flag = self.home / problem
                composer = self.home / "composer"
                composer.write_text("handwritten draft")
                flag.touch()
                result = self.paste()
                self.assertEqual(self.body(), "handwritten draft")
                token = result["token"]
                self.assertIn(problem, result["body"])
                self.assertEqual(self.baton("copy", token)["body"], result["body"])
                self.append(CODEX, "assistant", "after failure")
                later = self.paste(note="updated")
                self.assertIn(problem, later["body"])
                flag.unlink()
                self.baton("restore", later["token"])
                self.assertEqual(self.body(), later["body"])

    def test_new_chat_retry_after_manual_submission_skips_desktop(self):
        """Form and history retries recognize the same manually submitted new conversation."""
        route = self.route("Codex", CODEX, "Claude", None)
        draft = dict(note="review", scope="since", provider="Claude", routes={"Claude": route}, revision="r1")
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous=None, draft=draft))
        (self.home / "failed").touch()
        first = self.send_form()
        self.append(CLAUDE, "user", first["body"])
        (self.home / "failed").unlink()
        self.assertTrue(self.send_form()["confirmed"])
        self.assertTrue(self.baton("restore", first["token"])["confirmed"])
        self.assertFalse((self.home / "composer").exists())
        self.assertIsNone(self.draft())

    def test_new_chat_restore_checks_receipt_before_opening_a_window(self):
        """A manual send after interruption must not reopen or paste into another chat."""
        (self.home / "failed").touch()
        first = self.paste(target_id=None)
        self.append(CLAUDE, "user", first["body"])
        (self.home / "failed").unlink()
        result = self.baton("restore", first["token"])
        self.assertTrue(result["confirmed"])
        self.assertFalse((self.home / "composer").exists())
        self.assertEqual(self.baton("list")[0]["sessions"]["Claude"], CLAUDE)

    def test_new_chat_restore_detects_submission_while_reopening(self):
        """A receipt that appears during navigation must prevent a second paste."""
        (self.home / "failed").touch()
        first = self.paste(target_id=None)
        (self.home / "failed").unlink()
        (self.home / "submit-on-reopen.json").write_text(json.dumps(
            dict(path=str(self.logs[CLAUDE]), body=first["body"])))
        result = self.baton("restore", first["token"])
        self.assertTrue(result["confirmed"])
        self.assertFalse((self.home / "composer").exists())

    def submit_during_verify(self, *ids):
        (self.home / "submit-during-verify.json").write_text(json.dumps([str(self.logs[s]) for s in ids]))

    def test_manual_submission_before_editor_verification_completes_form_without_copy(self):
        """A logged submission closes the draft without returning a second copy for recovery."""
        self.save()
        self.submit_during_verify(CLAUDE)
        result = self.send_form()
        self.assertTrue(result["confirmed"])
        self.assertNotIn("body", result)
        self.assertIsNone(self.draft())
        self.assertEqual(self.inventory("--provider", "Claude")["Claude"]["diagnostics"], [])
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])

    def test_new_chat_submission_during_verification_needs_one_unique_receipt(self):
        """An unbound paste can only complete on one unambiguous handoff."""
        self.add_claude(SECOND, "Other")
        self.submit_during_verify(CLAUDE, SECOND)
        pending = self.paste(target_id=None)
        self.assertIn("original answer", pending["body"])
        self.assertFalse(pending.get("confirmed"))
        self.assertTrue(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])

    def test_new_chat_submitted_during_verification_binds_without_recovery(self):
        """A unique logged handoff identifies the newly submitted chat before manual fallback."""
        self.submit_during_verify(CLAUDE)
        result = self.paste(target_id=None)
        self.assertTrue(result["confirmed"])
        self.assertNotIn("body", result)
        self.assertEqual(self.baton("list")[0]["sessions"]["Claude"], CLAUDE)

    def test_codex_submission_during_verification_confirms_without_recovery(self):
        """A Codex user event can confirm the handoff even after the editor disappears."""
        self.codex_screen(["selected chat"])
        self.submit_during_verify(CODEX)
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertTrue(result["confirmed"])
        self.assertNotIn("body", result)

    def test_cleared_codex_editor_without_submission_keeps_recoverable_draft(self):
        """An empty editor cannot establish receipt without a matching post."""
        self.codex_screen(["selected chat"])
        self.submit_during_verify()
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertIn("review result", result["body"])
        self.assertEqual(self.baton("copy", result["token"])["body"], result["body"])
        self.append(CODEX, "user", result["body"])
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])

    def test_window_change_preserves_clipboard_and_attempt_history_survives_recovery(self):
        """A focus interruption leaves a recoverable draft and a content-free record after success."""
        self.codex_screen(["selected chat"])
        changed = self.home / "window-changed"
        changed.touch()
        result = self.paste("Antigravity", AG, "Codex", CODEX, "private request")
        self.assertTrue(result["preserveClipboard"])
        self.assertIn("private request", self.baton("copy", result["token"])["body"])
        changed.unlink()
        self.baton("restore", result["token"])
        self.assertEqual(self.body(), result["body"])
        history = (self.home / "Library/Application Support/Agent Baton/paste-attempts.jsonl").read_text()
        attempts = [json.loads(line) for line in history.splitlines()]
        self.assertEqual([row["result"] for row in attempts], ["interrupted", "verified"])
        self.assertTrue(any(op.get("stage") == "focus" and op.get("dispatched") is False
                            for op in attempts[0]["operations"]))
        for private in ("private request", "review result", CODEX, AG, "Design", str(self.home)):
            self.assertNotIn(private, history)

    def test_codex_redraw_before_paste_recovers_only_for_the_selected_chat(self):
        """After a redraw Baton pastes into the same chat and preserves a different chat's draft."""
        self.append(CODEX, "user", "selected chat with the entire handoff")
        self.append(CODEX, "user", "later turn below the viewport")
        self.codex_screen(["earlier turn"])
        transition = self.home / "codex-after-focus.json"
        transition.write_text(json.dumps(dict(title="Design", messages=[["selected chat"]])))
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertEqual(result["status"], "手動送信待ち")
        self.assertIn("review result", self.body())

        other = str(UUID(int=5))
        other_log = self.home / "other.jsonl"
        other_log.write_bytes(self.logs[CODEX].read_bytes())
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("INSERT INTO threads(id,name,title,cwd,rollout_path,archived) VALUES(?,?,?,?,?,0)",
                       (other, "Other", "Other", str(self.home), str(other_log)))
        self.append(AG, "assistant", "another transfer")
        (self.home / "composer").write_text("user draft")
        transition.write_text(json.dumps(dict(title="Other", messages=[["selected chat"]])))
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertEqual(result["status"], "貼り付け未確認")
        self.assertIn("別の Codex 会話", result["detail"])
        self.assertEqual(self.body(), "user draft")

    def test_codex_redraw_after_manual_submission_waits_for_the_receipt(self):
        """A visible handoff is not pasted again while the submission log is catching up."""
        self.append(CODEX, "user", "selected chat")
        self.codex_screen(["selected chat"])
        draft = self.paste("Antigravity", AG, "Codex", CODEX)
        submitted = self.body()
        (self.home / "composer").write_text("")
        (self.home / "codex-after-focus.json").write_text(json.dumps(
            dict(title="Design", messages=[["selected chat"], [submitted]])))
        pending = self.baton("restore", draft["token"])
        self.assertEqual(pending["status"], "貼り付け未確認")
        self.assertIn("受領を確認中", pending["detail"])
        self.assertEqual(self.body(), "")
        self.append(CODEX, "user", submitted)
        self.assertFalse(self.inventory("--baton")["baton"]["groups"][0]["hasUnconfirmed"])

    def test_persistent_codex_structure_failure_during_redraw_produces_a_report(self):
        """A persistent AX failure during destination revalidation leaves a report and a saved draft."""
        self.append(CODEX, "user", "selected chat")
        self.codex_screen(["selected chat"])
        (self.home / "codex-after-focus.json").write_text(json.dumps(
            dict(title="Design", messages=[["redrawn"]])))
        raw = dict(stage="codex.conversation_chrome", message="会話ヘッダーを確認できません。",
                   expected="Chat toolbar + Conversation", observed={"toolbarFound": False})
        (self.home / "Codex-snapshot-mismatch.json").write_text(json.dumps(dict(diagnostic=raw)))
        result = self.paste("Antigravity", AG, "Codex", CODEX)
        self.assertEqual(json.loads(result["diagnostic"])["stage"], raw["stage"])
        self.assertEqual(result["body"], self.baton("copy", result["token"])["body"])
        self.assertFalse((self.home / "composer").exists())
        (self.home / "Codex-snapshot-mismatch.json").unlink()
        self.codex_screen(["selected chat"])
        self.baton("restore", result["token"])
        self.assertIn("review result", self.body())
        self.assertFalse(self.inventory("--provider", "Codex")["Codex"]["diagnostics"])

    def test_long_antigravity_handoff_reaches_codex_through_the_last_turn(self):
        note = "以下の会話を引き継いでください。"
        turns = ["<assistant>review result</assistant>"]
        for turn in range(1, 10):
            question = f"質問 {turn}"
            answer = ("段落  <タグ> & [参照](file:///folder/path) 🐋\n\n" * 100
                      + f"第 {turn} 往復の末尾")
            self.append(AG, "user", question)
            self.append(AG, "assistant", answer)
            turns.extend([f"<user>{question}</user>", f"<assistant>\n\n{answer}\n\n</assistant>"])
        expected = packet(note, conversation("Antigravity", AG, *turns))
        self.append(CODEX, "user", "existing conversation")
        (self.home / "codex-snapshot.json").write_text(json.dumps(
            dict(title="Design", messages=[["existing conversation"]])))
        failed = self.home / "failed"
        failed.touch()
        pending = self.paste("Antigravity", AG, "Codex", CODEX, note)
        self.assertEqual(pending["status"], "貼り付け未確認")
        self.assertIn("貼り直す", pending["detail"])
        self.assertEqual(without_handoff(pending["body"]), expected)
        self.append(CODEX, "user", pending["body"][:7550])
        failed.unlink()
        result = self.paste("Antigravity", AG, "Codex", CODEX, note)
        self.assertEqual(result["status"], "手動送信待ち")
        self.assertEqual(self.body(), pending["body"])

    def test_unrepresentable_codex_handoff_preserves_the_original_packet_and_composer(self):
        note = "原文の確認"
        self.append(AG, "assistant", "先頭\0末尾")
        (self.home / "composer").write_text("編集中の下書き")
        pending = self.paste("Antigravity", AG, "Codex", CODEX, note)
        self.assertEqual(self.body(), "編集中の下書き")
        self.assertEqual(pending["status"], "貼り付け不可")
        expected = packet(note, conversation("Antigravity", AG, "<assistant>review result</assistant>", "<assistant>先頭\0末尾</assistant>"))
        self.assertEqual(without_handoff(self.baton("copy", pending["token"])["body"]), expected)

    def test_manual_confirmation_advances_the_next_range(self):
        (self.home / "occupied").touch()
        result = self.paste()
        self.baton("confirm", result["token"])
        self.append(CODEX, "assistant", "next answer")
        (self.home / "occupied").unlink()
        self.paste()
        self.assertIn("next answer", self.body())
        self.assertNotIn("original answer", self.body())

    def test_new_chat_fallback_preserves_manual_receipt_and_next_delta(self):
        """A failed new-chat paste can be sent by hand and advances only after receipt."""
        (self.home / "occupied").touch()
        result = self.paste(target_id=None)
        self.assertTrue(result["newChatFallback"])
        self.assertEqual(result["status"], "入力欄を使用中")
        self.assertEqual(self.baton("copy", result["token"])["body"], result["body"])
        (self.home / "occupied").unlink()
        self.add_claude(SECOND, "Manual chat")
        self.append(SECOND, "user", result["body"])
        self.baton("watch-receipts")
        self.append(CODEX, "assistant", "next answer")
        self.paste(target_id=SECOND)
        self.assertIn("next answer", self.body())
        self.assertNotIn("original answer", self.body())

    def test_new_chat_binds_by_first_post_and_keeps_its_title(self):
        self.paste(target_id=None)
        self.add_claude(SECOND, "New chat")
        self.append(CLAUDE, "user", "unrelated")
        self.append(SECOND, "user", self.body())
        self.baton("watch-receipts")
        self.assertEqual(self.baton("current", "Claude", "--id", SECOND)["title"], "New chat")
        self.assertEqual(self.baton("current", "Claude", "--id", CLAUDE)["title"], "Existing")
        options = self.baton("current", "Codex", "--id", CODEX)["options"]
        self.assertIn(SECOND, [item["sessionId"] for item in options if item["kind"] == "linked"])

    def test_delete_transfer_removes_only_one_packet(self):
        self.save()
        sent = self.send_form()
        self.baton("delete-transfer", sent["token"])
        self.assertEqual(self.baton("list"), [])
        self.assertIsNone(self.draft())
        self.assertEqual(self.baton("copy", sent["token"]), {})
        self.assertNotEqual(self.paste()["token"],sent["token"])

    def inventory(self, *args, status=0):
        proc = subprocess.run(self.command("session_inventory.py", *args), env=self.env,
                              capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, status, proc.stderr or proc.stdout)
        return json.loads(proc.stdout)

    @contextmanager
    def inventory_worker(self, *args):
        with subprocess.Popen(self.command("session_inventory.py", "--worker", *args), env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
            def refresh(**flags):
                proc.stdin.write(json.dumps(dict(id=1, **flags)) + "\n")
                proc.stdin.flush()
                for line in proc.stdout:
                    message = json.loads(line)
                    if "snapshot" in message:
                        return message["snapshot"]
                self.fail("inventory worker ended before its snapshot")
            try:
                yield refresh
            finally:
                proc.stdin.close()

    def test_board_can_place_the_first_card_with_its_group_and_saved_target(self):
        """Stream membership and the selected draft destination before listing cards, without draft text."""
        pair = self.seed_transfer("Codex", CODEX, "Claude", CLAUDE)["pairId"]
        self.save()
        with subprocess.Popen(self.command("session_inventory.py", "--worker", "--baton"), env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
            output, _ = proc.communicate('{"id":1}\n', timeout=12)
        stream = list(map(json.loads, output.splitlines()))
        first_column = next(i for i, row in enumerate(stream) if "provider" in row)
        early = next(row["baton"] for row in stream[:first_column] if "baton" in row)
        for data in (early, stream[-1]["snapshot"]["baton"]):
            group = next(g for g in data["groups"] if g["id"]==pair)
            self.assertEqual(group["id"], pair)
            self.assertCountEqual([m["id"] for m in group["members"]], [CODEX, CLAUDE])
            saved, = data["draftTargets"]
            self.assertEqual((saved["id"], saved["target"]), (CODEX, "Claude"))
            self.assertNotIn("please review", json.dumps(saved))

    def test_live_board_follows_a_handoff_without_another_listing(self):
        """Receipt and deletion updates reach the open board and remain ordered across an idle restart."""
        route = self.route("Codex", CODEX, "Claude", None)
        sent = self.baton("paste", "--copy-only", "Codex", CODEX, "--route", route, payload="確認して")
        with subprocess.Popen(self.command("session_inventory.py", "--worker", "--baton", "--live"),
                              env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              bufsize=0) as proc, selectors.DefaultSelector() as output:
            output.register(proc.stdout, selectors.EVENT_READ)

            def change():
                self.assertTrue(output.select(4), "no board update after a committed change")
                return json.loads(proc.stdout.readline())["change"]

            try:
                initial = change()
                self.assertEqual(initial["groups"][0]["pendingSlots"][0]["provider"], "Claude")
                self.append(CLAUDE, "user", sent["body"])
                subprocess.run(self.command("baton.py", "watch-receipts"), env=self.env,
                               check=True, timeout=8, stdout=subprocess.DEVNULL)
                bound = change()
                self.assertGreater(bound["readAt"], initial["readAt"])
                group = bound["groups"][0]
                self.assertFalse(group["pendingSlots"])
                self.assertCountEqual([m["id"] for m in group["members"]], [CODEX, CLAUDE])
                self.baton("delete-transfer", sent["token"])
                removed = change()
                self.assertEqual(removed["groups"], [])
            finally:
                proc.stdin.close()
        self.seed_transfer("Codex", CODEX, "Claude", CLAUDE)
        restarted = subprocess.run(self.command("session_inventory.py", "--worker", "--baton"),
                                   env=self.env, input='{"id":1}\n', capture_output=True, text=True,
                                   check=True, timeout=12)
        fresh = next(row["baton"] for row in map(json.loads, restarted.stdout.splitlines()) if "baton" in row)
        self.assertGreater(fresh["readAt"], removed["readAt"])
        self.assertEqual(len(fresh["groups"]), 2)

    def test_board_form_can_restore_and_submit_without_a_preview(self):
        """Restore the saved partner and text while its column and the source transcript are unavailable."""
        self.seed_transfer("Codex", CODEX, "Claude", CLAUDE)
        self.save()
        self.logs[CODEX].rename(self.home / "delayed-log")
        proc = subprocess.run(self.command("baton.py", "form-current", "Codex", "--id", CODEX,
                                          "--stream-primary", "--board", "--listed",
                                          "--confirmed", "Codex"),
                              env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        progress, *_, final = map(json.loads, proc.stdout.splitlines())
        for form in (progress, final):
            self.assertEqual(form["draft"]["note"], "please review")
            self.assertEqual(json.loads(form["draft"]["routes"]["Claude"])["s"], CLAUDE)
            source = form["source"]
            self.assertEqual([item["sessionId"] for item in source["options"]
                              if item["value"] in source["verifiedRoutes"]], [CLAUDE])
        (self.home / "delayed-log").rename(self.logs[CODEX])
        self.append(CODEX, "assistant", "fresh answer")
        self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision=progress["draft"]["revision"]))
        self.assertIn("fresh answer", self.body())

    def test_board_progress_counts_independent_turns_in_every_neighborhood(self):
        self.paste()
        self.append(CLAUDE, "user", self.body())
        self.append(CLAUDE, "assistant", "review")
        def check(sender, recipient):
            groups = self.inventory("--baton")["baton"]["groups"]
            self.assertEqual(len(groups), 2)
            for group in groups:
                self.assertEqual({m["id"]: m.get("progress") for m in group["members"]},
                                 {CODEX: sender, CLAUDE: recipient})
        check(dict(state="handed_off", turns=0), dict(state="synced", turns=0))
        self.append(CLAUDE, "user", "follow up")
        self.append(CLAUDE, "assistant", "answer")
        self.append(CLAUDE, "user", "more")
        self.append(CODEX, "assistant", "late reply")
        check(dict(state="solo", turns=1), dict(state="solo", turns=2))
        route = self.route("Claude", CLAUDE, "Codex", CODEX)
        reply = self.baton("paste", "--copy-only", "Claude", CLAUDE, "--route", route, payload="return")
        self.append(CODEX, "user", reply["body"])
        check(dict(state="synced", turns=0), dict(state="handed_off", turns=0))

    def test_board_counts_a_repeated_prompt_after_confirmed_receipt_as_independent(self):
        self.paste()
        body = self.body()
        for turns in (0, 1):
            self.append(CLAUDE, "user", body)
            self.append(CLAUDE, "assistant", "reply")
            groups = self.inventory("--baton")["baton"]["groups"]
            recipient = next(m for m in groups[0]["members"] if m["id"] == CLAUDE)
            self.assertEqual(recipient["progress"], dict(state="solo" if turns else "synced", turns=turns))

    def test_board_uses_receipt_order_and_detects_replaced_history(self):
        self.paste(note="first")
        first = self.body()
        self.paste("Antigravity", AG, note="second")
        second = self.body()
        self.append(CLAUDE, "user", second)
        self.append(CLAUDE, "assistant", "second reply")
        before = self.logs[CLAUDE].read_bytes()
        self.append(CLAUDE, "user", first)
        self.append(CLAUDE, "assistant", "first reply")

        def progress():
            groups = self.inventory("--baton")["baton"]["groups"]
            return next(m.get("progress") for g in groups for m in g["members"] if m["id"] == CLAUDE)

        self.assertEqual(progress(), dict(state="synced", turns=0))
        self.logs[CLAUDE].write_bytes(before)
        self.append(CLAUDE, "user", "unrelated question")
        self.append(CLAUDE, "assistant", "replacement")
        # The second packet is still present. The replacement question
        # after it is now independent work, not a confirmed receipt.
        self.assertEqual(progress(), dict(state="solo", turns=1))
        self.logs[CLAUDE].write_bytes(b"")
        self.append(CLAUDE, "user", "replacement only")
        self.assertEqual(progress(), dict(state="unknown"))

    def test_board_does_not_claim_sync_for_unmatched_manual_receipt(self):
        draft = self.paste()
        self.baton("confirm", draft["token"])
        self.append(CLAUDE, "user", "different question")
        groups = self.inventory("--baton")["baton"]["groups"]
        self.assertEqual(len(groups), 2)
        for group in groups:
            recipient = next(m for m in group["members"] if m["id"] == CLAUDE)
            self.assertEqual(recipient["progress"], dict(state="unknown"))
        route = self.route("Claude", CLAUDE, "Codex", CODEX)
        reply = self.baton("paste", "--copy-only", "Claude", CLAUDE, "--route", route, payload="return")
        self.append(CODEX, "user", reply["body"])
        groups = self.inventory("--baton")["baton"]["groups"]
        sender = next(m for m in groups[0]["members"] if m["id"] == CLAUDE)
        self.assertEqual(sender["progress"], dict(state="handed_off", turns=0))

    def test_board_omits_progress_before_receipt_and_for_reference_only(self):
        self.paste(scope="ref")
        for submitted in (False, True):
            if submitted:
                self.append(CLAUDE, "user", self.body())
            groups = self.inventory("--baton")["baton"]["groups"]
            self.assertEqual(len(groups), 2)
            self.assertEqual(groups[0]["hasUnconfirmed"], not submitted)
            for member in groups[0]["members"]:
                self.assertNotIn("progress", member)

    def test_board_counts_survive_restart_log_changes_and_corrupt_cache(self):
        self.seed_transfer("Codex", CODEX, "Claude", CLAUDE)
        def count():
            members = self.inventory("--baton")["baton"]["groups"][0]["members"]
            return next(member["untransferredTurns"] for member in members if member["id"] == CODEX)
        self.assertEqual(count(), 1)
        self.assertEqual(count(), 1)
        self.append(CODEX, "user", "new message")
        self.assertEqual(count(), 2)
        cache = self.home / "Library/Application Support/Agent Baton/board-digests-cache.sqlite"
        self.assertTrue(cache.is_file())
        cache.write_bytes(b"invalid sqlite file")
        self.assertEqual(count(), 2)
        self.append(CODEX, "assistant", "updated answer")
        self.assertEqual(count(), 3)

    def test_worker_tracks_restored_and_rearchived_group_member_after_api_failure(self):
        self.seed_transfer("Antigravity", AG, "Codex", CODEX)
        with closing(sqlite3.connect(self.ag / "conversation_summaries.db")) as db, db:
            db.execute("DELETE FROM conversation_summaries")
        self.logs[AG].unlink()
        state = {"status": "missing"}

        class Conversations(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                params = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                status = state["status"]
                row = dict(id=AG, annotations=dict(archived=status != "visible"), state={})
                if self.path.endswith("/ListConversations"):
                    listed = status == "visible" or params["includeArchived"] and status == "archived"
                    result = dict(conversations=[row] if listed else [])
                    if status == "slow_page" and params["includeArchived"]:
                        if params.get("pageToken"):
                            time.sleep(3.1)
                            return
                        result = dict(conversations=[row], nextPageToken="next")
                elif status in ("unavailable", "unsupported"):
                    self.send_error(404 if status == "unsupported" else 503)
                    return
                else:
                    result = dict(conversation=row)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

        with HTTPServer(("127.0.0.1", 0), Conversations) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                daemon = self.ag / "daemon"
                daemon.mkdir()
                (daemon / "hub_stale.json").write_text(json.dumps({"httpPort": 1, "csrfToken": "stale"}))
                self.env.update(ANTIGRAVITY_LS_ADDRESS="127.0.0.1:" + str(server.server_port),
                                ANTIGRAVITY_CSRF_TOKEN="fixture")
                with self.inventory_worker("--baton") as refresh:
                    for status, expected in (("missing", "missing"), ("visible", None),
                                             ("unavailable", "unknown"), ("unsupported", "unknown"), ("archived", "archived"),
                                             ("visible", None), ("archived", "archived")):
                        with self.subTest(status=status):
                            state["status"] = status
                            snapshot = refresh(focus=True, awayMs=3000)
                            if bool(snapshot["Antigravity"]["sessions"]) != (status == "visible"):
                                # An API-only change can first use the last verified visible column.
                                snapshot = refresh()
                            members = snapshot["baton"]["groups"][0]["members"]
                            member = next(member for member in members if member["id"] == AG)
                            self.assertEqual(member.get("availability"), expected)
                            self.assertEqual(bool(snapshot["Antigravity"]["sessions"]), status == "visible")

                    # An incomplete full list cannot establish a member's archive status.
                    state["status"] = "slow_page"
                    snapshot = refresh(fresh=True)
                    self.assertEqual(snapshot["Antigravity"]["warnings"], [])
                    members = snapshot["baton"]["groups"][0]["members"]
                    self.assertEqual(next(m["availability"] for m in members if m["id"] == AG), "unknown")
                    state["status"] = "archived"
                    for request, expected in (({}, "unknown"), ({"fresh": True}, "archived")):
                        members = refresh(**request)["baton"]["groups"][0]["members"]
                        self.assertEqual(next(m["availability"] for m in members if m["id"] == AG), expected)
            finally:
                server.shutdown()
                thread.join()

    def test_sidebar_diagnostic_survives_inactivity_and_resolves_on_verified_rows(self):
        sidebar = self.home / "Claude-sidebar.json"
        raw = dict(stage="claude.sidebar_row", expected="hit-row-main", observed=dict(linkCount=3),
                   message="Claude の会話行を確認できません。")
        def scan(observation, states, **fields):
            sidebar.write_text(json.dumps(dict(observation=observation, states=states, **fields)))
            return self.inventory("--provider", "Claude")["Claude"]["diagnostics"]

        first, = scan("unrecognized", {}, diagnostic=raw)
        again, = scan("unrecognized", {}, diagnostic=raw)
        self.assertEqual((again["firstSeenAtMs"], again["count"]), (first["firstSeenAtMs"], 2))
        self.assertEqual(scan("inactive", {}), [again])
        self.assertEqual(scan("sidebar_absent", {}), [again])
        duplicate = hashlib.sha256(b"Duplicate").hexdigest()
        self.assertEqual(scan("ok", {duplicate: None}), [again])
        self.assertEqual(scan("ok", {duplicate: None, hashlib.sha256(b"Existing").hexdigest(): False}), [])
        self.assertNotIn("Existing", json.dumps(again))
        self.assertNotIn(str(self.home), json.dumps(again))

    def test_paste_diagnostic_keeps_original_body_and_clears_on_a_new_harness_build(self):
        info = self.home / "Applications/Claude.app/Contents/Info.plist"
        info.parent.mkdir(parents=True)
        info.write_bytes(plistlib.dumps({"CFBundleShortVersionString": "1", "CFBundleVersion": "10"}))
        raw = dict(stage="claude.composer", message="Claude の入力欄を確認できません。",
                   expected="Prompt", observed={"elementFound": False})
        (self.home / "Claude-paste-mismatch.json").write_text(json.dumps(dict(message=raw["message"], diagnostic=raw)))
        self.save()
        result = self.send_form()
        self.assertIn("original answer", result["body"])
        self.assertNotIn("original answer", result["diagnostic"])
        report = json.loads(result["diagnostic"])
        self.assertEqual(report["feature"], "composer_paste")
        history = (self.home / "Library/Application Support/Agent Baton/paste-attempts.jsonl").read_text()
        self.assertIn("claude.composer", history)
        self.assertNotIn(raw["message"], history)
        self.assertEqual(self.inventory("--provider", "Claude")["Claude"]["diagnostics"], [report])
        info.write_bytes(plistlib.dumps({"CFBundleShortVersionString": "1", "CFBundleVersion": "11"}))
        self.assertEqual(self.inventory("--provider", "Claude")["Claude"]["diagnostics"], [])

    def test_paste_diagnostic_excludes_unknown_stage_from_history(self):
        """An arbitrary diagnostic stage must not leak a workspace path into paste history."""
        raw = dict(stage="claude.folder_path/private/workspace", message="unknown folder",
                   expected="folder", observed={})
        (self.home / "Claude-paste-mismatch.json").write_text(json.dumps(dict(diagnostic=raw)))
        self.assertIn("body", self.paste())
        history = (self.home / "Library/Application Support/Agent Baton/paste-attempts.jsonl").read_text()
        self.assertNotIn("mismatchStage", history)
        self.assertNotIn("private/workspace", history)

    def test_diagnostic_dismissal_preserves_recurrence_and_new_build_resets_counts(self):
        self.env["BATON_DIAGNOSTIC_ERRORS"] = "1"
        raw = dict(stage="claude.prompt_composer", expected="Prompt AXTextArea", observed=dict(childCount=2),
                   message="Claude の画面を確認できません。")
        (self.home / "Claude-current-mismatch.json").write_text(json.dumps(dict(message=raw["message"], diagnostic=raw)))

        def fail_capture():
            error = json.loads(self.baton("board-focus", "Claude", "123", "--session-only", error=True))
            return json.loads(error["diagnostic"])

        def reports():
            return self.inventory("--provider", "Claude")["Claude"]["diagnostics"]

        first = fail_capture()
        repeated = fail_capture()
        self.assertEqual(repeated["count"], 2)
        self.assertFalse(self.baton("dismiss-diagnostic", "Claude", payload=first)["dismissed"])
        self.assertEqual(reports(), [repeated])
        self.assertTrue(self.baton("dismiss-diagnostic", "Claude", payload=repeated)["dismissed"])
        self.assertEqual(reports(), [])
        self.assertEqual(fail_capture()["count"], 1)

        metadata = self.home / "deploy-metadata.json"
        metadata.write_text(json.dumps(dict(installed_at=datetime.now(timezone.utc).isoformat())))
        self.assertEqual(reports(), [])
        # A failure from the previous app can arrive after the next build starts.
        next_build = datetime.now(timezone.utc).isoformat()
        fail_capture()
        metadata.write_text(json.dumps(dict(installed_at=next_build)))
        current = fail_capture()
        self.assertEqual(current["count"], 1)
        self.assertEqual(reports(), [current])

    def test_foreground_error_carries_only_its_own_report(self):
        self.env["BATON_DIAGNOSTIC_ERRORS"] = "1"
        raw = dict(stage="claude.prompt_composer", expected="Prompt AXTextArea", observed=dict(childCount=2),
                   message="Claude の画面を確認できません。")
        mismatch = self.home / "Claude-current-mismatch.json"
        mismatch.write_text(json.dumps(dict(message=raw["message"], diagnostic=raw)))
        error = json.loads(self.baton("board-focus", "Claude", "123", "--session-only", error=True))
        report = json.loads(error["diagnostic"])
        reports = self.inventory("--provider", "Claude")["Claude"]["diagnostics"]
        self.assertEqual(reports, [report])
        self.assertEqual(report["feature"], "foreground")
        mismatch.unlink()
        self.baton("board-focus", "Claude", "123", "--session-only")
        self.assertEqual(self.inventory("--provider", "Claude")["Claude"]["diagnostics"], [])

    def test_three_provider_inventories_report_the_matching_local_sessions(self):
        board = self.inventory()
        for provider, sid, title in (("Antigravity", AG, "Review"), ("Codex", CODEX, "Design"), ("Claude", CLAUDE, "Existing")):
            with self.subTest(provider=provider):
                row, = board[provider]["sessions"]
                self.assertEqual((row["id"], row["title"]), (sid, title))
                self.assertIn(str(self.home), row["folders"])

    def test_failed_provider_leaves_other_columns_available(self):
        self.codex.write_bytes(b"unreadable database")
        board = self.inventory(status=1)
        self.assertIn("error", board["Codex"])
        self.assertEqual(board["Claude"]["sessions"][0]["id"], CLAUDE)
        self.assertEqual(board["Antigravity"]["sessions"][0]["id"], AG)

    def test_slow_provider_does_not_delay_other_columns(self):
        meta = self.metadata / (CLAUDE + ".json")
        content = meta.read_bytes()
        meta.unlink()
        os.mkfifo(meta)
        with subprocess.Popen(self.command("session_inventory.py", "--stream"), env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0) as process:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stdout, selectors.EVENT_READ)
                    self.assertTrue(selector.select(5), "no column published while Claude was blocked")
                first = json.loads(process.stdout.readline())
                self.assertIn(first["provider"], ("Antigravity", "Codex"))
                deadline = time.monotonic() + 5
                while True:
                    try:
                        fd = os.open(meta, os.O_WRONLY | os.O_NONBLOCK)
                        break
                    except OSError as error:
                        if error.errno != errno.ENXIO or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.01)
                with os.fdopen(fd, "wb") as writer:
                    writer.write(content)
                output, errors = process.communicate(timeout=8)
                self.assertEqual(process.returncode, 0, errors)
                self.assertEqual(json.loads(output.splitlines()[-1])["Claude"]["sessions"][0]["id"], CLAUDE)
            finally:
                process.kill()

    def test_desktop_archive(self):
        """Archiving removes only confirmed conversations from the board and is idempotent."""
        self.append(CODEX, "user", "Archive this design")
        self.codex_screen(["Archive this design"])
        for provider, sid in (("Codex", CODEX), ("Claude", CLAUDE)):
            args = ("--provider", provider, "--archive-external", sid)
            self.assertEqual(self.inventory(*args)["status"], "archived")
            self.assertEqual(self.inventory(*args)["status"], "alreadyArchived")
            self.assertEqual(self.inventory()[provider]["sessions"], [])

    def test_codex_archive_repeated_conversation(self):
        """An identical title and prompt are safe only when one active sidebar target remains."""
        self.append(CODEX, "user", "hoge")
        self.codex_screen(["hoge"])
        other = str(UUID(int=5))
        log = self.codex.with_name("other.jsonl")
        shutil.copyfile(self.logs[CODEX], log)
        args = ("--provider", "Codex", "--archive-external", CODEX)
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("INSERT INTO threads SELECT ?,name,title,cwd,?,updated_at,archived,source,originator,"
                       "updated_at_ms,thread_source,first_user_message FROM threads WHERE id=?",
                       (other, str(log), CODEX))
        proc = subprocess.run(self.command("session_inventory.py", *args), env=self.env,
                              capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, 1, proc.stdout)
        with closing(sqlite3.connect(self.codex)) as db, db:
            self.assertEqual(db.execute("SELECT sum(archived) FROM threads").fetchone()[0], 0)
            db.execute("UPDATE threads SET archived=1 WHERE id=?", (other,))
        self.assertEqual(self.inventory(*args)["status"], "archived")

    def test_unconfirmed_desktop_archive(self):
        """A title alone or an unconfirmed app operation cannot establish archive success."""
        self.append(CODEX, "user", "Different message")
        self.codex_screen(["Unrelated conversation"])
        (self.home / "confirmation-pending").touch()
        for provider, sid in (("Codex", CODEX), ("Claude", CLAUDE)):
            proc = subprocess.run(self.command("session_inventory.py", "--provider", provider,
                                               "--archive-external", sid), env=self.env,
                                  capture_output=True, text=True, timeout=12)
            self.assertEqual(proc.returncode, 1, proc.stdout)
            self.assertIn("照合" if provider == "Codex" else "アーカイブを確認", proc.stderr)
            self.assertEqual(self.inventory()[provider]["sessions"][0]["id"], sid)

    def test_archived_chats_are_listed_only_on_request(self):
        path = self.metadata / (CLAUDE + ".json")
        path.write_text(json.dumps(dict(json.loads(path.read_text()), isArchived=True)))
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("UPDATE threads SET archived=1")
        live = self.inventory()
        all_chats = self.inventory("--include-archived")
        for provider, sid in (("Codex", CODEX), ("Claude", CLAUDE)):
            self.assertEqual(live[provider]["sessions"], [])
            row, = all_chats[provider]["sessions"]
            self.assertEqual(row["id"], sid)
            self.assertTrue(row["archived"])

    def test_antigravity_board_tracks_only_outstanding_permissions_during_a_run(self):
        with closing(sqlite3.connect(self.ag / "conversation_summaries.db")) as db, db:
            db.execute("ALTER TABLE conversation_summaries ADD COLUMN step_count INTEGER DEFAULT 441")
            db.execute("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'")

        class Conversations(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                params = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path.endswith("/ListConversations"):
                    result = dict(conversations=[dict(id=AG, state=dict(runState="RUN_STATE_RUNNING"))])
                elif (self.path.endswith("/GetCascadeTrajectorySteps") and params.get("cascadeId") == AG
                      and self.server.steps is not None):
                    result = dict(steps=self.server.steps)
                else:
                    self.send_error(503)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

        waiting = dict(status="CORTEX_STEP_STATUS_WAITING", requestedInteraction=dict(permission={"reason": "test"}))
        queued = dict(status="CORTEX_STEP_STATUS_PENDING")
        done = dict(status="CORTEX_STEP_STATUS_DONE", completedInteractions=[waiting["requestedInteraction"]])
        question = dict(status="CORTEX_STEP_STATUS_WAITING", requestedInteraction=dict(question={}))
        with HTTPServer(("127.0.0.1", 0), Conversations) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                self.env.update(ANTIGRAVITY_LS_ADDRESS=f"127.0.0.1:{server.server_port}",
                                ANTIGRAVITY_CSRF_TOKEN="fixture")
                with self.inventory_worker("--provider", "Antigravity") as refresh:
                    for steps, expected in (([done, waiting, queued, queued], "waiting_for_approval"),
                                            ([done, queued], "running"), ([question], "running"),
                                            (None, "running"), ([waiting], "waiting_for_approval")):
                        server.steps = steps
                        row, = refresh()["Antigravity"]["sessions"]
                        self.assertEqual((row["status"], row["statusSource"]), (expected, "antigravity_api"))
            finally:
                server.shutdown()
                thread.join()

    def test_mobile_session_link_identifiers(self):
        """The board identifies the remote conversation without exposing earlier Claude bridges."""
        installation, project = str(UUID(int=11)), str(UUID(int=12))
        (self.ag / "antigravity_state.pbtxt").write_text(f'installation_uuid: "{installation}"\n')
        with closing(sqlite3.connect(self.ag / "conversation_summaries.db")) as db, db:
            db.execute("UPDATE conversation_summaries SET project_id=?", (project,))
        row = self.inventory("--provider", "Antigravity")["Antigravity"]["sessions"][0]
        self.assertEqual((row["id"], row["installationId"], row["projectId"]), (AG, installation, project))

        previous, current = "session_01" + "a" * 22, "session_01" + "b" * 22
        self.add_claude(SECOND, "Remote", bridgeSessionIds=[previous, current])
        rows = {row["id"]: row for row in self.inventory("--provider", "Claude")["Claude"]["sessions"]}
        self.assertEqual(rows[SECOND]["bridgeSessionId"], current)
        self.assertNotIn(previous, json.dumps(rows))
        self.assertNotIn("bridgeSessionId", rows[CLAUDE])

    def test_antigravity_inventory_reports_running_then_stopped(self):
        database = self.ag / "conversation_summaries.db"
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING'")
        self.assertEqual(self.inventory("--provider", "Antigravity")["Antigravity"]["sessions"][0]["status"], "running")
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("UPDATE conversation_summaries SET killed=1")
        self.assertEqual(self.inventory("--provider", "Antigravity")["Antigravity"]["sessions"][0]["status"], "stopped")

    def test_forward_only_conversation_text_from_each_provider(self):
        hidden_records = {
            CODEX: dict(type="event_msg", payload=dict(type="item_completed", item=dict(
                type="AgentMessage", phase="commentary", content="hidden progress"))),
            AG: dict(type="PLANNER_RESPONSE", status="DONE", source="MODEL",
                     tool_calls=["tool"], content="hidden tool output"),
            CLAUDE: dict(type="assistant", isSidechain=True,
                         message=dict(role="assistant", content="hidden sidechain")),
        }
        for sid, row in hidden_records.items():
            with self.logs[sid].open("a") as stream:
                print(json.dumps(row), file=stream)
        self.append(CLAUDE, "assistant", "visible answer")
        self.add_claude(SECOND, "Observer")
        for provider, sid, visible in (("Codex", CODEX, "original answer"), ("Antigravity", AG, "review result"),
                                       ("Claude", CLAUDE, "visible answer")):
            with self.subTest(provider=provider):
                self.paste(provider, sid, "Claude", SECOND)
                self.assertIn(visible, self.body())
                self.assertNotIn("hidden", self.body())

    def test_claude_scheduled_and_btw_chats_are_excluded_from_top_level(self):
        self.add_claude(SECOND, "Ordinary fork", forkedFromSessionId=CLAUDE)
        for number, title, fields in (
            (5, "Daily report", dict(scheduledTaskId="daily")),
            (6, "BTW: quick question", {}),
            (7, "Renamed side chat", dict(btwLoweredFrom=CLAUDE)),
        ):
            self.add_claude("local_" + str(UUID(int=number)), title, **fields)
        rows = self.inventory("--provider", "Claude")["Claude"]["sessions"]
        self.assertCountEqual([row["id"] for row in rows], [CLAUDE, SECOND])

    def test_codex_inventory_tracks_turn_activity_across_settings_updates(self):
        def record(seconds, kind, turn_id="turn", **fields):
            with self.logs[CODEX].open("a") as stream:
                print(json.dumps(dict(timestamp=seconds, type="event_msg",
                                      payload=dict(type=kind, turn_id=turn_id, **fields))), file=stream)

        def updated():
            return self.inventory("--provider", "Codex")["Codex"]["sessions"][0]["updatedAtMs"]

        start = 1797305753
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("UPDATE threads SET updated_at_ms=?", ((start + 86400) * 1000,))
        record(start, "task_started")
        record(start + 1, "user_message")
        record(start + 2, "item_completed", item={"type": "CommandExecution"})
        record(start + 3, "thread_settings_applied")
        self.assertEqual(updated(), (start + 2) * 1000)
        record(start + 4, "task_complete")
        record(start + 500, "item_completed", item={"type": "CommandExecution"})
        record(start + 86400, "thread_settings_applied")
        self.assertEqual(updated(), (start + 4) * 1000)

        with closing(sqlite3.connect(self.codex.with_name("thread_history_1.sqlite"))) as db, db:
            db.execute("CREATE TABLE thread_turns(thread_id, turn_id, status, started_at, completed_at, "
                       "first_user_item_id, rollout_ordinal)")
            db.execute("INSERT INTO thread_turns VALUES(?, 'turn', 'completed', ?, ?, 'user', 1)",
                       (CODEX, start, start + 4))
            db.execute("CREATE TABLE thread_history_projection_state(thread_id, next_rollout_byte_offset)")
            db.execute("INSERT INTO thread_history_projection_state VALUES(?, ?)",
                       (CODEX, self.logs[CODEX].stat().st_size))
        self.assertEqual(updated(), (start + 4) * 1000)
        with self.logs[CODEX].open("a") as stream:
            print(json.dumps(dict(timestamp=start + 86401, type="response_item",
                                  payload=dict(type="message", role="user", content="<environment_context>"))),
                  file=stream)
        with closing(sqlite3.connect(self.codex.with_name("thread_history_1.sqlite"))) as db, db:
            db.execute("UPDATE thread_turns SET status='failed', first_user_item_id=NULL")
        # A failed turn can have no terminal event, even on a full rescan.
        path = self.logs[CODEX]
        path.write_text("".join(line for line in path.read_text().splitlines(True) if "task_complete" not in line))
        self.assertEqual(updated(), (start + 4) * 1000)
        record(start + 86402, "task_started", turn_id="next")
        self.assertEqual(updated(), (start + 86402) * 1000)

    def test_codex_child_appears_only_under_its_parent(self):
        child = str(UUID(int=5))
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("ALTER TABLE threads ADD COLUMN attached_thread_parent_id")
            db.execute("INSERT INTO threads(id,title,archived,source,originator,attached_thread_parent_id) "
                       "VALUES(?,?,0,'appServer','Codex Desktop',?)", (child, "Side question", CODEX))
        cli = self.home / ".local/bin/codex"
        cli.parent.mkdir(parents=True, exist_ok=True)
        cli.write_text(f"#!{sys.executable}\n" + (FIXTURES / "codex_account.py").read_text())
        cli.chmod(0o755)
        (self.home / "fixture-loaded").write_text(child)
        rows = self.inventory("--provider", "Codex", "--codex-socket", "fixture")["Codex"]["sessions"]
        self.assertEqual([row["id"] for row in rows], [CODEX])
        self.assertEqual([side["id"] for side in rows[0].get("sideSessions", [])], [child])
        side, = rows[0]["sideSessions"]
        self.assertEqual(side["status"], "waiting_for_approval")
        self.assertIs(side["alsoWaitingForUser"], True)

    def test_antigravity_selection_comments_are_forwarded_with_the_request(self):
        content = "Comments on artifact URI: file:///tmp/design.md"
        for comment in ("説明を補って", "図を更新して"):
            content += ('\n\nSelection:\nText before the selection: private context\n>private excerpt'
                        '\nText after the selection: private context\nComment: "' + comment + '"')
        content += "\n<USER_REQUEST>\nまとめて確認して\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nprivate metadata\n</ADDITIONAL_METADATA>"
        with self.logs[AG].open("a") as stream:
            print(json.dumps(dict(type="USER_INPUT", source="USER_EXPLICIT", status="DONE", content=content)), file=stream)
        self.paste("Antigravity", AG)
        body = self.body()
        self.assertIn("説明を補って\n\n図を更新して\n\nまとめて確認して", body)
        self.assertNotIn("private", body)
        self.assertNotIn("file:///tmp/design.md", body)

    def test_antigravity_unread_follows_the_sidebar_conversation_id(self):
        sidebar = self.home / "Antigravity-sidebar.json"
        for states, expected in (({AG: True}, True), ({AG: False}, False), ({CODEX: True}, None)):
            with self.subTest(states=states):
                sidebar.write_text(json.dumps(states))
                row, = self.inventory("--provider", "Antigravity")["Antigravity"]["sessions"]
                self.assertIs(row["unread"], expected)

    def test_claude_question_waits_only_until_answered(self):
        """An unresolved AskUserQuestion is actionable until its tool result arrives."""
        log = self.logs[CLAUDE]
        log.write_text(json.dumps(dict(type="assistant", message=dict(role="assistant", stop_reason="tool_use",
            content=[dict(type="tool_use", name="AskUserQuestion", id="question")]))) + "\n")
        with self.inventory_worker("--provider", "Claude") as refresh:
            self.assertEqual(refresh()["Claude"]["sessions"][0]["lastTurn"], "waiting_for_user")
            with log.open("a") as out:
                print(json.dumps(dict(type="user", message=dict(role="user",
                    content=[dict(type="tool_result", tool_use_id="question", content="Yes")]))), file=out)
            self.assertNotEqual(refresh()["Claude"]["sessions"][0]["lastTurn"], "waiting_for_user")

    def test_claude_reply_after_focus_defers_to_sidebar_and_foreground(self):
        """A later reply is only a hint, suppressed while displayed or when a sidebar row is known."""
        focused = 1_700_000_000_000
        self.add_claude(CLAUDE, "Existing", lastFocusedAt=focused)
        self.logs[CLAUDE].write_text(json.dumps(dict(
            type="assistant", timestamp=focused + 2000,
            message=dict(role="assistant", content=[dict(type="text", text="Done")], stop_reason="end_turn"))) + "\n")
        sidebar = self.home / "Claude-sidebar.json"
        key = hashlib.sha256(b"Existing").hexdigest()
        with self.inventory_worker("--provider", "Claude") as refresh:
            def state(**snapshot):
                sidebar.write_text(json.dumps(dict(observation="ok", **snapshot)))
                row, = refresh()["Claude"]["sessions"]
                return row["unread"], row["unreadSource"]

            self.assertEqual(state(states={}), (None, "claude_reply_after_focus"))
            self.assertEqual(state(states={}, foregroundId=CLAUDE), (None, None))
            for read_state in (False, True):
                self.assertEqual(state(states={key: read_state}), (read_state, "claude_sidebar"))
            self.add_claude(SECOND, "Existing", scheduledTaskId="daily")
            self.assertEqual(state(states={key: True}), (None, "claude_reply_after_focus"))
            self.add_claude(CLAUDE, "Existing", lastFocusedAt=focused + 2000)
            self.assertEqual(state(states={}), (None, None))

    def test_claude_reply_hint_requires_a_completed_visible_answer(self):
        """Only a completed text answer after a known focus can signal a reply."""
        focused = 1_700_000_000_000
        log = self.logs[CLAUDE]
        def event(stop, text, **extra):
            return dict(type="assistant", timestamp=focused + 1000,
                        message=dict(role="assistant", content=text, stop_reason=stop), **extra)
        answer = event("end_turn", "Answer")
        log.write_text(json.dumps(answer) + "\n")
        with self.inventory_worker("--provider", "Claude") as refresh:
            def hint():
                row, = refresh()["Claude"]["sessions"]
                return row["unreadSource"]

            self.assertIsNone(hint())
            self.add_claude(CLAUDE, "Existing", lastFocusedAt=focused)
            for latest in (event("tool_use", "Working"), event("end_turn", "Error", isApiErrorMessage=True),
                           event("stop_sequence", "No response requested."), event("end_turn", []),
                           dict(type="user", message=dict(role="user", content="[Request interrupted by user]")),
                           dict(type="user", message=dict(role="user", content="Another request"))):
                with self.subTest(latest=latest):
                    log.write_text(json.dumps(answer) + "\n" + json.dumps(latest) + "\n")
                    self.assertIsNone(hint())

    def test_claude_unread_requires_a_unique_sidebar_title(self):
        key = hashlib.sha256(b"Existing").hexdigest()
        sidebar = self.home / "Claude-sidebar.json"
        for states, expected in (({key: True}, True), ({key: False}, False), ({}, None)):
            with self.subTest(states=states):
                sidebar.write_text(json.dumps(states))
                row, = self.inventory("--provider", "Claude")["Claude"]["sessions"]
                self.assertIs(row["unread"], expected)
        self.add_claude(SECOND, "Existing", scheduledTaskId="daily")
        sidebar.write_text(json.dumps({key: True}))
        row, = self.inventory("--provider", "Claude")["Claude"]["sessions"]
        self.assertIsNone(row["unread"])

    def test_codex_unread_uses_the_current_account_and_local_host(self):
        cli = self.home / "Codex.app/Contents/Resources/codex-cli/bin/codex"
        cli.parent.mkdir(parents=True)
        cli.write_text(f"#!{sys.executable}\n" + (FIXTURES / "codex_account.py").read_text())
        cli.chmod(0o755)

        def digest(parts):
            return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()

        identity = digest(["chatgpt", "fixture", "reader"])
        other = digest(["chatgpt", "fixture", "other-reader"])
        local = "local:" + digest(["local", "local", None])
        store = self.codex.parent / ".codex-global-state.sqlite"
        with closing(sqlite3.connect(store)) as db:
            db.execute("CREATE TABLE settings(scope, key, value)")
            for ids, expected in (([CODEX], True), ([], False), (None, None)):
                with self.subTest(ids=ids):
                    hosts = {local: ids, "remote:fixture": [CODEX]}
                    value = dict(version=1, unreadByIdentity={identity: hosts, other: {local: [CODEX]}})
                    with db:
                        db.execute("DELETE FROM settings")
                        db.execute("INSERT INTO settings VALUES('global','electron-thread-read-state-v1',?)",
                                   (json.dumps(value),))
                    row, = self.inventory("--provider", "Codex")["Codex"]["sessions"]
                    self.assertIs(row["unread"], expected)

        with closing(sqlite3.connect(store)) as db, db:
            value = dict(version=1, unreadByIdentity={identity: {local: []}, other: {local: [CODEX]}})
            db.execute("UPDATE settings SET value=?", (json.dumps(value),))
        with self.inventory_worker("--provider", "Codex") as refresh:
            def unread(**request):
                row, = refresh(**request)["Codex"]["sessions"]
                return row["unread"]
            self.assertIs(unread(), False)
            (self.home / "fixture-account").write_text("other-reader")
            (self.codex.parent / "auth.json").write_text("{}")
            self.assertIs(unread(focus=True, awayMs=3000), True)
            (self.home / "fixture-account").write_text("reader")
            self.assertIs(unread(focus=True, awayMs=15000), False)

    def test_public_v7_keeps_receipts_and_drafts_across_language_changes_without_ai(self):
        self.deliver("Codex", CODEX, "Claude", CLAUDE, "review", "feedback")
        self.inventory("--baton")
        self.save()
        before = self.draft()
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(), (7,))
            pair = db.execute("SELECT pair FROM deliveries WHERE receipt_status='confirmed'").fetchone()[0]
        for language in ("en", "ja"):
            self.env.update(BATON_LANGUAGE=language, OPENAI_API_KEY="fixture")
            history = self.baton("board-history", pair)
            self.assertTrue(history["transfers"][0]["confirmed"])
            self.assertFalse(history["summaryJobs"])
            self.assertEqual(self.draft(), before)
            run = subprocess.run(self.command("baton.py", "board-summary", pair),
                                 env=self.env, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(run.returncode, 0)
            self.assertIn("disabled", run.stderr)

    def test_v6_is_backed_up_before_starting_empty(self):
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("PRAGMA user_version=6; CREATE TABLE pairs(id); INSERT INTO pairs VALUES(42)")
        self.assertEqual(self.baton("list"), [])
        with closing(sqlite3.connect(str(path)+".v6.bak")) as backup:
            self.assertEqual(backup.execute("SELECT id FROM pairs").fetchone(),(42,))
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone(),(7,))

    def test_v6_retry_preserves_existing_backup_and_current_data(self):
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        path.parent.mkdir(parents=True, exist_ok=True)
        old = Path(str(path) + ".v6.bak")
        old.write_bytes(b"interrupted")
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("PRAGMA user_version=6; CREATE TABLE pairs(id); INSERT INTO pairs VALUES(43)")
        self.assertEqual(self.baton("list"), [])
        self.assertEqual(old.read_bytes(), b"interrupted")
        with closing(sqlite3.connect(next(path.parent.glob("baton.sqlite.v6.bak.*")))) as backup:
            self.assertEqual(backup.execute("SELECT id FROM pairs").fetchone(), (43,))

    def test_rewind_restores_packet_without_destination_or_external_edits(self):
        self.save()
        draft = self.draft()
        draft["sources"] = [dict(provider="Codex", sessionId=CODEX, scope="since"),
                            dict(provider="Antigravity", sessionId=AG, scope="latest")]
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous="r1", draft=draft))
        sent = self.send_form()
        external = self.body()
        self.baton("rewind", sent["token"])
        restored = self.draft()
        self.assertEqual(restored["sources"], draft["sources"])
        self.assertEqual(restored["note"], draft["note"])
        self.assertEqual(restored["provider"], "")
        self.assertFalse(restored["routes"])
        self.assertNotIn("pendingToken", restored)
        self.assertEqual(self.body(), external)
        self.assertEqual(self.baton("list"), [])
        self.baton("confirm", sent["token"])
        self.assertEqual(self.baton("list"), [])

    def test_cancel_keeps_parallel_draft_and_last_confirmed_destination(self):
        initial = self.paste(target="Antigravity", target_id=AG)
        self.baton("confirm", initial["token"])
        self.save()
        pending = self.send_form()
        current = self.baton("current", "Codex", "--id", CODEX)
        self.assertEqual(current["defaultProvider"], "Antigravity")
        self.baton("discard", initial["token"], error=True)
        other = self.paste(target="Antigravity", target_id=AG, note="parallel")
        self.baton("discard", other["token"])
        self.assertEqual(self.draft()["pendingToken"], pending["token"])
        self.append(CLAUDE, "user", self.baton("copy", pending["token"])["body"])
        self.assertIsNone(self.draft())
        self.assertEqual(self.baton("current", "Codex", "--id", CODEX)["defaultProvider"], "Claude")

    def test_editing_parallel_transfer_protects_written_drafts_only(self):
        first = self.paste(target="Antigravity", target_id=AG, note="first request")
        self.save()
        self.baton("rewind", first["token"], error=True)
        self.assertEqual(self.draft()["note"], "please review")
        second = self.send_form()
        self.baton("rewind", first["token"])
        self.assertEqual(self.draft()["note"], "first request")
        self.baton("confirm", second["token"])
        self.assertEqual(self.draft()["note"], "first request")

    def test_old_unconfirmed_preference_is_replaced_by_confirmed_route(self):
        initial = self.paste(target="Antigravity", target_id=AG)
        self.baton("confirm", initial["token"])
        wrong = self.paste()
        path = self.home / "Library/Application Support/Agent Baton/baton.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("DROP TRIGGER remember_receipt")
            db.execute("""INSERT OR REPLACE INTO route_preferences
                SELECT sender_id,recipient_id FROM deliveries WHERE seq=?""", (wrong["token"].split(":")[0],))
        self.baton("discard", wrong["token"])
        self.assertEqual(self.baton("current", "Codex", "--id", CODEX)["defaultProvider"], "Antigravity")

    def test_changing_source_moves_only_the_matching_draft_revision(self):
        self.save()
        draft = self.draft()
        draft.update(revision="r2", sources=[dict(provider="Antigravity", sessionId=AG, scope="since")])
        origin = dict(provider="Codex", id=CODEX, revision="stale")
        payload = dict(previous=None, draft=draft, moveFrom=origin)
        self.baton("form-save", "Antigravity", "--id", AG, payload=payload, error=True)
        self.assertEqual(self.draft()["note"], draft["note"])
        origin["revision"] = "r1"
        self.baton("form-save", "Antigravity", "--id", AG, payload=payload)
        self.assertIsNone(self.draft())
        self.baton("form-paste", "Antigravity", "--id", AG, payload=dict(revision="r2"))
        self.assertIn("review result", self.body())
        self.assertNotIn("original answer", self.body())

    def test_discarded_paste_never_advances_the_range(self):
        sent=self.paste()
        self.baton("discard",sent["token"])
        self.append(CODEX,"assistant","new")
        self.paste()
        self.assertIn("original answer",self.body())

    def test_confirmed_indirect_delivery_and_edited_prefix(self):
        """A → B → C makes A known to C, except when A edits its history."""
        self.paste(target="Antigravity",target_id=AG)
        self.append(AG,"user",self.body())
        self.append(AG,"assistant","review done")
        self.paste("Antigravity",AG)
        self.assertIn("original answer",self.body())
        self.append(CLAUDE,"user",self.body())
        self.paste()
        self.assertNotIn("original answer",self.body())
        self.logs[CODEX].write_text("")
        self.append(CODEX,"assistant","revised answer")
        self.paste()
        self.assertIn("revised answer",self.body())

    def test_latest_omissions_are_still_delivered_indirectly(self):
        self.append(CODEX,"user","follow up")
        self.append(CODEX,"assistant","last reply")
        self.paste(scope="latest")
        self.append(CLAUDE,"user",self.body())
        self.paste()
        self.assertNotIn("original answer",self.body())
        self.paste(target="Antigravity",target_id=AG)
        self.append(AG,"user",self.body())
        self.paste("Antigravity",AG)
        self.assertIn("original answer",self.body())
        self.assertNotIn("last reply",self.body())

    def test_only_current_form_can_replace_its_previous_paste(self):
        self.save()
        self.send_form()
        (self.home/"protected").touch()
        draft=self.draft()
        draft.update(sources=[dict(provider="Codex",sessionId=CODEX,scope="since"),
                              dict(provider="Antigravity",sessionId=AG,scope="latest")])
        self.baton("form-save","Codex","--id",CODEX,payload=dict(previous="r1",draft=draft))
        self.send_form()
        merged=self.body()
        self.assertIn("review result",merged)
        other=self.paste("Antigravity",AG)
        self.assertEqual(other["status"],"入力欄を使用中")
        self.assertEqual(self.body(),merged)

    def test_copy_of_edited_request_keeps_original_paste_replaceable(self):
        self.save()
        first = self.send_form()
        (self.home / "protected").touch()
        draft = self.draft()
        draft["note"] = "edited request"
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous="r1", draft=draft))
        copied = self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision="r1", copyOnly=True))
        self.assertIn("edited request", copied["body"])
        self.assertEqual(copied["draft"]["pendingToken"], first["token"])
        self.assertEqual(self.draft()["pendingToken"], first["token"])
        self.send_form()
        self.assertIn("edited request", self.body())

    def test_rewind_copy_of_replacement_keeps_original_paste_and_edited_note(self):
        self.save()
        original = self.send_form()
        draft = self.draft()
        draft.update(note="replacement", revision="r2")
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous="r1", draft=draft))
        copied = self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision="r2", copyOnly=True))
        self.baton("rewind", copied["token"])
        editing = self.draft()
        self.assertEqual(editing["provider"], "")
        self.assertEqual(editing["note"], "replacement")
        self.assertEqual(editing["pendingToken"], original["token"])
        self.assertEqual(self.body(), self.baton("copy", original["token"])["body"])

    def test_missing_additional_source_keeps_form_without_partial_paste(self):
        """Reading every selected source is required before touching the recipient."""
        self.save()
        draft = self.draft()
        draft.update(sources=[dict(provider="Codex", sessionId=CODEX, scope="since"),
                              dict(provider="Antigravity", sessionId=AG, scope="latest")])
        self.baton("form-save", "Codex", "--id", CODEX, payload=dict(previous="r1", draft=draft))
        log = self.logs[AG]
        log.rename(self.home / "temporarily-unavailable")
        self.baton("form-paste", "Codex", "--id", CODEX, payload=dict(revision="r1"), error=True)
        self.assertFalse((self.home / "composer").exists())
        self.assertEqual(self.draft()["sources"], draft["sources"])
        (self.home / "temporarily-unavailable").rename(log)
        self.send_form()
        self.assertIn("review result", self.body())

    def test_combine_sources_then_return_only_unknown_context(self):
        self.save()
        draft=self.draft()
        draft.update(sources=[dict(provider="Codex",sessionId=CODEX,scope="since"),
                              dict(provider="Antigravity",sessionId=AG,scope="since")])
        self.baton("form-save","Codex","--id",CODEX,payload=dict(previous="r1",draft=draft))
        sent=self.send_form()
        self.assertEqual(self.body().count("<reference_conversations"),1)
        self.assertIn("review result",self.body())
        self.assertIn("original answer",self.body())
        self.append(CLAUDE,"user",self.body())
        self.append(CLAUDE,"assistant","combined")
        self.assertIsNone(self.draft())
        self.append(AG, "assistant", "later investigation")
        history = self.baton("board-history", sent["pairId"])
        self.assertEqual(len(history["transfers"]), 1)
        events = history["events"]
        split = next(i for i, event in enumerate(events) if event["kind"] == "transfer")
        self.assertEqual([event["provider"] for event in events[:split]], ["Codex", "Antigravity"])
        self.assertIn("review result", events[1]["excerpt"])
        later = next(e for e in events[split+1:] if e["provider"] == "Antigravity")
        self.assertIn("later investigation", later["excerpt"])
        self.assertNotIn("review result", later["excerpt"])
        back=self.baton("paste","--copy-only","Claude",CLAUDE,"--route",
                        self.route("Claude",CLAUDE,"Codex",CODEX),payload="next")["body"]
        self.assertIn("combined",back)
        self.assertIn("review result",back)
        self.assertNotIn("original answer",back)

    def test_manual_bind_slot_respects_confirm_flag_and_keeps_draft_metadata(self):
        """bind-slot keeps pending by default and marks receipt_status='confirmed' only with --confirm, keeping drafts."""
        first = self.paste("Codex", CODEX, "Claude", None, note="bind without confirm")
        slot1 = self.inventory("--baton")["baton"]["groups"][0]["pendingSlots"][0]["memberId"]
        self.baton("bind-slot", first["pairId"], slot1, CLAUDE)
        with closing(sqlite3.connect(self.home / "Library/Application Support/Agent Baton/baton.sqlite")) as db:
            self.assertEqual(db.execute("SELECT receipt_status FROM sends").fetchone()[0], "pending")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM drafts").fetchone()[0], 1)
        group_after_first = self.baton("list")[0]
        self.assertEqual(group_after_first["sessions"]["Claude"], CLAUDE)
        self.assertEqual(group_after_first["transfers"][0]["receiptStatus"], "pending")
        self.assertEqual(len(self.inventory("--baton")["baton"]["groups"][0]["unconfirmed"]), 1)

        self.add_claude(SECOND, "Second chat")
        second = self.paste("Codex", CODEX, "Claude", None, note="bind with confirm")
        slot2 = self.inventory("--baton")["baton"]["groups"][0]["pendingSlots"][0]["memberId"]
        self.baton("bind-slot", second["pairId"], slot2, SECOND, "--confirm")
        with closing(sqlite3.connect(self.home / "Library/Application Support/Agent Baton/baton.sqlite")) as db:
            statuses = [r[0] for r in db.execute("SELECT receipt_status FROM sends ORDER BY seq").fetchall()]
            self.assertEqual(statuses, ["pending", "confirmed"])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM drafts").fetchone()[0], 2)
        # Only the first (non-confirmed) transfer remains in unconfirmed.
        self.assertEqual(len(self.inventory("--baton")["baton"]["groups"][0]["unconfirmed"]), 1)

    def test_offlist_member_availability_distinguishes_archived_missing_unknown_and_provider_error(self):
        """Off-list members report archived, missing, unknown (corrupt JSON / btw side chat), and omit availability on column error."""
        missing_id = "local_" + str(UUID(int=20))
        corrupt_id = "local_" + str(UUID(int=21))
        btw_id = "local_" + str(UUID(int=22))
        self.add_claude(missing_id, "Will disappear")
        self.add_claude(corrupt_id, "Will corrupt")
        self.add_claude(btw_id, "Side question", btwLoweredFrom=CLAUDE)

        self.seed_transfer("Antigravity", AG, "Codex", CODEX)
        for cid in (CLAUDE, missing_id, corrupt_id, btw_id):
            self.seed_transfer("Antigravity", AG, "Claude", cid)

        # Archive Codex and CLAUDE; delete missing_id metadata; corrupt corrupt_id JSON; keep btw_id non-archived.
        with closing(sqlite3.connect(self.codex)) as db, db:
            db.execute("UPDATE threads SET archived=1 WHERE id=?", (CODEX,))
        claude_meta = self.metadata / (CLAUDE + ".json")
        claude_meta.write_text(json.dumps(dict(json.loads(claude_meta.read_text()), isArchived=True)))
        (self.metadata / (missing_id + ".json")).unlink()
        (self.metadata / (corrupt_id + ".json")).write_text("{broken json")

        board = self.inventory("--baton")
        members = {m["id"]: m for m in board["baton"]["groups"][0]["members"]}
        self.assertEqual(members[CODEX]["availability"], "archived")
        self.assertEqual(members[CODEX]["title"], "Design")
        self.assertEqual(members[CLAUDE]["availability"], "archived")
        self.assertEqual(members[CLAUDE]["title"], "Existing")
        self.assertEqual(members[missing_id]["availability"], "missing")
        self.assertEqual(members[corrupt_id]["availability"], "unknown")
        self.assertEqual(members[btw_id]["availability"], "unknown")

        # When Codex provider fails, Codex members must not be tagged with availability while Claude still resolves.
        self.codex.write_bytes(b"corrupt codex db")
        degraded = self.inventory("--baton", status=1)
        degraded_members = {m["id"]: m for m in degraded["baton"]["groups"][0]["members"]}
        self.assertNotIn("availability", degraded_members[CODEX])
        self.assertEqual(degraded_members[CLAUDE]["availability"], "archived")
