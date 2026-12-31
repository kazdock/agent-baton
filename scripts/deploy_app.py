"""Build and install the Developer ID signed macOS board."""
import argparse
import hashlib
import ctypes
import fcntl
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timezone
from typing import Optional

ROOT = Path(__file__).resolve().parents[1]
APP_NAME = "Agent Baton.app"
DEFAULT_INSTALL_DIR = Path("/Applications")
BUNDLE_ID = "com.kazuhideoki.agentbaton"
HELPER = Path("Contents/Resources/backend/desktop")
METADATA = Path("Contents/Resources/deploy-metadata.json")
LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"


@dataclass(frozen=True)
class DeployMetadata:
    commit: str
    branch: Optional[str]
    subject: str
    worktree: str
    dirty: bool
    installed_at: str
    git_common_dir: Optional[str] = None
    linked_worktree_id: Optional[str] = None
    source_digest: Optional[str] = None
    builtin_adapters: Optional[list] = None


PACKAGES = Path("Contents/Resources/adapters")


def selection(prepared=None):
    available = sorted(p.parent.name for p in (ROOT / "adapters").glob("*/manifest.json"))
    option = os.environ.get("BUILTIN_ADAPTERS")
    if option is None:
        ids = available if prepared is None else prepared
    elif option == "none":
        ids = []
    else:
        ids = sorted(part.strip() for part in option.split(","))
    if (not isinstance(ids, list) or not all(isinstance(key, str) and key in available and
            re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", key) for key in ids)
            or len(set(ids)) != len(ids) or prepared is not None and ids != prepared):
        raise ValueError("BUILTIN_ADAPTERS が不正、または準備時の選択と一致しません。")
    return ids


def package_files(root, ids):
    files = {}
    for key in ids:
        folder = root / key
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError(f"Invalid adapter directory: {key}")
        for path in folder.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Unexpected link: {path}")
            if path.is_file() and (path.name == "manifest.json" or path.suffix == ".py"):
                files[path.relative_to(root)] = path.read_bytes()
        if json.loads(files.get(Path(key, "manifest.json"), b"{}")).get("id") != key or Path(key, "adapter.py") not in files:
            raise ValueError(f"Invalid adapter package: {key}")
    return files


BUNDLE_RESOURCES = ("LICENSE", "THIRD_PARTY_NOTICES.txt",
                    "skills/agent-baton-adapter/SKILL.md",
                    "docs/adapter-v1.md", "shared/backend-en.json")


def bundle_adapters(app, ids):
    target = app / PACKAGES
    if target.exists():
        shutil.rmtree(target)
    for name, content in package_files(ROOT / "adapters", ids).items():
        dest = target / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)


def check_resources(app, ids):
    for source in (ROOT / "assets").glob("*.py"):
        packaged = app / HELPER.parent / source.name
        if packaged.is_symlink() or not packaged.is_file() or packaged.read_bytes() != source.read_bytes():
            raise ValueError(f"Missing or mismatched backend module: {source.name}")
    for name in BUNDLE_RESOURCES:
        packaged = app / "Contents/Resources" / name
        if packaged.is_symlink() or not packaged.is_file() or packaged.read_bytes() != (ROOT / name).read_bytes():
            raise ValueError(f"Missing or mismatched bundle resource: {name}")
    root = app / PACKAGES
    if ids is None or root.is_symlink() or (sorted(p.name for p in root.iterdir()) if root.exists() else []) != ids:
        raise ValueError("Bundled adapter selection does not match metadata")
    if package_files(root, ids) != package_files(ROOT / "adapters", ids):
        raise ValueError("Adapter contents do not match this checkout")


def git(*args, worktree=None, check=True):
    return subprocess.run(["git", "--no-optional-locks", "-C", worktree or ROOT, *args],
                          capture_output=True, text=True, encoding="utf-8", errors="surrogateescape", check=check)


def is_dirty(worktree):
    return bool(git("-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=normal",
                    worktree=worktree).stdout)


def git_common_dir(worktree):
    path = git("rev-parse", "--git-common-dir", worktree=worktree).stdout.rstrip("\n")
    return str((worktree / path).resolve())


