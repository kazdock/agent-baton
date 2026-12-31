"""Synthetic account identity returned by the bundled Codex App Server."""
import json
from pathlib import Path
import sys

account_file = Path.home() / "fixture-account"
user = account_file.read_text() if account_file.exists() else "reader"
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    if request["method"] == "initialize":
        result = {}
    elif request["method"] == "account/read":
        result = dict(account=dict(type="chatgpt"), workspaceRouting=dict(chatgptAccountId="fixture"), userId=user)
    elif request["method"] == "thread/loaded/list":
        result = dict(data=[(Path.home() / "fixture-loaded").read_text()])
    elif request["method"] == "thread/read":
        result = dict(thread=dict(status=dict(type="active", activeFlags=["waitingOnApproval", "waitingOnUserInput"])))
    else:
        sys.exit("unexpected RPC method")
    print(json.dumps(dict(id=request["id"], result=result)), flush=True)
