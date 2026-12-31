"""Agent Baton protocol v1. No adapter code runs in the host interpreter."""

import atexit
import threading
import contextlib
from contextvars import ContextVar
import json
import os
import selectors
import signal
import sys
import subprocess
import time

import diagnostics

# Bound the whole refresh too, even when many members share a stalled adapter.
deadline = ContextVar("adapter_deadline", default=(float("inf"), False))


@contextlib.contextmanager
def budget(seconds, *, best_effort=False):
    stop = time.monotonic() + seconds
    outer = deadline.get()
    token = deadline.set((stop, best_effort) if stop < outer[0] else outer)
    try:
        yield
    finally:
        deadline.reset(token)


LIMIT = 16 * 1024 * 1024
ERRORS = {"unsupported", "not_found", "permission_denied", "composer_occupied",
          "target_changed", "paste_unverified", "harness_mismatch", "unavailable", "timeout"}


class BatonError(Exception):
    pass


class DeliveryUnknown(BatonError):
    def __init__(self, message, *, dispatched=False):
        super().__init__(message)
        self.dispatched = dispatched


class TargetWindowChanged(BatonError):
    pass


class SnapshotChanged(BatonError):
    pass


class SessionNotFound(BatonError):
    pass


class ComposerOccupied(BatonError):
    pass


class ProtocolError(Exception):
    pass


def require(condition):
    if not condition:
        raise ProtocolError("invalid_response")


def string(value):
    return isinstance(value, str) and bool(value) and "\0" not in value and bool(value.encode())


def session_id(value):
    return string(value) and len(value) <= 512 and value.isprintable() and not value.startswith("-")


def timestamp(value):
    return value is None or (type(value) is int and 0 <= value < 2**53)


# One sequential JSONL channel per adapter per host process. The lock also
# covers publication of the child, so parallel board jobs cannot cross replies.
class Channel:
    def __init__(self):
        self.lock = threading.Lock()
        self.child = None

    def stop(self):
        child, self.child = self.child, None
        if child is not None:
            child.stdin.close()
            child.stdout.close()
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
            child.wait()

    def request(self, spec, request, timeout):
        stop = time.monotonic() + timeout
        if not self.lock.acquire(timeout=timeout):
            raise ProtocolError("timeout")
        try:
            return self.transfer(spec, request, stop)
        except BaseException:
            self.stop()
            raise
        finally:
            self.lock.release()

    def start(self, spec):
        if self.child is None:
            self.child = spawn(spec, ["--worker"])
        return self.child

    def transfer(self, spec, request, stop):
        data = memoryview(json.dumps(request, ensure_ascii=False, allow_nan=False).encode() + b"\n")
        if len(data) > LIMIT:
            raise ProtocolError("too_large")
        child = self.start(spec)
        output = bytearray()
        with selectors.DefaultSelector() as poll:
            for pipe in (child.stdin, child.stdout):
                os.set_blocking(pipe.fileno(), False)
            poll.register(child.stdin, selectors.EVENT_WRITE)
            poll.register(child.stdout, selectors.EVENT_READ)
            while True:
                remaining = stop - time.monotonic()
                if remaining <= 0:
                    raise ProtocolError("timeout")
                for key, _ in poll.select(remaining):
                    if key.fileobj is child.stdin:
                        data = data[child.stdin.write(data) or 0:]
                        if not data:
                            poll.unregister(child.stdin)
                    else:
                        chunk = child.stdout.read(65536)
                        if chunk == b"":
                            raise ProtocolError("exit")
                        if not chunk:
                            continue
                        output.extend(chunk)
                        if len(output) > response_limit(spec, request):
                            raise ProtocolError("too_large")
                        if b"\n" in chunk:
                            require(not data and output.endswith(b"\n"))
                            return json.loads(output.decode())


channels = {}


def prepare_worker(spec):
    """Overlap a bundled adapter's startup with native foreground capture."""
    if spec.get("worker") and spec.get("bundled") and "foreground_session" in spec["capabilities"]:
        channel = channels.setdefault(spec["id"], Channel())
        with channel.lock, contextlib.suppress(OSError, subprocess.SubprocessError):
            channel.start(spec)  # The actual request reports startup failures.