def deployment_metadata():
    header = git("show", "--no-show-signature", "-s", "--format=%H%x00%s", "HEAD").stdout
    commit, subject = header.rstrip("\n").split("\0", 1)
    branch = git("symbolic-ref", "--quiet", "HEAD", check=False)
    if branch.returncode != 1:  # A detached HEAD has no branch.
        branch.check_returncode()
    name = branch.stdout.rstrip("\n")[len("refs/heads/"):] or None
    common_dir = git_common_dir(ROOT)
    git_dir = Path(git("rev-parse", "--absolute-git-dir").stdout.rstrip("\n")).resolve()
    worktree_id = git_dir.name if git_dir.parent == Path(common_dir) / "worktrees" else None
    return DeployMetadata(commit, name, subject, str(ROOT), is_dirty(ROOT), datetime.now(timezone.utc).isoformat(),
                          common_dir, worktree_id, builtin_adapters=selection())


def build_input_digest(ids):
    """Fingerprint the application sources on either side of a build."""
    result = hashlib.sha256()
    result.update(json.dumps(ids).encode())
    files = [ROOT / name for name in ("Makefile", "scripts/check_stages.py", "scripts/deploy_app.py")]
    files.extend(ROOT / name for name in BUNDLE_RESOURCES)
    for base in ("app", "shared", "assets", "adapters", "native"):
        for directory, children, names in os.walk(ROOT / base):
            children[:] = sorted(child for child in children
                                 if child not in {"node_modules", "dist", "__pycache__"} and not child.startswith(".env")
                                 and Path(directory, child) not in {ROOT / "app/src-tauri/gen", ROOT / "app/src-tauri/target"})
            for name in sorted(names):
                if name == ".npmrc" or name.startswith(".env"):
                    continue
                path = Path(directory) / name
                if path != ROOT / "assets/desktop" and name != ".DS_Store" and not name.endswith(".tsbuildinfo"):
                    files.append(path)
    for path in sorted(set(files)):
        result.update(os.fsencode(path.relative_to(ROOT)) + b"\0")
        result.update(hashlib.sha256(path.read_bytes()).digest())
    return result.hexdigest()


def read_metadata(app):
    try:
        raw = (app / METADATA).read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    return parse_metadata(raw)


def parse_metadata(raw):
    try:
        data = DeployMetadata(**json.loads(raw))
    except TypeError as error:
        raise ValueError("配備メタデータの形式が不正です。") from error
    if (not isinstance(data.commit, str) or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", data.commit)
            or (data.branch is not None and not isinstance(data.branch, str))
            or not isinstance(data.subject, str) or not isinstance(data.worktree, str)
            or not Path(data.worktree).is_absolute() or not isinstance(data.dirty, bool)
            or not isinstance(data.installed_at, str)
            or (data.git_common_dir is not None and (not isinstance(data.git_common_dir, str)
                                                     or not Path(data.git_common_dir).is_absolute()))
            or (data.linked_worktree_id is not None and (not data.git_common_dir
                                                        or not isinstance(data.linked_worktree_id, str)
                                                        or data.linked_worktree_id in ("", ".", "..")
                                                        or "/" in data.linked_worktree_id))):
        raise ValueError("配備メタデータの形式が不正です。")
    return data


def origin_worktree(installed):
    if installed.linked_worktree_id is None:
        return Path(installed.worktree)
    # Git updates this pointer when a linked worktree is moved.
    git_dir = Path(installed.git_common_dir) / "worktrees" / installed.linked_worktree_id
    try:
        pointer = (git_dir / "gitdir").read_text(encoding="utf-8", errors="surrogateescape").rstrip("\n")
    except FileNotFoundError:
        return None
    return (git_dir / pointer).parent.resolve()


def overwrite_reason(installed, candidate):
    same_repository = installed.git_common_dir is not None and installed.git_common_dir == candidate.git_common_dir
    same_worktree = installed.worktree == candidate.worktree
    if installed.linked_worktree_id is not None:
        same_worktree = installed.linked_worktree_id == candidate.linked_worktree_id
    if (installed.branch is not None and (installed.git_common_dir is None or same_repository)
            and same_worktree and installed.branch == candidate.branch):
        return None

    required_commit = installed.commit
    if installed.dirty:
        origin = origin_worktree(installed)
        origin_head = None
        if (origin is not None and (origin / ".git").exists()
                and (installed.git_common_dir is None or git_common_dir(origin) == installed.git_common_dir)):
            checkout = git("rev-parse", "--show-toplevel", "HEAD", worktree=origin).stdout
            top, origin_head = checkout.rstrip("\n").rsplit("\n", 1)
            if Path(top).resolve() != origin:
                raise ValueError(f"配備元の Git チェックアウトを確認できませんでした。{origin}")
            if is_dirty(origin):
                return "配備元の worktree に未コミット変更が残っています。"

        # A clean origin may have committed the changes after the dirty install.
        if installed.branch is not None and (origin_head or same_repository):
            tip = git("rev-parse", "--verify", "--quiet", f"refs/heads/{installed.branch}^{{commit}}",
                      worktree=origin if origin_head else ROOT, check=False)
            if tip.returncode != 1:
                tip.check_returncode()
                required_commit = tip.stdout.strip()
        # The changes may have been committed after switching branches or detaching HEAD.
        if required_commit == installed.commit and origin_head:
            required_commit = origin_head

    # A reset of the origin must not weaken the check against the deployed commit.
    for commit in dict.fromkeys((installed.commit, required_commit)):
        ancestry = git("merge-base", "--is-ancestor", commit, candidate.commit, check=False)
        if ancestry.returncode == 1:
            return f"上書きに必要なコミット {commit} がビルド元の履歴にありません。"
        if ancestry.returncode != 0:
            return f"コミット {commit} をビルド元の履歴で確認できませんでした。\n{ancestry.stderr.strip()}"
    return None


