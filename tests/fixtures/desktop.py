"""Stand-in for the macOS accessibility helper in the CLI scenarios."""
import hashlib
import json
import sqlite3
from pathlib import Path
import sys

action, provider, *args = sys.argv[1:]
home = Path.home()
composer = home / "composer"
evidence = home / (provider + "-" + action + "-mismatch.json")
if evidence.exists():
    print(evidence.read_text(), file=sys.stderr)
    sys.exit(5)
if action == "-b" and provider == "com.openai.codex":
    (home / "launched-url").write_text(args[0])
elif action == "board-snapshot" and provider == "Codex":
    snapshot = home / "codex-snapshot.json"
    if snapshot.exists():
        print(snapshot.read_text())
elif action == "current":
    print((home / provider).read_text())
elif action in ("snapshot", "focus-snapshot") and provider == "Codex":
    print((home / "codex-snapshot.json").read_text())
elif action == "sidebar-read-states":
    sidebar = home / (provider + "-sidebar.json")
    print(sidebar.read_text() if sidebar.exists() else "{}")
elif action == "bundle-path" and provider == "Codex":
    print(home / "Codex.app")
elif action == "archive-open":
    print(args[0].split("/")[-1].split("=")[-1])
elif action == "archive":
    sid = sys.stdin.read()
    if provider == "Codex":
        with sqlite3.connect(home / ".codex/state_1.sqlite") as db:
            db.execute("UPDATE threads SET archived=1 WHERE id=?", (sid,))
    elif not (home / "confirmation-pending").exists():
        path = next((home / "Library").rglob(sid + ".json"))
        path.write_text(json.dumps(dict(json.loads(path.read_text()), isArchived=True)))
elif action == "archive-return":
    pass
elif action in ("paste", "resume"):
    # A concurrent writer must be able to proceed during Accessibility I/O,
    # including when this helper is reopening an already recorded draft.
    with sqlite3.connect(home / "Library/Application Support/Agent Baton/baton.sqlite", timeout=0) as db:
        db.execute("BEGIN IMMEDIATE")
    body = sys.stdin.read()
    if (home / "protected").exists() and composer.exists():
        if action != "resume" or composer.read_text() not in json.loads(body)["previous"]:
            sys.exit(3)
    if action == "resume":
        body = json.loads(body)["body"]
    transition = home / "codex-after-focus.json"
    if provider == "Codex" and transition.exists():
        transition.replace(home / "codex-snapshot.json")
    if provider == "Codex" and not args[0].startswith("new:"):
        screen = (home / "codex-snapshot.json").read_bytes()
        if args[0] != hashlib.sha256(screen).hexdigest():
            sys.exit(6)
    if (home / "window-changed").exists():
        print("BATON_PASTE " + json.dumps(dict(stage="focus", dispatched=False, ms={"focus": 20},
                                               ignored=body)), file=sys.stderr)
        sys.exit(4)
    if (home / "occupied").exists():
        sys.exit(3)
    submission = home / "submit-during-verify.json"
    if submission.exists():
        for path in json.loads(submission.read_text()):
            if provider == "Codex":
                event = dict(type="event_msg", payload=dict(type="item_completed",
                             item=dict(type="UserMessage", content=body)))
            else:
                event = dict(type="user", message=dict(role="user", content=body))
            with Path(path).open("a") as log:
                print(json.dumps(event), file=log)
        print('BATON_PASTE {"stage":"verify","dispatched":true}', file=sys.stderr)
        if provider == "Claude":
            raw = dict(stage="claude.paste_verification", message="Verification timed out",
                       expected="verified text", observed={"failure": "wait_timeout"})
            print(json.dumps(dict(diagnostic=raw)), file=sys.stderr)
        sys.exit(2)
    if (home / "failed").exists():
        sys.exit(2)
    composer.write_text(body)
elif action == "ready-existing" and provider == "Claude" and (home / "submit-on-reopen.json").exists():
    submission = json.loads((home / "submit-on-reopen.json").read_text())
    with Path(submission["path"]).open("a") as log:
        print(json.dumps(dict(type="user", message=dict(role="user", content=submission["body"]))), file=log)
elif action not in ("ready-now", "ready-existing"):
    sys.exit("unexpected desktop action: " + action)