@atexit.register
def shutdown():
    for channel in list(channels.values()):
        channel.stop()


# Non-inheritable by default. Pass only the read end to each group guard.
_host_reader, _host_writer = os.pipe()


def spawn(spec, args):
    guard = os.path.join(os.path.dirname(os.path.abspath(__file__)), "adapter_guard.py")
    command = [sys.executable, "-ISB", guard, str(_host_reader), *spec["command"], *args]
    env = dict(os.environ, BATON_BACKEND=os.path.dirname(os.path.abspath(__file__)))
    env.pop("TYPESAFE_API_KEY", None)
    env.pop("OPENAI_API_KEY", None)
    return subprocess.Popen(command, pass_fds=(_host_reader,), cwd=spec["directory"], start_new_session=True,
                            env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)


def response_limit(spec, request):
    if request["operation"] == "read_messages":
        return spec.get("historyLimitMiB", 16) * 1024 * 1024
    return LIMIT


def exchange(spec, request, timeout):
    if spec.get("worker"):
        return channels.setdefault(spec["id"], Channel()).request(spec, request, timeout)
    # Drain output while writing input. A blocked pipe or an inherited writer
    # must not defeat the deadline, even if the direct child has exited.
    stop = time.monotonic() + timeout
    output = bytearray()
    data = memoryview(json.dumps(request, ensure_ascii=False, allow_nan=False).encode())
    if len(data) > LIMIT:
        raise ProtocolError("too_large")
    with spawn(spec, []) as child:
        try:
            with selectors.DefaultSelector() as poll:
                poll.register(child.stdin, selectors.EVENT_WRITE)
                poll.register(child.stdout, selectors.EVENT_READ)
                for pipe in (child.stdin, child.stdout):
                    os.set_blocking(pipe.fileno(), False)
                while poll.get_map():
                    remaining = stop - time.monotonic()
                    if remaining <= 0:
                        raise ProtocolError("timeout")
                    for key, _ in poll.select(remaining):
                        if key.fileobj is child.stdin:
                            n = child.stdin.write(data)
                            if n:
                                data = data[n:]
                            if not data:
                                poll.unregister(child.stdin)
                                child.stdin.close()
                        else:
                            chunk = child.stdout.read(65536)
                            if chunk == b"":
                                poll.unregister(child.stdout)
                            elif chunk:
                                output.extend(chunk)
                                if len(output) > response_limit(spec, request):
                                    raise ProtocolError("too_large")
            if child.wait(timeout=max(0, stop - time.monotonic())):
                raise ProtocolError("exit")
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    return json.loads(output.decode())


def check_activity(row):
    require(isinstance(row, dict))
    for field in ("status", "statusSource", "lastTurn", "lastTurnSource", "unreadSource"):
        require(row.get(field) is None or string(row[field]))
    for field in ("updatedAtMs", "requestAtMs", "finishedAtMs"):
        require(timestamp(row.get(field)))
    for field in ("snapshot", "liveQuestion", "alsoWaitingForUser", "readReceipt", "pinned", "unread"):
        require(row.get(field) is None or isinstance(row[field], bool))
    activity = row.get("subagentActivityAtMs", [])
    require(isinstance(activity, list) and all(timestamp(t) for t in activity))


def check_details(row):
    check_activity(row)
    sides = row.get("sideSessions", [])
    require(isinstance(sides, list))
    for side in sides:
        check_activity(side)
        require("id" not in side or session_id(side["id"]))


def metadata(row):
    require(isinstance(row, dict) and session_id(row["id"]) and string(row["title"])
            and isinstance(row["archived"], bool) and timestamp(row.get("updatedAtMs"))
            and (row.get("cwd") is None or (string(row["cwd"]) and os.path.isabs(row["cwd"]))))
    if "folders" in row:
        for field in ("folders", "repositories"):
            require(isinstance(row[field], list) and all(isinstance(x, str) for x in row[field]))
        check_details(row)
    return row