def check_install(directory, candidate, force):
    dest = directory / APP_NAME
    if not os.path.lexists(dest):
        return False
    check_bundle(dest)
    if force:
        return True

    installed = None
    try:
        installed = read_metadata(dest)
        reason = overwrite_reason(installed, candidate) if installed else None
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        reason = f"配備情報を確認できませんでした。\n{error}"
    if reason:
        details = ""
        if installed:
            dirty = "あり" if installed.dirty else "なし"
            details = (f"配備済みコミット　{installed.commit}  {installed.subject}\n"
                       f"配備元ブランチ　{installed.branch or 'detached HEAD'}\n"
                       f"配備元 worktree　{installed.worktree}\n"
                       f"配備時の未コミット変更　{dirty}\n")
        command = "make install FORCE=1"
        if directory != DEFAULT_INSTALL_DIR:
            command += f" INSTALL_DIR={shlex.quote(str(directory))}"
        raise ValueError(f"{dest} の上書きを中止しました。\n{reason}\n{details}"
                         f"意図的に上書きする場合は {command} を実行してください。")
    return True


def resolve_identity(listing, requested):
    identities = re.findall(r'^\s*\d+\) ([0-9A-F]{40}) "(Developer ID Application: [^"]+)"$', listing, re.M)
    matches = [(key, name) for key, name in identities if not requested or requested in (key, name)]
    if len(matches) != 1:
        raise ValueError("有効な Developer ID Application 証明書を1件選んでください（SIGNING_IDENTITY に名前または SHA-1 を指定）。")
    return matches[0]


def check_bundle(app):
    if app.is_symlink():
        raise ValueError(f"配備先がシンボリックリンクです: {app}")
    with (app / "Contents/Info.plist").open("rb") as info:
        if plistlib.load(info).get("CFBundleIdentifier") != BUNDLE_ID:
            raise ValueError(f"Bundle ID が一致しません: {app}")


def verify(app, signer):
    check_bundle(app)
    for path, identifier in [(app / HELPER, "desktop"), (app, BUNDLE_ID)]:
        subprocess.run(["codesign", "--verify", "--deep", "--strict", path], check=True)
        details = subprocess.check_output(["codesign", "-d", "--verbose=4", "-r-", path],
                                          stderr=subprocess.STDOUT, text=True)
        requirement = next((line for line in details.splitlines() if line.startswith("designated => ")), "")
        if (f"Authority={signer}" not in details.splitlines()
                or not re.search(r"flags=0x[\da-f]+\([^)]*\bruntime\b", details)
                or "Timestamp=" not in details
                or not re.search(rf'\bidentifier (?:"{re.escape(identifier)}"|{re.escape(identifier)})(?= |$)', requirement)
                or "certificate" not in requirement or "cdhash" in requirement):
            raise ValueError(f"Developer ID の署名要件を満たしていません: {path}")


