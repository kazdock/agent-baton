"""One discovery policy for the CLI, inventory and native host."""

import json
import os
import sys
import tempfile
from pathlib import Path
import re
import stat

HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("BATON_STATE_DIR") or Path.home() / "Library/Application Support/Agent Baton").expanduser().resolve()
if os.environ.get("BATON_STATE_DIR"):
    os.environ["BATON_STATE_DIR"] = str(STATE)  # Workers change their working directory.
ROOTS = (HERE.parent / "adapters", STATE / "adapters")
OPERATIONS = {"diagnose", "list_sessions", "resolve_session", "read_messages", "foreground_session",
              "open_session", "new_session", "paste", "unread", "archive",
              "revision", "resolve_many", "recent_sessions", "receipt_candidates", "first_post_receipts", "latest_exchange", "linked_title",
              "prepare_composer", "check_composer", "recover_composer", "project_workspace"}


# IDs are also used as keys in JS inventory and route dictionaries.
RESERVED_IDS = {"baton", "constructor", "prototype", "tostring", "valueof", "hasownproperty",
                "isprototypeof", "propertyisenumerable", "tolocalestring"}


def manifest(folder):
    """Parse once for discovery and verification. Discovery skips invalid packages."""
    path = folder / "manifest.json"
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("manifest.json must be a regular file")
    with path.open("rb") as f:
        data = f.read(65537)
    if len(data) > 65536:
        raise ValueError("manifest.json exceeds 64 KiB")
    spec = json.loads(data.decode())
    if not isinstance(spec, dict):
        raise ValueError("manifest.json must be an object")
    key = spec.get("id")
    command = spec.get("command")
    caps = spec.get("capabilities")
    # Ignore retired v1 declarations so existing adapters remain discoverable.
    if isinstance(caps, list) and "rename" in caps:
        caps = spec["capabilities"] = [op for op in caps if op != "rename"]
        if isinstance(spec.get("timeoutMs"), dict):
            spec["timeoutMs"].pop("rename", None)
    spec.pop("deferredRename", None)
    bundles = spec.get("bundleIds", [])
    if type(spec.get("protocolVersion")) is not int or spec["protocolVersion"] != 1:
        raise ValueError("protocolVersion must be 1")
    if key != folder.name or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", key):
        raise ValueError("id must match the directory name and use 1–64 ASCII letters, digits, _ or -")
    if key.casefold() in RESERVED_IDS:
        raise ValueError("reserved id")
    if not isinstance(spec.get("name"), str) or not spec["name"].strip():
        raise ValueError("name must be a non-empty string")
    if not isinstance(command, list) or not command or not all(isinstance(a, str) and a and "\0" not in a for a in command):
        raise ValueError("command must be a non-empty argument array")
    if not isinstance(caps, list) or not caps or not all(isinstance(c, str) and c in OPERATIONS for c in caps):
        raise ValueError("capabilities must list known operations")
    if not isinstance(bundles, list) or not all(isinstance(b, str) and re.fullmatch(r"[\w.-]+", b, re.ASCII) for b in bundles):
        raise ValueError("invalid bundleIds")
    if spec.get("watchPaths"):
        raise ValueError("watchPaths is reserved")
    if type(spec.get("historyLimitMiB", 16)) is not int or not 1 <= spec.get("historyLimitMiB", 16) <= 64:
        raise ValueError("historyLimitMiB must be 1–64")
    if not isinstance(spec.get("timeoutMs", {}), dict) or any(
            op not in caps or type(ms) is not int or not 1 <= ms <= 90000 for op, ms in spec.get("timeoutMs", {}).items()):
        raise ValueError("timeoutMs must specify 1–90000 ms for declared operations")
    if "prepare_composer" in caps and not {"check_composer", "paste"}.issubset(caps):
        raise ValueError("prepare_composer requires check_composer and paste")
    for k in ("worker", "reconcileArchives", "sidebar", "starred", "errorDetails",
              "openRequiresAccessibility", "archiveRequiresAccessibility", "foregroundRequiresAccessibility"):
        if type(spec.get(k, False)) is not bool:
            raise ValueError(f"{k} must be boolean")
    if type(spec.get("order", 0)) is not int:
        raise ValueError("order must be an integer")
    for k in ("color", "legacyPeer", "archiveUnknownWarning", "sessionIdPrefix"):
        if not isinstance(spec.get(k, ""), str):
            raise ValueError(f"{k} must be a string")
    if not isinstance(spec.get("warnings", {}), dict) or any(
            v is not None and not isinstance(v, str) for v in spec.get("warnings", {}).values()):
        raise ValueError("warnings must map codes to strings or null")
    if spec.get("desktopCapture") not in (None, "current", "snapshot", "board-current"):
        raise ValueError("invalid desktopCapture")
    if spec.get("messageFormat", "plain") not in ("plain", "filtered", "markdown", "pasted"):
        raise ValueError("invalid messageFormat")
    if not isinstance(spec.get("appNames", []), list) or not all(
            isinstance(x, str) and "/" not in x for x in spec.get("appNames", [])):
        raise ValueError("appNames must list application names without slashes")
    spec["name"].encode()
    executable = Path(command[0])
    if not executable.is_absolute():
        executable = (folder / executable).resolve()
        if folder.resolve() not in executable.parents:
            raise ValueError("command[0] resolves outside the adapter directory")
    return dict(spec, command=[str(executable), *command[1:]], directory=str(folder),
                bundled=folder.parent == ROOTS[0], bundleIds=bundles, capture="foreground_session")