def validate(op, params, result):
    require(isinstance(result, dict))
    if "warnings" in result:
        require(isinstance(result["warnings"], list) and all(string(w) for w in result["warnings"]))
    if "id" in params:
        require(result["id"] == params["id"])
    if op == "diagnose":
        import doctor
        doctor.validate(result)
    elif op == "list_sessions":
        rows = result["sessions"]
        require(isinstance(rows, list) and result["completeness"] in ("full", "partial"))
        require(len({metadata(row)["id"] for row in rows}) == len(rows))
    elif op == "revision":
        require(string(result["revision"]) and len(result["revision"]) <= 512)
    elif op == "resolve_many":
        require(isinstance(result["entries"], dict) and all(
            k in params["ids"] and isinstance(v, dict) and v["availability"] in ("unknown","archived","missing","available")
            and timestamp(v.get("updatedAtMs")) and (v.get("title") is None or isinstance(v["title"], str))
            for k,v in result["entries"].items()))
    elif op == "latest_exchange":
        require(result["state"] in ("complete", "partial", "working", "approval", "not_open", "unavailable"))
        for key in ("prompt", "reply"):
            require(result.get(key) is None or string(result[key]))
        if result["state"] == "complete":
            require(string(result["prompt"]) and string(result["reply"]))
    elif op == "first_post_receipts":
        posts = result["posts"]
        require(isinstance(posts, list))
        for post in posts:
            require(isinstance(post, dict) and session_id(post["id"]))
            require("text" not in post or string(post["text"]))
            digest = post["sha256"]
            require(string(digest) and len(digest) == 64 and all(c in "0123456789abcdef" for c in digest))
        require(len({post["id"] for post in posts}) == len(posts))
    elif op == "receipt_candidates":
        require(isinstance(result["ids"], list) and all(map(session_id, result["ids"])))
    elif op == "recent_sessions":
        require(isinstance(result["sessions"], list))
        for row in result["sessions"]:
            metadata(row)
    elif op == "linked_title":
        require(result["title"] is None or isinstance(result["title"], str))
    elif op == "project_workspace":
        project = result["project"]
        require(string(result["cwd"]) and (project is None or
                (isinstance(project, list) and project and all(isinstance(x, str) for x in project))))
    elif op in ("prepare_composer", "recover_composer"):
        require(string(result["token"]) and isinstance(result["extra"], list)
                and all(isinstance(item, str) for item in result["extra"]))
        if op == "recover_composer":
            require(type(result["visible"]) is bool)
    elif op == "resolve_session":
        metadata(result)
    elif op == "read_messages":
        require(timestamp(result.get("activeSinceMs")) and isinstance(result.get("cacheMiss", True), bool))
        require(string(result["revision"]) and len(result["revision"]) <= 512
                and result["completeness"] in ("full", "partial", "unknown")
                and timestamp(result.get("updatedAtMs")) and isinstance(result["messages"], list)
                and isinstance(result.get("inProgress", False), bool))
        for item in result["messages"]:
            require(isinstance(item, dict) and item["role"] in ("user", "assistant")
                    and isinstance(item["text"], str) and item["text"].encode() and timestamp(item.get("timestampMs"))
                    and isinstance(item.get("truncated", False), bool)
                    and isinstance(item.get("abbreviated", False), bool)
                    and isinstance(item.get("comment", ""), str) and isinstance(item.get("pastedText", ""), str))
    elif op == "new_session" and "existingOnly" in params:
        require(string(result["token"]) and isinstance(result["extra"], list))
    elif op in ("foreground_session", "new_session"):
        require(session_id(result["id"]))
        if op == "new_session":
            require(result["cwd"] == params["cwd"] and result["fresh"] is True)
    elif op == "open_session" and params.get("board") is True:
        require(result.get("verified") is True or
                (result.get("verified") is False and result.get("launched") is True))
    elif op == "paste":
        if result.get("verified") is not True:
            raise ProtocolError("paste_unverified")
    elif op == "unread":
        ids = set(params["ids"])
        details = result.get("details", {})
        require(isinstance(details, dict))
        for sid, detail in details.items():
            require(sid in ids and isinstance(detail, dict) and set(detail) <= {"unreadSource", "sideSessions"})
            check_details(detail)
        require(isinstance(result["states"], dict) and all(
            sid in ids and (state is None or isinstance(state, bool))
            for sid, state in result["states"].items()))
    else:
        require(result["verified"] is True)
    return result


