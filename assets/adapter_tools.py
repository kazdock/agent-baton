"""Authoring commands. The verifier executes a trusted package without enabling it."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

import external
import providers
from dialogue import Dialogue

BACKEND = providers.HERE
RESOURCES = BACKEND.parent
SKILL = RESOURCES / "skills/agent-baton-adapter"
EN = os.environ.get("BATON_LANGUAGE") == "en"
STATUS = {"pass": "Pass", "fail": "Fail", "unsupported": "Unsupported", "unverified": "Unverified"} if EN else {"pass": "合格", "fail": "失敗", "unsupported": "未対応", "unverified": "未検証"}


def environment():
    return {k: str(v) for k, v in dict(
        backendDir=BACKEND, contractDoc=RESOURCES / "docs/adapter-v1.md",
        bundledAdaptersDir=providers.ROOTS[0], userAdaptersDir=providers.ROOTS[1],
        diagnosticsDir=providers.STATE / "diagnostics", settingsFile=providers.SETTINGS,
        skillDir=SKILL, stateDir=providers.STATE).items()}


def install_skill(args):
    links = [Path.home() / base / SKILL.name for base in (".agents/skills", ".claude/skills")]

    def state(link):
        if not link.is_symlink():
            return "conflict" if link.exists() else "missing"
        try:
            target = link.resolve()
        except (RuntimeError, OSError):
            return "conflict"
        if target == SKILL:
            return "installed" if (target / "SKILL.md").is_file() else "broken"
        # A different user-authored skill must never be unlinked.
        if target.parts[-2:] == SKILL.parts[-2:] and (
                (target.parent.parent / "docs/adapter-v1.md").is_file() or not target.exists()):
            return "outdated"
        return "conflict"

    try:
        if not args.status:
            if any(state(link) == "conflict" for link in links):
                raise ValueError("既存の同名 Skill を保護しました。登録先を確認してください。")
            if not args.uninstall and not (SKILL / "SKILL.md").is_file():
                raise ValueError("Skill が同梱されていません。")
            for link in links:
                if args.uninstall:
                    if link.is_symlink():
                        link.unlink()
                elif state(link) == "missing":
                    link.parent.mkdir(parents=True, exist_ok=True)
                    link.symlink_to(SKILL)
                elif state(link) == "outdated":
                    with tempfile.TemporaryDirectory(dir=link.parent) as tmp:
                        new = Path(tmp) / SKILL.name
                        new.symlink_to(SKILL)
                        new.replace(link)
    except (OSError, ValueError) as exc:
        return {"error": str(exc)}, 1
    return {"installed": all(state(link) == "installed" for link in links),
            "links": {str(link): state(link) for link in links}}, 0


def package(target):
    path = Path(target).expanduser().absolute()
    if "/" not in target and target not in (".", ".."):
        paths = [root / target for root in providers.ROOTS]
        path = next((p for p in paths if p.is_dir()), path if path.is_dir() else paths[-1])
    spec = providers.manifest(path)
    exe = Path(spec["command"][0])
    if not exe.is_file() or not os.access(exe, os.X_OK):
        raise ValueError("command[0] is not executable: " + str(exe))
    bundles = {b.lower() for b in spec["bundleIds"]}
    for key, existing in providers.INSTALLED.items():
        if Path(existing["directory"]).samefile(path):
            continue
        # A working copy replaces the same user package when installed.
        if key == spec["id"] and not existing["bundled"] and not spec["bundled"]:
            continue
        if key.casefold() == spec["id"].casefold():
            raise ValueError("id conflicts with " + existing["directory"])
        if bundles.intersection(b.lower() for b in existing["bundleIds"]):
            raise ValueError("bundleIds conflict with " + key)
    return spec


def finish_worker(key):
    channel = external.channels.pop(key, None)
    if not channel or not channel.child:
        raise external.ProtocolError("worker not running")
    child = channel.child
    try:
        child.stdin.close()
        if child.wait(timeout=2) != 0 or child.stdout.read(1) != b"":
            raise external.ProtocolError("nonzero exit, extra stdout or inherited pipe")
    finally:
        channel.stop()


class Verification:
    def __init__(self):
        self.checks = {}

    def record(self, name, status, detail="", started=None):
        check = self.checks[name] = dict(status=status)
        if detail:
            check["detail"] = detail
        if started is not None:
            check["elapsedMs"] = round((time.monotonic() - started) * 1000, 1)

    def probe(self, op, *, label=None, expect=(), **params):
        if op not in self.caps and not expect:
            return
        name = label or op
        start = time.monotonic()
        try:
            timeout = external.operation_timeout(self.spec, op)
            reply = external.checked_response(self.spec, op, params, timeout)
            if "error" in reply:
                error = reply["error"]
                if error in expect:
                    self.record(name, "pass", error, start)
                elif not expect and error in ("unavailable", "permission_denied", "target_changed", "composer_occupied"):
                    self.record(name, "unverified", error, start)
                else:
                    self.record(name, "fail", error, start)
                return
            external.require(not expect)
            result = reply["result"]
            self.record(name, "pass", started=start)
            return result
        except external.ProtocolError as exc:
            detail = str(exc)
        except json.JSONDecodeError:
            detail = "stdout must contain only the v1 JSON response"
        except KeyError as exc:
            detail = "missing required response field " + str(exc)
        except (ValueError, OSError, TypeError, RecursionError, OverflowError, subprocess.SubprocessError) as exc:
            detail = type(exc).__name__
        self.record(name, "fail", detail, start)

    def history(self, sid):
        first = self.probe("read_messages", id=sid)
        if not first:
            return
        revision = self.probe("revision", id=sid)
        second = self.probe("read_messages", id=sid, label="repeat")
        if not second:
            return
        if first["revision"] != second["revision"]:
            self.record("consistency", "unverified", "revision changed during verification")
            return
        if revision and revision["revision"] != first["revision"]:
            self.record("consistency", "fail", "revision differs from stable read_messages")
            return
        if any(first.get(k) != second.get(k) for k in ("messages", "completeness")):
            self.record("consistency", "fail", "same revision returned different history")
            return
        self.record("consistency", "pass")
        rows = first["messages"]
        if first["completeness"] != "full" or not rows or any(m.get("truncated") for m in rows):
            self.record("transfer", "unverified", "requires non-empty complete history")
            return
        graph = Dialogue()
        for i, m in enumerate(rows):
            graph.add(i, [i-1] if i else [], text=m["text"], origin=(self.spec["id"], sid, m["role"]))
        self.record("transfer", "pass" if graph.render() else "fail", "in-memory only")

    def run(self, spec, args):
        self.spec = spec
        self.caps = spec["capabilities"]
        for op in sorted(providers.OPERATIONS):
            self.record(op, "unverified" if op in self.caps else "unsupported")
        if "paste" in self.caps and external.operation_timeout(spec, "paste") < 5:
            self.record("paste_timeout", "unverified",
                        "ax-paste を使う場合は復元時間を含めて timeoutMs.paste に余裕を持たせてください")
        listing = self.probe("list_sessions", includeArchived=False)
        ids = [row["id"] for row in listing["sessions"]] if listing else []
        sid = args.session or args.open or args.paste_probe or (ids[0] if ids else None)
        if sid:
            self.probe("resolve_session", id=sid)
            self.probe("latest_exchange", id=sid)
            self.history(sid)
            if "read_messages" not in self.caps:
                self.probe("revision", id=sid)
            self.probe("resolve_many", ids=[sid], board=False)
            self.probe("linked_title", id=sid, confirmed=[])
        self.probe("unread", ids=[sid] if sid else [])
        self.probe("foreground_session", pid=None)
        self.probe("recent_sessions")
        if "resolve_session" in self.caps:
            self.probe("resolve_session", label="missing_session", expect=("not_found", "unavailable"),
                       id=spec.get("sessionIdPrefix", "") + str(uuid.uuid4()))
        self.probe("verify_unknown_operation", label="unknown_operation", expect=("unsupported",))
        if spec.get("worker"):
            self.probe("verify_unknown_operation", label="worker_repeat", expect=("unsupported",))
        if args.open:
            self.probe("open_session", id=args.open, **({"board": False} if spec["bundled"] else {}))
        if args.paste_probe and (not args.open or self.checks["open_session"]["status"] == "pass"):
            self.probe("paste", id=args.paste_probe, body="Agent Baton test " + uuid.uuid4().hex[:8],
                       previous=[], fresh=False, retry=False)
        if spec.get("worker"):
            try:
                finish_worker(spec["id"])
                self.record("worker_eof", "pass")
            except (external.ProtocolError, OSError, subprocess.TimeoutExpired) as exc:
                self.record("worker_eof", "fail", type(exc).__name__)

    def report(self):
        counts = {s: sum(c["status"] == s for c in self.checks.values()) for s in STATUS}
        return dict(counts=counts, checks=self.checks), int(counts["fail"] > 0)


def verify(args):
    test = Verification()
    try:
        spec = package(args.target)
    except (ValueError, OSError, TypeError, RuntimeError) as exc:
        test.record("manifest", "fail", str(exc))
        return test.report()
    test.record("manifest", "pass")
    # Keep HOME intact for reading the target app's real logs. Only Baton state
    # is disposable. The parent uses raw exchange (no persistent diagnostics).
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        if not spec["bundled"]:
            (root / "adapters").mkdir()
            (root / "adapters" / spec["id"]).symlink_to(spec["directory"])
            (root / "adapters.json").write_text(json.dumps([dict(id=spec["id"], state="hidden")]))
        old = os.environ.get("BATON_STATE_DIR")
        os.environ["BATON_STATE_DIR"] = tmp
        try:
            test.run(spec, args)
        finally:
            external.shutdown()
            if old is None:
                del os.environ["BATON_STATE_DIR"]
            else:
                os.environ["BATON_STATE_DIR"] = old
    return test.report()


def main(argv):
    parser = argparse.ArgumentParser(prog="baton adapter")
    commands = parser.add_subparsers(dest="command", required=True)
    env = commands.add_parser("env")
    check = commands.add_parser("verify", help="Verify a trusted adapter" if EN else "信頼できる Adapter を実行して検証")
    check.add_argument("target")
    for option in ("--session", "--open", "--paste-probe"):
        check.add_argument(option)
    install = commands.add_parser("install-skill")
    action = install.add_mutually_exclusive_group()
    action.add_argument("--status", action="store_true")
    action.add_argument("--uninstall", action="store_true")
    for sub in (env, check, install):
        sub.add_argument("--json", action="store_true")
    inspect = commands.add_parser("ax-inspect")
    inspect.add_argument("--bundle-id", required=True)
    inspect.add_argument("--pid", type=int)
    inspect.add_argument("--max-depth", type=int, default=8)
    inspect.add_argument("--redact", action="store_true")
    args = parser.parse_args(argv)
    if args.command == "ax-inspect":
        cmd = [BACKEND / "desktop", "ax-inspect", "--bundle-id", args.bundle_id,
               "--max-depth", str(args.max_depth)]
        if args.pid is not None:
            cmd.extend(["--pid", str(args.pid)])
        if args.redact:
            cmd.append("--redact")
        try:
            return subprocess.run(cmd, timeout=15).returncode
        except (OSError, subprocess.TimeoutExpired) as exc:
            sys.exit(str(exc))
    if args.command == "verify":
        if any(value is not None and not external.session_id(value)
               for value in (args.session, args.open, args.paste_probe)):
            parser.error("invalid session id")
        if args.open and args.paste_probe and args.open != args.paste_probe:
            parser.error("--open and --paste-probe must target the same session")
        result, code = verify(args)
    elif args.command == "install-skill":
        result, code = install_skill(args)
    else:
        result, code = environment(), 0
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    elif "checks" in result:
        for name, row in result["checks"].items():
            print(STATUS[row["status"]], name, row.get("detail", ""))
    else:
        for key, value in result.items():
            print(key, value)
    return code