def _load():
    providers = {}
    seen, bundles = set(), set()
    for root in ROOTS:
        try:
            folders = sorted(root.iterdir())
        except OSError:
            continue
        for folder in folders:
            try:
                spec = manifest(folder)
            except (OSError, ValueError, TypeError, RecursionError, RuntimeError):
                continue
            if not spec or spec["id"].casefold() in seen:
                continue
            ids = {b.lower() for b in spec["bundleIds"]}
            if ids & bundles:
                continue
            seen.add(spec["id"].casefold())
            bundles.update(ids)
            providers[spec["id"]] = spec
    return dict(sorted(providers.items(), key=lambda item: (
        not item[1]["bundled"], item[1].get("order", 0))))


SETTINGS = ROOTS[-1].parent / "adapters.json"


def settings_revision():
    try:
        info = SETTINGS.stat()
        return info.st_ino, info.st_mtime_ns
    except OSError:
        return None


SETTINGS_REVISION = settings_revision()
INSTALLED = _load()


def preferences():
    try:
        rows = json.loads(SETTINGS.read_text(encoding="utf-8"))
        if isinstance(rows, list):
            return {row["id"]: (row.get("bundled"), row["state"]) for row in rows if isinstance(row, dict)
                    and isinstance(row.get("id"), str) and row.get("state") in ("visible", "hidden", "disabled")}
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def configured(saved):
    for key in dict.fromkeys([*saved, *INSTALLED]):
        if key not in INSTALLED:
            continue
        spec = INSTALLED[key]
        origin, state = saved.get(key, (None, "visible" if spec["bundled"] else "disabled"))
        if origin is not None and origin != spec["bundled"]:
            state = "visible" if spec["bundled"] else "disabled"
        if state == "visible" and "list_sessions" not in spec["capabilities"]:
            state = "hidden"
        yield key, dict(spec, state=state)


def save(rows):
    if not isinstance(rows, list):
        raise ValueError("設定形式が不正です。")
    changes = {}
    for row in rows:
        key, state = row["id"], row["state"]
        if key not in INSTALLED or key in changes or state not in ("visible", "hidden", "disabled"):
            raise ValueError("Adapter 一覧を再スキャンしてください。")
        changes[key] = INSTALLED[key]["bundled"], state
    # Keep preferences for temporarily uninstalled adapters.
    merged = {**changes, **{k: v for k, v in preferences().items() if k not in changes}}
    SETTINGS.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=SETTINGS.parent, delete=False, mode="w") as out:
        json.dump([dict(id=k, state=v, bundled=origin) for k, (origin, v) in merged.items()], out)
    os.replace(out.name, SETTINGS)
    return merged


REGISTRY = {k: v for k, v in configured(preferences()) if v["state"] != "disabled"}
PROVIDERS = tuple(REGISTRY)
PROVIDER_ORDER = {key: index for index, key in enumerate(PROVIDERS)}

if __name__ == "__main__":
    import diagnostics
    if "--save" in sys.argv:
        saved = save(json.load(sys.stdin))
    elif "--rescan" in sys.argv:
        # Publish a fresh revision even when only the adapter code changed.
        saved = save([])
    else:
        saved = preferences()
    print(json.dumps([dict(id=k, name=p.get("name", k), state=p["state"], bundleIds=p["bundleIds"],
                           desktopCapture=p.get("desktopCapture"), capabilities=p["capabilities"],
                           reconcileArchives=p.get("reconcileArchives", False),
                           archiveRequiresAccessibility=p.get("archiveRequiresAccessibility", False),
                           openRequiresAccessibility=p.get("openRequiresAccessibility", False),
                           directory=None if p["bundled"] else p["directory"],
                           warnings=p.get("warnings", {}), archiveUnknownWarning=p.get("archiveUnknownWarning"),
                           color=p.get("color"), sidebar=p.get("sidebar", False), starred=p.get("starred", False),
                           foregroundRequiresAccessibility=p.get("foregroundRequiresAccessibility", False),
                           projectWorkspace="project_workspace" in p["capabilities"], diagnostics=diagnostics.outstanding(k))
                      for k, p in configured(saved)]))