def compile_app(target, ids, *, public=False):
    # Deploy for the local Mac; an explicit target also fixes the Cargo output path.
    triple = {"arm64": "aarch64-apple-darwin", "x86_64": "x86_64-apple-darwin"}[platform.machine()]
    app = target / triple / "release/bundle/macos" / APP_NAME
    if str(app) in instances():
        raise RuntimeError(f"ビルド先のアプリを ⌘Q で終了してください: {app}")
    env = dict(os.environ, CARGO_TARGET_DIR=str(target))
    if public:
        # Rust embeds source locations (including Cargo registry paths) in panic strings.
        flags = env.get("CARGO_ENCODED_RUSTFLAGS", "").split("\x1f") if env.get("CARGO_ENCODED_RUSTFLAGS") else shlex.split(env.get("RUSTFLAGS", ""))
        flags += [f"--remap-path-prefix={Path.home()}=/home/build", f"--remap-path-prefix={ROOT}=."]
        env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(flags)
    subprocess.run(["npm", "run", "app:build", "--", "--no-sign", "--target", triple], cwd=ROOT / "app", env=env, check=True)
    check_bundle(app)
    bundle_adapters(app, ids)
    check_resources(app, ids)
    return app


def build(key, signer, metadata):
    app = compile_app(ROOT / ".work/deploy-target", metadata.builtin_adapters)
    if metadata.source_digest:
        if metadata.source_digest != build_input_digest(selection(metadata.builtin_adapters)):
            raise ValueError("Prepared inputs differ from the build sources")
        after_build = metadata
    else:
        after_build = deployment_metadata()
    if (metadata.commit, metadata.branch) != (after_build.commit, after_build.branch):
        raise RuntimeError("ビルド中に HEAD またはブランチが変わりました。ビルドをやり直してください。")
    after_build = replace(after_build, dirty=metadata.dirty or after_build.dirty)
    (app / METADATA).write_text(json.dumps(asdict(after_build), indent=2) + "\n", encoding="utf-8")
    return sign_app(app, key, signer)


def sign_app(app, key, signer):
    for path, identifier in [(app / HELPER, "desktop"), (app, BUNDLE_ID)]:
        subprocess.run(["codesign", "--force", "--sign", key, "--identifier", identifier,
                        "--timestamp", "--options", "runtime", path], check=True)
    verify(app, signer)
    return app


