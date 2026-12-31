"""Local, content-free evidence from the harness contract that actually failed."""
import contextlib
from contextvars import ContextVar
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import plistlib
import tempfile
import time

from providers import INSTALLED as REGISTRY, STATE

read_only = ContextVar("read_only", default=False)
active_attempt = ContextVar("paste_attempt", default=None)
ROOT = STATE / "diagnostics"
FEATURES = {"foreground", "open_session", "new_session", "composer_paste", "archive",
            "sidebar_unread", "local_store"}


def plist(path):
    try:
        with path.open("rb") as file:
            return plistlib.load(file)
    except (OSError, ValueError, plistlib.InvalidFileException):
        return {}


def version(info):
    return " ".join(str(v) for v in (info.get("CFBundleShortVersionString"), info.get("CFBundleVersion")) if v)


def provider_version(provider):
    spec = REGISTRY[provider]
    for parent in (Path.home() / "Applications", Path("/Applications")):
        for name in spec.get("appNames", [provider]):
            info = plist(parent / (name + ".app") / "Contents/Info.plist")
            if "appNames" in spec and info.get("CFBundleIdentifier", "").lower() not in spec["bundleIds"]:
                continue
            if v := version(info):
                return v
    return None


@contextlib.contextmanager
def locked():
    # Lock the directory inode: replacing/unlinking a report must not replace its lock.
    fd = os.open(ROOT, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def path_for(provider, feature):
    assert provider in REGISTRY and feature in FEATURES
    return ROOT / f"{provider}__{feature}.json"


def read(path):
    try:
        value = json.loads(path.read_bytes())
        if (isinstance(value, dict) and value.get("schema") == "agent-baton.diagnostic.v1"
                and isinstance(value.get("message"), str) and value.get("feature") in FEATURES
                and all(type(value.get(k)) is int for k in ("firstSeenAtMs", "lastSeenAtMs", "count"))):
            return value
    except (OSError, TypeError, ValueError):
        pass
    return {}


def deployment_ms():
    # Both local and remote builds stamp this resource, including dirty builds
    # with the same commit and marketing version. Legacy reports already have times.
    try:
        metadata = Path(__file__).resolve().parent.parent / "deploy-metadata.json"
        stamp = json.loads(metadata.read_bytes())["installed_at"]
        return int(datetime.fromisoformat(stamp).timestamp() * 1000)
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return 0


def outdated(report, deployed):
    if not deployed:
        return False
    # Compare build identities even if the old process reported during the build.
    if type(report.get("batonBuildMs")) is int:
        return report["batonBuildMs"] < deployed
    return report["lastSeenAtMs"] < deployed


def dismiss(provider, report):
    feature = report.get("feature") if isinstance(report, dict) else None
    if not isinstance(feature, str) or feature not in FEATURES or report.get("provider") != provider:
        raise ValueError("診断の対象が不正です。")
    if not ROOT.is_dir():
        return True
    path = path_for(provider, feature)
    with locked():
        # A background scan may have reported another failure since the panel opened.
        if not path.exists():
            return True
        if read(path) != report:
            return False
        path.unlink(missing_ok=True)
        return True


def record(provider, feature, operation, raw):
    if read_only.get():
        return
    # Callers construct raw from fixed contract labels and structural observations.
    # Never pass an AX tree, exception text, request, or response to this function.
    path = path_for(provider, feature)
    now = time.time_ns() // 1_000_000
    deployed = deployment_ms()
    report = dict(schema="agent-baton.diagnostic.v1", provider=provider, feature=feature,
                  providerVersion=provider_version(provider), operation=operation,
                  batonVersion=version(plist(Path(__file__).resolve().parents[2] / "Info.plist")) or "development",
                  macOSVersion=plist(Path("/System/Library/CoreServices/SystemVersion.plist")).get("ProductVersion"),
                  stage=raw["stage"], expected=raw["expected"], observed=raw["observed"],
                  message=raw["message"], firstSeenAtMs=now, lastSeenAtMs=now, count=1)
    if deployed:
        report["batonBuildMs"] = deployed
    try:
        ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        with locked():
            old = read(path)
            if (old.get("stage") == report["stage"] and old.get("providerVersion") == report["providerVersion"]
                    and not outdated(old, deployed)):
                report.update(firstSeenAtMs=old["firstSeenAtMs"], count=old["count"] + 1)
            with tempfile.NamedTemporaryFile(mode="w", dir=ROOT, delete=False) as file:
                try:
                    json.dump(report, file, ensure_ascii=False)
                    file.flush()
                    os.replace(file.name, path)
                finally:
                    Path(file.name).unlink(missing_ok=True)
    except (OSError, ValueError, KeyError, TypeError):
        pass  # Diagnostic storage must never interrupt a transfer.
    return json.dumps(report, ensure_ascii=False, indent=2)


def resolved(provider, feature, stage=None):
    if read_only.get():
        return
    path = path_for(provider, feature)
    if path.exists():
        try:
            with locked():
                if stage is None or read(path).get("stage") == stage:
                    path.unlink(missing_ok=True)
        except OSError:
            pass


def outstanding(provider):
    if not ROOT.is_dir():
        return []
    reports = []
    try:
        with locked():
            paths = list(ROOT.glob(f"{provider}__*.json"))
            current = provider_version(provider) if paths else None
            deployed = deployment_ms() if paths else 0
            for path in paths:
                item = read(path)
                if not item:
                    continue
                if outdated(item, deployed) or (
                        current and item.get("providerVersion") and current != item["providerVersion"]):
                    path.unlink(missing_ok=True)
                    continue
                reports.append(item)
    except OSError:
        pass
    return sorted(reports, key=lambda row: row["lastSeenAtMs"], reverse=True)


def error_output(error):
    report = getattr(error, "diagnostic", None)
    if report and os.environ.get("BATON_DIAGNOSTIC_ERRORS") == "1":
        return json.dumps(dict(message=str(error), diagnostic=report), ensure_ascii=False)
    return str(error)


# Unlike outstanding contract warnings, completed attempts survive the next success.
@contextlib.contextmanager
def paste_attempt(provider, fresh, retry):
    if provider not in ("Codex", "Antigravity", "Claude"):
        yield
        return
    start = time.monotonic()
    row = dict(timeMs=int(time.time() * 1000), provider=provider, fresh=fresh, retry=retry,
               operations=[], result="failed")
    token = active_attempt.set(row)
    try:
        yield row
    finally:
        active_attempt.reset(token)
        row["elapsedMs"] = int((time.monotonic() - start) * 1000)
        # A contended or unwritable log must not block delivery.
        with contextlib.suppress(OSError):
            with (STATE / "paste-attempts.jsonl").open("a+b") as log:
                fcntl.flock(log, fcntl.LOCK_EX | fcntl.LOCK_NB)
                os.fchmod(log.fileno(), 0o600)
                log.seek(0)
                lines = log.readlines()[-99:]
                log.seek(0)
                log.truncate()
                log.writelines(lines)
                log.write((json.dumps(row, separators=(",", ":")) + "\n").encode())


PASTE_MISMATCH_STAGES = {
    "antigravity.branch_picker",
    "antigravity.composer",
    "antigravity.composer_card_layout",
    "antigravity.composer_empty_control",
    "antigravity.execution_target",
    "antigravity.navigation",
    "antigravity.new_chat_controls",
    "antigravity.new_composer",
    "antigravity.new_control",
    "antigravity.new_target",
    "antigravity.paste",
    "antigravity.paste_verification",
    "antigravity.project_menu",
    "antigravity.project_picker",
    "antigravity.search_dialog",
    "antigravity.search_trigger",
    "antigravity.sidebar_container",
    "antigravity.sidebar_row",
    "antigravity.worktree_menu",
    "ax-paste",
    "claude.archive_controls",
    "claude.composer",
    "claude.focus",
    "claude.folder_close",
    "claude.folder_hover",
    "claude.folder_menu",
    "claude.folder_path",
    "claude.folder_position",
    "claude.folder_tooltip",
    "claude.folder_wait",
    "claude.new_chat_environment",
    "claude.new_folder",
    "claude.paste",
    "claude.paste_verification",
    "claude.prompt_composer",
    "claude.sidebar_container",
    "claude.sidebar_row",
    "claude.workspace_trust",
    "codex.archive_controls",
    "codex.composer",
    "codex.conversation_chrome",
    "codex.new_chat_controls",
    "codex.paste",
    "codex.paste_verification",
    "codex.user_message_row",
    "new_chat.control",
    "new_chat.focus",
    "new_chat.launch",
    "new_chat.prepare",
    "new_chat.wait",
}


def record_paste_operation(operation, started, response):
    row = active_attempt.get()
    if row is None or operation not in ("prepare_composer", "new_session", "check_composer", "recover_composer", "paste"):
        return
    item = dict(operation=operation, elapsedMs=int((time.monotonic() - started) * 1000))
    row["operations"].append(item)
    # Only fixed names and typed numeric values may cross from an adapter into the log.
    trace = response.get("pasteTrace")
    if isinstance(trace, dict):
        phases = ("target", "field", "layout", "focus", "draft", "recheck", "verify")
        if trace.get("stage") in phases:
            item["stage"] = trace["stage"]
        mismatch = trace.get("mismatchStage")
        if isinstance(mismatch, str) and mismatch in PASTE_MISMATCH_STAGES:
            item["mismatchStage"] = mismatch
        for key in ("clicked", "dispatched"):
            if type(trace.get(key)) is bool:
                item[key] = trace[key]
        for key in ("retries", "exit"):
            if type(trace.get(key)) is int:
                item[key] = trace[key]
        ms = trace.get("ms")
        if isinstance(ms, dict):
            item["ms"] = {k: ms[k] for k in phases if type(ms.get(k)) is int}
    if "error" in response:
        item["error"] = response["error"]
