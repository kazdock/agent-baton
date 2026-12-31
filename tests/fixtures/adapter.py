"""Standalone protocol peer backed by an editable test conversation."""
import json
from pathlib import Path
import subprocess
import sys
import time

request = json.load(sys.stdin)
op, params = request["operation"], request["params"]
assert request["protocolVersion"] == 1
row = dict(id="chat-1", title="External", archived=False)
mode = Path("mode").read_text()
if op == "resolve_session" and params["id"].startswith("gone-"):
    if mode == "removed":
        print(json.dumps(dict(protocolVersion=1, error="not_found")))
        sys.exit()
    result = dict(row, id=params["id"])
elif op == "list_sessions":
    if mode == "stuck":
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        Path("child").write_text(str(child.pid))
        time.sleep(60)
    if mode == "archived":
        result = dict(sessions=[dict(row, archived=True)] if params["includeArchived"] else [], completeness="full")
    else:
        result = dict(sessions=[row], completeness="full")
elif op == "latest_exchange":
    result = dict(id=params["id"], **json.loads(Path("messages").read_text()))
elif op == "first_post_receipts":
    result = dict(posts=json.loads(Path("messages").read_text()))
elif op in ("new_session", "check_composer"):
    result = dict(token="new", extra=[]) if op == "new_session" else dict(verified=True)
elif op == "paste" and params.get("fresh"):
    Path("composer").write_text(params["body"])
    result = dict(verified=True)
elif op == "foreground_session":
    if mode == "background":
        print(json.dumps(dict(protocolVersion=1, error="target_changed")))
        sys.exit()
    result = dict(id=row["id"])
else:
    assert params["id"] == row["id"]
    if op == "read_messages":
        data = Path("messages").read_text()
        result = dict(id=row["id"], messages=json.loads(data),
                      revision=str(time.time_ns()) if mode == "moving" else mode + str(len(data)),
                      completeness="partial" if mode == "partial" else "full")
    elif op == "open_session":
        Path("mode").write_text("focused")
        result = dict(id=row["id"], verified=True)
    elif op == "paste":
        if mode == "focused":
            Path("composer").write_text(params["body"])
            print(json.dumps(dict(protocolVersion=1, result=dict(id=row["id"], verified=True))))
            sys.exit()
        if mode == "broken":
            print(params["body"])
            sys.exit()
        result = dict(id="wrong", verified=True)
    else:
        assert op == "resolve_session"
        result = row
print(json.dumps(dict(protocolVersion=1, result=result)))
