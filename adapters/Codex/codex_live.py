"""Query Codex App Server status and desktop read receipts."""

import diagnostics
import hashlib
import json
import os
import adapter_sdk as sdk
import shutil
import sqlite3
import subprocess
import threading
import time
from adapter_sdk import HOME, READ_ERRORS, UnexpectedShape, fingerprint, require_columns, set_status
from baton_common import NATIVE
from codex_store import CODEX
from contextlib import closing, contextmanager
from external import BatonError
from pathlib import Path


def cli(name):
    paths = [
        shutil.which(name),
        HOME / ".local/bin" / name,
        HOME / ".local/share/npm-global/node_modules/.bin" / name,
        Path("/opt/homebrew/bin") / name,
    ]
    for path in paths:
        if path and os.access(path, os.X_OK):
            return str(path)
    raise BatonError(name + " CLI が見つかりません。")


@contextmanager
def codex_rpc(shell_command, *, experimental=False, timeout_seconds=6, persistent=False):
    with subprocess.Popen(shell_command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True, encoding="utf-8") as proc:
        timeout = threading.Timer(timeout_seconds, proc.kill)
        timeout.start()
        sequence = 0

        def send(method, params, reply=True):
            nonlocal sequence
            sequence += 1
            request = dict(method=method, params=params)
            if reply:
                request["id"] = sequence
            proc.stdin.write(json.dumps(request) + "\n")
            proc.stdin.flush()
            if reply:
                for line in proc.stdout:
                    message = json.loads(line)
                    if not isinstance(message, dict):
                        raise ValueError("Invalid Codex App Server reply")
                    if message.get("id") == sequence and "method" not in message:
                        return message["result"]
                raise ValueError("Codex App Server did not reply")

        try:
            params = {"clientInfo": {"name": "agent_baton", "version": "1"}}
            if experimental:
                params["capabilities"] = {"experimentalApi": True}
            send("initialize", params)
            send("initialized", {}, reply=False)
            if persistent:
                timeout.cancel()

                def call(method, params, seconds):
                    timer = threading.Timer(seconds, proc.kill)
                    timer.start()
                    try:
                        return send(method, params)
                    finally:
                        timer.cancel()

                yield call
            else:
                yield send
        finally:
            try:
                if proc.poll() is None:
                    proc.terminate()
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            finally:
                timeout.cancel()


def codex_live_status(shell_command):
    """Read runtime status from an already selected App Server connection."""
    with codex_rpc(shell_command) as send:
        statuses = {}
        cursor = None
        while True:
            result = send("thread/loaded/list", {"cursor": cursor, "limit": 100})
            for sid in result["data"]:
                try:
                    statuses[sid] = send(
                        "thread/read", {"threadId": sid, "includeTurns": False},
                    )["thread"]["status"]
                except KeyError:
                    # A thread can unload between listing it and reading it.
                    continue
            cursor = result.get("nextCursor")
            if not cursor:
                return statuses


def codex_unread_ids(account, state):
    """Select the signed-in ChatGPT identity and the default local execution host."""
    if not isinstance(account, dict) or not isinstance(state, dict) or state.get("version") != 1:
        raise ValueError("Unknown Codex schema")
    if not isinstance(account.get("account"), dict) or account["account"].get("type") != "chatgpt":
        raise ValueError("Unknown Codex identity")
    account_id = account["workspaceRouting"]["chatgptAccountId"]
    user_id = account["userId"]
    if not all(isinstance(value, str) and value for value in (account_id, user_id)):
        raise ValueError("Missing Codex identity")

    def digest(parts):
        encoded = json.dumps(parts, separators=(",", ":"), ensure_ascii=False).encode()
        return hashlib.sha256(encoded).hexdigest()

    identity = digest(["chatgpt", account_id, user_id])
    identities = state["unreadByIdentity"]
    if not isinstance(identities, dict):
        raise ValueError("Invalid Codex identities")
    hosts = identities.get(identity, {})
    local = "local:" + digest(["local", "local", None])
    # A second local transport could point at a different execution environment.
    if not isinstance(hosts, dict) or any(key.startswith("local:") and key != local for key in hosts):
        raise ValueError("Unknown local host")
    ids = hosts.get(local, [])
    if not isinstance(ids, list) or not all(isinstance(sid, str) and sid for sid in ids):
        raise ValueError("Invalid Codex unread IDs")
    return set(ids)