@contextmanager
def locked(directory):
    fd = os.open(directory, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def instances(quit_apps=False, ready_only=False, failed_app=None):
    # Ask each process, including copies launched from another worktree, to quit normally.
    script = f"""
    ObjC.import('AppKit');
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('{BUNDLE_ID}');
    const paths = [];
    for (let i = 0; i < apps.count; i++) {{
        const app = apps.objectAtIndex(i);
        {"if (!app.finishedLaunching) continue;" if ready_only else ""}
        const path = ObjC.unwrap(app.bundleURL.path);
        {"if (path !== " + json.dumps(str(failed_app)) + ") continue;" if failed_app else ""}
        if (path) paths.push(path);
        {"app.forceTerminate;" if failed_app else ""}
        {'app.terminate;' if quit_apps else ''}
    }}
    JSON.stringify(paths);
    """
    return json.loads(subprocess.check_output(["osascript", "-l", "JavaScript", "-e", script], text=True))


def stop():
    running = instances(quit_apps=True)
    if running:
        until = time.monotonic() + 12
        while instances():
            if time.monotonic() >= until:
                raise RuntimeError("Agent Baton が終了しません。作業を保存して ⌘Q で終了してください。")
            time.sleep(0.25)
    return running


def launch(app):
    subprocess.run([LSREGISTER, "-f", app], check=True)
    subprocess.run(["open", "-a", app], check=True)
    until = time.monotonic() + 10
    while str(app) not in instances(ready_only=True):
        if time.monotonic() >= until:
            raise RuntimeError(f"起動を確認できません: {app}")
        time.sleep(0.25)


def exchange(first, second):
    # macOS RENAME_SWAP keeps the installed path valid throughout the update.
    swap = ctypes.CDLL(None, use_errno=True).renamex_np
    if swap(os.fsencode(first), os.fsencode(second), 2) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def install(source, directory, signer, *, force=False, from_checkout=False):
    dest = directory / APP_NAME
    with locked(directory):
        stage = Path(tempfile.mkdtemp(prefix=".agent-baton-", dir=directory))
        staged = stage / APP_NAME
        keep_stage = False
        try:
            subprocess.run(["ditto", source, staged], check=True)
            verify(staged, signer)
            candidate = read_metadata(staged)
            if candidate is None:
                raise ValueError(f"ビルドに配備メタデータがありません。{source}")
            if from_checkout:
                with (staged / "Contents/Info.plist").open("rb") as info:
                    executable = plistlib.load(info).get("CFBundleExecutable", "")
                if not executable or Path(executable).name != executable or executable in {".", ".."}:
                    raise ValueError("Invalid application executable")
                for binary in (staged / "Contents/MacOS" / executable, staged / HELPER):
                    subprocess.run(["lipo", binary, "-verify_arch", platform.machine()], check=True)
                current = deployment_metadata()
                if candidate.source_digest != build_input_digest(selection(candidate.builtin_adapters)) or any(
                    getattr(candidate, key) != getattr(current, key)
                    for key in ("commit", "branch", "git_common_dir", "linked_worktree_id", "worktree")
                ):
                    raise ValueError("The received application does not match this checkout")
            check_resources(staged, selection(candidate.builtin_adapters))
            previous = check_install(directory, candidate, force)
            running = stop()
            replaced = False
            try:
                if previous:
                    exchange(staged, dest)
                else:
                    staged.rename(dest)
                replaced = True
                launch(dest)
            except BaseException:
                if replaced:
                    keep_stage = True  # Preserve the previous bundle if recovery itself fails.
                    # Only the failed launch may be forced. Restore the disk copy even
                    # if Launch Services cannot terminate or enumerate the process.
                    try:
                        if instances(failed_app=dest):
                            until = time.monotonic() + 5
                            while str(dest) in instances():
                                if time.monotonic() >= until:
                                    raise RuntimeError("新版の終了を確認できません。")
                                time.sleep(0.25)
                    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
                        print(f"新版の終了に失敗しました: {error}", file=sys.stderr)
                    if previous:
                        exchange(staged, dest)
                    else:
                        dest.rename(staged)
                    keep_stage = False
                if running:
                    try:
                        launch(Path(running[0]))
                    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
                        print(f"旧版の再起動に失敗しました: {error}", file=sys.stderr)
                raise
        finally:
            if keep_stage:
                print(f"復旧用のステージを保持しました: {stage}", file=sys.stderr)
            else:
                shutil.rmtree(stage)


def main(action, *, metadata_file=None, source=None, output=None):
    work = ROOT / ".work"
    work.mkdir(exist_ok=True)
    with locked(work):
        directory = Path(os.environ.get("INSTALL_DIR") or DEFAULT_INSTALL_DIR).resolve()
        force = os.environ.get("FORCE") == "1"
        if action == "prepare":
            metadata = replace(deployment_metadata(), source_digest=build_input_digest(selection()))
            check_install(directory, metadata, force)
            metadata_file.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", dir=metadata_file.parent, delete=False) as tmp:
                json.dump(asdict(metadata), tmp)
            os.replace(tmp.name, metadata_file)
            print(metadata_file.resolve())
            return
        if source is not None:
            signer = os.environ.get("AGENT_BATON_INSTALL_SIGNER")
            if not signer:
                raise ValueError("Set AGENT_BATON_INSTALL_SIGNER to the expected Developer ID Application identity")
            install(source, directory, signer, force=force, from_checkout=True)
            print(directory / APP_NAME)
            return

        if output and os.path.lexists(output):
            raise ValueError(f"Choose a new output path: {output}")
        if metadata_file:
            metadata = parse_metadata(metadata_file.read_text())
            if metadata.source_digest != build_input_digest(selection(metadata.builtin_adapters)):
                raise ValueError("Prepared inputs differ from the build sources")
        else:
            metadata = deployment_metadata()
        if action == "install":
            check_install(directory, metadata, force)
        requested = next((os.environ[k] for k in ("SIGNING_IDENTITY", "AGENT_BATON_SIGNING_IDENTITY",
                         "APPLE_SIGNING_IDENTITY") if os.environ.get(k)), None)
        listing = subprocess.check_output(["security", "find-identity", "-v", "-p", "codesigning"], text=True)
        key, signer = resolve_identity(listing, requested)
        app = build(key, signer, metadata)
        check_resources(app, metadata.builtin_adapters)
        if action == "install":
            install(app, directory, signer, force=force)
            app = directory / APP_NAME
        elif output:
            output.parent.mkdir(parents=True, exist_ok=True)
            if os.path.lexists(output):
                raise ValueError(f"Choose a new output path: {output}")
            with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
                copied = Path(tmp) / APP_NAME
                subprocess.run(["ditto", app, copied], check=True)
                verify(copied, signer)
                copied.rename(output)
            app = output
        print(app.resolve())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("prepare").add_argument("--metadata", dest="metadata_file", type=Path, required=True)
    build_cmd = commands.add_parser("build-app")
    build_cmd.add_argument("--metadata", dest="metadata_file", type=Path)
    build_cmd.add_argument("--output", type=Path)
    commands.add_parser("install").add_argument("--from", dest="source", type=Path)
    try:
        main(**vars(parser.parse_args()))
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