def operation_timeout(spec, operation):
    return spec.get("timeoutMs", {}).get(operation, 500 if operation == "revision" else 2000) / 1000


def checked_response(spec, operation, params, timeout):
    """Use the same wire and schema checks for verification and production."""
    response = exchange(spec, dict(protocolVersion=1, operation=operation, params=params), timeout)
    require(isinstance(response, dict) and type(response.get("protocolVersion")) is int
            and response["protocolVersion"] == 1 and (("error" in response) != ("result" in response)))
    if "error" in response:
        require(response["error"] in ERRORS)
    else:
        validate(operation, params, response["result"])
    return response


def invoke(spec, operation, timeout=None, **params):
    provider = spec["id"]
    if operation not in spec["capabilities"]:
        raise BatonError(f"{provider}: {operation} (unsupported)")
    if timeout is None:
        timeout = operation_timeout(spec, operation)
    stop, best_effort = deadline.get()
    remaining = stop - time.monotonic()
    if remaining <= 0:
        raise BatonError("Adapter の確認時間を超えました。")
    probe_limited = best_effort and remaining < timeout
    timeout = min(timeout, remaining)
    feature = {"foreground_session": "foreground", "paste": "composer_paste",
               "unread": "sidebar_unread", "read_messages": "local_store",
               "list_sessions": "local_store", "resolve_session": "local_store",
               "prepare_composer": "open_session",
               "check_composer": "new_session", "recover_composer": "composer_paste"}.get(operation, operation)
    if feature not in diagnostics.FEATURES:
        feature = "local_store"
    def record_failure(code, error):
        if code not in ("not_found", "unsupported"):
            error.diagnostic = diagnostics.record(provider, feature, operation, dict(
                stage=operation, expected="protocol v1", observed=code, message=str(error)))
        return error

    started = time.monotonic()
    response = None
    try:
        response = checked_response(spec, operation, params, timeout)
        diagnostics.record_paste_operation(operation, started, response)
        if "error" in response:
            code = response["error"]
            if operation == "resolve_session" and code == "not_found":
                raise SessionNotFound("会話が見つかりません。")
            if code == "composer_occupied":
                raise ComposerOccupied("入力欄を使用中")
            if code == "target_changed" and response.get("windowChanged") is True:
                raise TargetWindowChanged(f"{provider} の対象ウィンドウからフォーカスが移動したため、コピーせず中断しました。")
            if code == "target_changed" and operation == "paste" and "recover_composer" in spec["capabilities"]:
                raise SnapshotChanged("貼り付け前に会話表示が変わりました。")
            detailed = spec.get("errorDetails") and string(response.get("message"))
            if operation == "paste" and code == "paste_unverified":
                trace = response.get("pasteTrace")
                error = DeliveryUnknown(
                    response["message"] if detailed else f"{provider}: {operation} ({code})",
                    dispatched=isinstance(trace, dict) and trace.get("dispatched") is True,
                )
                if not detailed:
                    raise record_failure(code, error)
            elif detailed:
                error = BatonError(response["message"])
            else:
                raise ProtocolError(code)
            if detailed and isinstance(response.get("diagnostic"), str):
                error.diagnostic = response["diagnostic"]
            raise error
        result = response["result"]
    except ProtocolError as error:
        code = str(error)
    except subprocess.TimeoutExpired:
        code = "timeout"
    except (OSError, subprocess.SubprocessError):
        code = "process_error"
    except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
        code = "invalid_response"
    else:
        diagnostics.resolved(provider, feature, operation)
        return result
    if response is None:
        # A short receipt probe expiring says nothing about adapter health.
        if probe_limited and code == "timeout":
            raise BatonError("Adapter の確認時間を超えました。")
        diagnostics.record_paste_operation(operation, started, {"error": code})
    raise record_failure(code, BatonError(f"{provider}: {operation} ({code})"))
