"""Authoring workflows use a disposable home and real adapter subprocesses."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


class AdapterAuthoring(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.state = self.home / "verify state"
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", BATON_STATE_DIR=str(self.state))

    def command(self, *args, code=0):
        run = subprocess.run([sys.executable, "-B", ROOT / "assets/cli.py", "adapter", *args, "--json"],
                             cwd=self.home, env=self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual(run.returncode, code, run.stderr or run.stdout)
        return json.loads(run.stdout)

    def test_doctor_isolates_failures_and_only_exports_fixed_observations(self):
        """One slow or malformed adapter cannot suppress another result or leak arbitrary text."""
        settings = [dict(id=name, state="disabled") for name in ("Codex", "Claude", "Antigravity", "off")]
        for key in ("off", "slow", "bad", "ok"):
            folder = self.state / "adapters" / key
            folder.mkdir(parents=True)
            manifest = dict(id=key, name=key, protocolVersion=1, command=[sys.executable, "-IB", "peer.py"],
                            capabilities=["diagnose"], timeoutMs={"diagnose": 150 if key == "slow" else 3000})
            (folder / "manifest.json").write_text(json.dumps(manifest))
            (folder / "peer.py").write_text("""
import json, time, sys, os
assert not {"OPENAI_API_KEY", "TYPESAFE_API_KEY"}.intersection(os.environ)
from pathlib import Path
assert json.load(sys.stdin)["operation"] == "diagnose"
key = Path.cwd().name
if key == "off": Path("started").touch()
if key == "slow": time.sleep(30)
check = {"status": "pass"}
if key == "bad": check["title"] = "sensitive"
print(json.dumps(dict(protocolVersion=1, result=dict(checks=dict(window=check)))))
""")
            if key != "off":
                settings.append(dict(id=key, state="hidden"))
        (self.state / "adapters.json").write_text(json.dumps(settings))
        run = subprocess.run([sys.executable, "-B", ROOT / "assets/cli.py", "doctor", "--json"],
                             env=dict(self.env, OPENAI_API_KEY="fixture", TYPESAFE_API_KEY="fixture", BATON_LANGUAGE="en"),
                             capture_output=True, text=True, timeout=8)
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertNotIn("sensitive", run.stdout)
        self.assertEqual(json.loads(run.stdout)["features"]["diagnose"]["name"], "Self-test")
        checks = {r["provider"]: r["checks"] for r in json.loads(run.stdout)["reports"]}
        self.assertEqual(set(checks), {"slow", "bad", "ok"})
        self.assertFalse((self.state / "adapters/off/started").exists())
        self.assertEqual(checks["slow"]["diagnose"]["reason"], "timeout")
        self.assertEqual(checks["bad"]["diagnose"]["status"], "fail")
        self.assertEqual(checks["ok"]["window"]["status"], "pass")

    def test_install_from_contract_and_preserve_unmanaged_skills(self):
        """Registration works for all three agents without overwriting an independent skill."""
        env = self.command("env")
        self.assertTrue(Path(env["contractDoc"]).is_file())
        self.assertEqual(Path(env["userAdaptersDir"]), self.state / "adapters")
        result = self.command("install-skill")
        self.assertTrue(result["installed"])
        for link in result["links"]:
            self.assertEqual(Path(link).resolve(), Path(env["skillDir"]))
        self.assertTrue(self.command("install-skill", "--status")["installed"])
        self.command("install-skill", "--uninstall")
        other = self.home / ".claude/skills/agent-baton-adapter"
        other.mkdir()
        self.command("install-skill", code=1)
        self.assertTrue(other.is_dir())
        self.assertFalse((self.home / ".agents/skills/agent-baton-adapter").is_symlink())

    def test_check_uninstalled_and_disabled_with_no_persistent_side_effects(self):
        """Verify reports capabilities and protocol errors without posting or changing the live state."""
        folder = self.home / "sample"
        folder.mkdir()
        manifest = dict(id="sample", name="Sample", protocolVersion=1, command=[sys.executable, "-IB", "peer.py"],
                        capabilities=["list_sessions", "resolve_session", "read_messages", "paste"])
        script = folder / "peer.py"
        script.write_text('''
import json, os, sys
from pathlib import Path
def reply(raw):
    req = json.loads(raw)
    op = req["operation"]
    item = dict(id="one", title="Sample", archived=False)
    Path(os.environ["BATON_STATE_DIR"],"scratch").touch()
    if op == "list_sessions":
        return dict(result=dict(sessions=[item], completeness="full"))
    if op == "resolve_session":
        return dict(result=item) if req["params"]["id"] == "one" else dict(error="not_found")
    if op == "read_messages":
        return dict(result=dict(id="one", revision="v", completeness="full",
                                messages=[dict(role="user", text="sensitive")]))
    if op == "paste":
        Path("pasted").touch()
        return dict(result=dict(id="one",verified=True))
    return dict(error="unsupported")
for raw in sys.stdin if "--worker" in sys.argv else [sys.stdin.read()]:
    print(json.dumps(dict(protocolVersion=1, **reply(raw))), flush=True)
''')
        (folder / "manifest.json").write_text(json.dumps(manifest))
        result = self.command("verify", folder)
        self.assertEqual(result["checks"]["transfer"]["status"], "pass")
        self.assertEqual(result["checks"]["paste"]["status"], "unverified")
        self.assertEqual(result["checks"]["archive"]["status"], "unsupported")
        self.assertNotIn("sensitive", json.dumps(result))
        self.assertFalse((folder / "pasted").exists())
        self.assertFalse(self.state.exists())
        (self.state / "adapters").mkdir(parents=True)
        folder = folder.rename(self.state / "adapters/sample")
        (folder / "manifest.json").write_text(json.dumps(dict(manifest, worker=True)))
        checks = self.command("verify", "sample", "--paste-probe", "one")["checks"]
        for name in ("missing_session", "unknown_operation", "worker_eof", "paste"):
            self.assertEqual(checks[name]["status"], "pass")
        self.assertTrue((folder / "pasted").exists())
        (folder / "peer.py").write_text('print("noise", flush=True)')
        self.assertEqual(self.command("verify", "sample", code=1)["checks"]["list_sessions"]["status"], "fail")
        (folder / "manifest.json").write_text(json.dumps(dict(manifest, id="wrong")))
        self.assertIn("id", self.command("verify", "sample", code=1)["checks"]["manifest"]["detail"])
        self.assertEqual(list(self.state.iterdir()), [self.state / "adapters"])
