"""Exercise the install command with a real Git history and disposable app bundles."""
from contextlib import ExitStack, redirect_stdout
from dataclasses import asdict
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import deploy_app as deploy


@unittest.skipUnless(os.uname().sysname == "Darwin", "macOS bundle exchange")
class InstallCommand(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.repo = root / "repo"
        self.repo.mkdir()
        self.apps = root / "Applications"
        self.apps.mkdir()
        self.dest = self.apps / deploy.APP_NAME
        self.version = "first"
        self.invalid = None
        self.fail_version = None
        self.running = None
        self.bin = root / "bin"
        self.bin.mkdir()
        self.signer = "Developer ID Application: Fixture"
        self.shim("security", 'echo \'1) ' + "A" * 40 + ' "' + self.signer + '"\'')
        self.shim("codesign", '''
if [ "$1" = "-d" ]; then
    case "$4" in */desktop) identifier=desktop ;; *) identifier=com.kazuhideoki.agentbaton ;; esac
    echo "Authority=$FIXTURE_SIGNER"
    echo "flags=0x10000(runtime)"
    echo "Timestamp=now"
    if [ "$identifier" = "$INVALID_SIGNATURE" ]; then echo "designated => identifier $identifier and certificate leaf exists or cdhash HASH"
    else echo "designated => identifier $identifier and certificate leaf exists"; fi
fi''')
        env = dict(PATH=str(self.bin) + ":/usr/bin:/bin", HOME=str(root),
                   INSTALL_DIR=str(self.apps), FIXTURE_SIGNER=self.signer,
                   GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        stack.enter_context(patch.object(deploy, "ROOT", self.repo))
        # Exercise signature verification, staging and atomic exchange. Substitute
        # the compiler output and the OS application lifecycle.
        builds = patch.object(deploy, "build", self.bundle)
        builds.start()
        stack.callback(builds.stop)
        self.builds = builds
        stack.enter_context(patch.object(deploy, "launch", self.launch))
        stack.enter_context(patch.object(deploy, "instances", self.instances))
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        for name in deploy.BUNDLE_RESOURCES:
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
        self.git("add", *deploy.BUNDLE_RESOURCES)
        self.git("commit", "-m", "base")

    def shim(self, name, shell):
        path = self.bin / name
        path.write_text("#!/bin/sh\nset -eu\n" + shell)
        path.chmod(0o755)

    def git(self, *args, cwd=None):
        subprocess.run(["git", *args], cwd=cwd or self.repo, check=True, capture_output=True)

    def bundle(self, key, signer, metadata):
        app = self.apps.parent / "build" / deploy.APP_NAME
        resources = app / "Contents/Resources"
        resources.mkdir(parents=True, exist_ok=True)
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps(
            {"CFBundleIdentifier": deploy.BUNDLE_ID, "CFBundleExecutable": "fixture"}))
        for name in deploy.BUNDLE_RESOURCES:
            path = resources / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes((self.repo / name).read_bytes())
        deploy.bundle_adapters(app, metadata.builtin_adapters)
        (app / deploy.METADATA).write_text(json.dumps(asdict(metadata)))
        (app / "version").write_text(self.version)
        return app

    def instances(self, quit_apps=False, **kwargs):
        paths = [str(self.dest)] if self.running else []
        if quit_apps:
            self.running = None
        return paths

    def launch(self, path):
        version = (path / "version").read_text()
        if version == self.fail_version:
            raise RuntimeError("fixture launch failed")
        self.running = version

    def install(self):
        with patch.dict(os.environ, {"INVALID_SIGNATURE": self.invalid or "", "FIXTURE_VERSION": self.version}):
            with redirect_stdout(io.StringIO()):
                deploy.main("install")

    def packages(self):
        # Exercise the production build/signing path. Only replace the Tauri compiler
        # and OS tools, producing the same initial all-adapters resource directory.
        self.builds.stop()
        (self.repo / "app").mkdir()
        (self.repo / ".gitignore").write_text(".work/\n")
        (self.bin / "Info.plist").write_bytes(plistlib.dumps(
            {"CFBundleIdentifier": deploy.BUNDLE_ID, "CFBundleExecutable": "fixture"}))
        self.shim("npm", '''
for triple; do :; done
app="$CARGO_TARGET_DIR/$triple/release/bundle/macos/Agent Baton.app"
mkdir -p "$app/Contents/Resources/backend"
cp "$HOME/bin/Info.plist" "$app/Contents/"
cp -R ../LICENSE ../THIRD_PARTY_NOTICES.txt ../skills ../docs ../shared ../adapters "$app/Contents/Resources/"
printf %s "$FIXTURE_VERSION" > "$app/version"
''')
        os.environ["FIXTURE_VERSION"] = self.version
        for name in ("Codex", "Claude", "Antigravity"):
            folder = self.repo / "adapters" / name
            folder.mkdir(parents=True)
            (folder / "manifest.json").write_text(json.dumps(dict(id=name)))
            (folder / "adapter.py").write_text("# fixture")
        self.git("add", "adapters", ".gitignore")
        self.git("commit", "-m", "adapters")

    def test_install_selects_packages_and_rolls_back_the_entire_set(self):
        """The installed app contains exactly the requested adapters, including after a failed upgrade."""
        self.packages()
        def installed():
            return sorted(p.parent.name for p in (self.dest / deploy.PACKAGES).glob("*/manifest.json"))
        self.install()
        self.assertEqual(installed(), ["Antigravity", "Claude", "Codex"])
        with patch.dict(os.environ, BUILTIN_ADAPTERS="Codex,Claude"):
            self.install()
        self.assertEqual(installed(), ["Claude", "Codex"])
        with patch.dict(os.environ, BUILTIN_ADAPTERS="none"):
            self.version = self.fail_version = "broken"
            with self.assertRaises(RuntimeError):
                self.install()
            self.assertEqual(installed(), ["Claude", "Codex"])
            self.version = "empty"
            self.install()
        self.assertEqual(installed(), [])
        for name in deploy.BUNDLE_RESOURCES:
            self.assertEqual((self.dest / "Contents/Resources" / name).read_text(), name)
        for invalid in ("unknown", "Codex,Codex", "none,Claude", "../Codex"):
            with patch.dict(os.environ, BUILTIN_ADAPTERS=invalid), self.assertRaises(ValueError):
                self.install()

    def test_missing_backend_module_cannot_replace_the_running_app(self):
        self.packages()
        self.install()
        (self.repo / "assets").mkdir()
        (self.repo / "assets/baton_receipts.py").write_text("# required by the backend")
        self.version = "incomplete"
        with self.assertRaisesRegex(ValueError, "baton_receipts"):
            self.install()
        self.assertEqual(self.running, "first")
        self.assertEqual((self.dest / "version").read_text(), "first")

    def test_received_app_must_match_prepared_sources_before_replacing(self):
        self.packages()
        (self.repo / "scripts").mkdir()
        (self.repo / "native").mkdir()
        for name in ("Makefile", "native/main.swift", "scripts/check_stages.py", "scripts/deploy_app.py"):
            (self.repo / name).write_text("fixture")
        metadata = self.repo / ".work/deploy.json"
        received = self.apps.parent / "received.app"
        settings = {"AGENT_BATON_INSTALL_SIGNER": self.signer, "INVALID_SIGNATURE": ""}
        with patch.dict(os.environ, settings), redirect_stdout(io.StringIO()):
            with patch.dict(os.environ, BUILTIN_ADAPTERS="Claude"):
                deploy.main("prepare", metadata_file=metadata)
            with patch.dict(os.environ, BUILTIN_ADAPTERS="none"), self.assertRaises(ValueError):
                deploy.main("build-app", metadata_file=metadata, output=received)
            for name in (".env.local", ".npmrc"):
                (self.repo / "app" / name).write_text("local fixture")
            deploy.main("build-app", metadata_file=metadata, output=received)
            self.assertEqual([p.name for p in (received / deploy.PACKAGES).iterdir()], ["Claude"])
            for binary in (received / "Contents/MacOS/fixture", received / deploy.HELPER):
                binary.parent.mkdir(parents=True, exist_ok=True)
                subprocess.run(["cc", "-arch", deploy.platform.machine(), "-x", "c", "-", "-o", binary],
                               input=b"int main(void){return 0;}", check=True)
            deploy.main("install", source=received)
            self.assertEqual(self.running, "first")
            driver = self.repo / "native/main.swift"
            driver.write_text("edited during transfer")
            with self.assertRaisesRegex(ValueError, "does not match"):
                deploy.main("install", source=received)
            driver.write_text("fixture")
            (self.repo / "adapters/Claude/adapter.py").write_text("edited during transfer")
            with self.assertRaisesRegex(ValueError, "does not match"):
                deploy.main("install", source=received)
            self.assertEqual(self.running, "first")
            self.assertEqual((self.dest / "version").read_text(), "first")

    def test_unmerged_worktree_is_protected_until_merged(self):
        other = self.apps.parent / "feature"
        self.git("worktree", "add", "-b", "feature", other)
        self.git("commit", "--allow-empty", "-m", "parallel development", cwd=other)
        with patch.object(deploy, "ROOT", other):
            self.install()
        self.version = "second"
        with self.assertRaisesRegex(ValueError, "履歴にありません"):
            self.install()
        self.assertEqual((self.dest / "version").read_text(), "first")
        self.git("merge", "--ff-only", "feature")
        self.install()
        self.assertEqual(self.running, "second")

    def test_invalid_helper_or_app_signature_preserves_running_install(self):
        self.install()
        self.version = "second"
        for self.invalid in ("desktop", deploy.BUNDLE_ID):
            with self.subTest(identifier=self.invalid), self.assertRaisesRegex(ValueError, "署名要件"):
                self.install()
            self.assertEqual((self.dest / "version").read_text(), "first")
            self.assertEqual(self.running, "first")

    def test_failed_launch_restores_and_reopens_previous_version(self):
        self.install()
        self.version = self.fail_version = "broken"
        with self.assertRaisesRegex(RuntimeError, "fixture launch failed"):
            self.install()
        self.assertEqual((self.dest / "version").read_text(), "first")
        self.assertEqual(self.running, "first")

    def test_dirty_install_is_protected_until_its_changes_are_integrated(self):
        other = self.apps.parent / "feature"
        self.git("worktree", "add", "-b", "feature", other)
        (other / "work.txt").write_text("pending work")
        with patch.object(deploy, "ROOT", other):
            self.install()
        self.version = "replacement"
        with self.assertRaisesRegex(ValueError, "未コミット"):
            self.install()
        self.git("add", "work.txt", cwd=other)
        self.git("commit", "-m", "save work", cwd=other)
        with self.assertRaisesRegex(ValueError, "履歴にありません"):
            self.install()
        self.assertEqual(self.running, "first")
        self.git("merge", "--ff-only", "feature")
        self.install()
        self.assertEqual(self.running, "replacement")

    def test_unrelated_bundle_is_preserved_even_with_force(self):
        self.install()
        info = self.dest / "Contents/Info.plist"
        info.write_bytes(plistlib.dumps({"CFBundleIdentifier": "example.other-app"}))
        self.version = "replacement"
        with patch.dict(os.environ, {"FORCE": "1"}), self.assertRaisesRegex(ValueError, "Bundle ID"):
            self.install()
        self.assertEqual(plistlib.loads(info.read_bytes())["CFBundleIdentifier"], "example.other-app")
        self.assertEqual((self.dest / "version").read_text(), "first")