def read_codex_unread(deadline):
    if Path(os.environ.get("CODEX_HOME", CODEX)).resolve() != CODEX.resolve():
        raise ValueError("Different Codex home")
    path = CODEX / ".codex-global-state.sqlite"
    # mode=ro includes committed WAL records. Failure must not fall back to a stale JSON backup.
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
        require_columns(db, "Codex", "settings", {row[1] for row in db.execute("PRAGMA table_info(settings)")},
                        {"scope", "key", "value"})
        record = db.execute("SELECT value FROM settings WHERE scope='global' AND key=?",
                            ("electron-thread-read-state-v1",)).fetchone()
    if record is None:
        raise ValueError("Missing Codex read state")
    def remaining():
        seconds = min(6, deadline - time.monotonic())
        if seconds <= 0:
            raise ValueError("No time left for Codex read state")
        return seconds

    def resolve_cli():
        try:
            lookup = subprocess.run([str(NATIVE), "bundle-path", "Codex"], capture_output=True,
                                    text=True, check=True, timeout=remaining())
        except subprocess.SubprocessError as error:
            raise ValueError("Could not locate Codex Desktop") from error
        cli = Path(lookup.stdout.strip()) / "Contents/Resources/codex-cli/bin/codex"
        if not cli.is_absolute():
            raise ValueError("Invalid Codex app path")
        return cli

    if sdk.worker:
        def optional_stamp(name):
            try:
                return fingerprint(CODEX / name)
            except OSError:
                return None
        stamp = optional_stamp("auth.json"), optional_stamp("config.toml")
        # Keychain-backed identities may change without touching auth.json.
        if sdk.worker.identity_stamp != stamp or time.monotonic() >= sdk.worker.account_expires:
            sdk.worker.reset_account()
        try:
            if sdk.worker.account is None:
                connection = codex_rpc([str(resolve_cli()), "app-server"], experimental=True,
                                       timeout_seconds=remaining(), persistent=True)
                sdk.worker.call = connection.__enter__()
                sdk.worker.account = connection
                sdk.worker.identity_stamp = stamp
                sdk.worker.account_expires = time.monotonic() + 60
            account = sdk.worker.call("account/read", {"refreshToken": False}, remaining())
        except (OSError, ValueError, KeyError, TypeError):
            sdk.worker.reset_account()
            raise
    else:
        with codex_rpc([str(resolve_cli()), "app-server"], experimental=True, timeout_seconds=remaining()) as send:
            account = send("account/read", {"refreshToken": False})
    try:
        state = json.loads(record[0])
    except (ValueError, TypeError):
        state = None
    if isinstance(account, dict) and isinstance(account.get("account"), dict) and account["account"].get("type") == "chatgpt":
        try:
            result = codex_unread_ids(account, state)
        except (ValueError, KeyError, TypeError) as error:
            if str(error) == "Unknown local host":
                raise
            shape = UnexpectedShape("codex.read_state", "Codex の既読設定の形式を確認できません。",
                                    "version 1, unreadByIdentity and local ChatGPT identity", state,
                                    ("version", "unreadByIdentity"))
            diagnostics.record("Codex", "local_store", "read-state", shape.raw)
            raise shape from None
        diagnostics.resolved("Codex", "local_store", "codex.read_state")
        return result
    return codex_unread_ids(account, state)


def apply_codex_status(row, raw):
    flags = raw.get("activeFlags", [])
    kind = raw["type"]
    status = {"idle": "idle", "active": "running", "systemError": "error",
              "notLoaded": "not_loaded"}.get(kind, "unknown")
    if kind == "active":
        if "waitingOnApproval" in flags:
            status = "waiting_for_approval"
            if "waitingOnUserInput" in flags:
                row["alsoWaitingForUser"] = True
        elif "waitingOnUserInput" in flags:
            status = "waiting_for_user"
    set_status(row, status, "codex_app_server", raw)


def add_codex_unread(result, deadline):
    if not result or not result.get("sessions"):
        return
    started = time.monotonic()
    try:
        unread = read_codex_unread(deadline)
    except READ_ERRORS:
        result["warnings"].append("codex_unread_unavailable")
    else:
        for row in result["sessions"]:
            for session in (row, *row.get("sideSessions", ())):
                is_unread = session["id"] in unread
                if is_unread or session.get("unreadSource") != "codex_thread_read_receipt":
                    session.update(unread=is_unread, unreadSource="codex_desktop_read_state", readReceipt=False)
    result["elapsedMs"] += round((time.monotonic() - started) * 1000, 1)
