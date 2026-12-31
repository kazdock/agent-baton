"""Run real CLI entry points against fixtures, keeping child processes local."""
from pathlib import Path
import os
import runpy
import sys
import subprocess

script = Path(sys.argv.pop(1))
sys.path.insert(0, str(script.parent))


def local_processes(event, args):
    if event == "subprocess.Popen":
        executable, argv, *_ = args
        if argv[:3] == [sys.executable, "-ISB", str(Path.home() / "backend/adapter_guard.py")]:
            argv = argv[4:]
            if argv[-1] == "--worker":
                argv = argv[:-1]
        if argv[:3] == [sys.executable, "-B", __file__] and Path(argv[3]).parent.parent == Path.home() / "adapters":
            return
        if argv[-1] == "watch-receipts":
            # The new-chat scenario explicitly runs the watcher after posting.
            raise OSError("watcher scheduled by the fixture")
        if argv == [sys.executable, "-IB", "adapter.py"] and Path(args[2]).name == "example-app":
            return
        if argv == [str(Path.home() / ".local/bin/codex"), "app-server", "proxy", "--sock", "fixture"]:
            return
        fixture_cli = Path.home() / "Codex.app/Contents/Resources/codex-cli/bin/codex"
        if argv == [str(fixture_cli), "app-server"]:
            return
        if argv[:3] == ["/usr/bin/open", "-b", "com.openai.codex"] and (Path.home() / "codex-open-fails").exists():
            raise subprocess.CalledProcessError(1, argv)
        if executable not in (str(Path.home() / "backend/desktop"), "/usr/bin/git", "git"):
            raise AssertionError(f"unexpected external command: {executable}")


if script.name == "tendencies.py":
    # Keep the API boundary local even when the development shell has a real key.
    import http.client

    class LocalJev(http.client.HTTPConnection):
        def __init__(self, host, **options):
            if host != "api.typesafe.ai":
                raise AssertionError("unexpected destination")
            super().__init__("127.0.0.1", int(os.environ["TEST_JEV_PORT"]), **options)

    http.client.HTTPSConnection = LocalJev

def candidate_requests(stream, scenario):
    """Simulate a broken provider at the Adapter v1 request boundary."""
    import json
    import time

    provider = script.parent.name
    for line in stream:
        if json.loads(line)["operation"] == "recent_sessions":
            (Path.home() / f"recent-{provider}").touch()
            if scenario == "fail":
                deadline = time.monotonic() + 3
                while not all((Path.home() / f"recent-{name}").exists()
                              for name in ("Claude", "Codex", "Antigravity")):
                    if time.monotonic() >= deadline:
                        raise SystemExit(1)
                    time.sleep(0.01)
                if provider == "Antigravity":
                    print(json.dumps({"error": "unavailable"}), flush=True)
                    continue
            elif provider == "Antigravity":
                time.sleep(60)
        yield line


if script.name == "adapter.py" and "--worker" in sys.argv and "TEST_RECENT" in os.environ:
    sys.stdin = candidate_requests(sys.stdin, os.environ["TEST_RECENT"])

sys.addaudithook(local_processes)
runpy.run_path(str(script), run_name="__main__")
