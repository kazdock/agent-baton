"""Publish only the notarized image built at the current public main commit."""
import hashlib
import json
from pathlib import Path
import platform
import subprocess

ROOT = Path(__file__).resolve().parents[1]
REPO = "kazdock/agent-baton"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def clean_commit():
    if git("status", "--porcelain", "--untracked-files=all"):
        raise SystemExit("Commit or remove local changes before releasing.")
    return git("rev-parse", "HEAD")


def publish():
    commit = clean_commit()
    if git("branch", "--show-current") != "main":
        raise SystemExit("Publish from main.")
    version = json.loads((ROOT / "app/src-tauri/tauri.conf.json").read_text())["version"]
    tag = "v" + version
    image = ROOT / "dist" / f"Agent-Baton-{version}-{platform.machine()}.dmg"
    checksum = image.with_suffix(".dmg.sha256")
    digest = hashlib.sha256(image.read_bytes()).hexdigest()
    if (checksum.read_text() != f"{digest}  {image.name}\n"
            or image.with_suffix(".dmg.build").read_text() != f"{commit} {digest}\n"):
        raise SystemExit("Rebuild the image at this commit with make release.")
    subprocess.run(["xcrun", "stapler", "validate", image], check=True)
    gh = ["gh", "api", f"repos/{REPO}/commits/main", "--jq", ".sha"]
    if subprocess.check_output(gh, text=True).strip() != commit:
        raise SystemExit("Push this commit to the public repository's main branch first.")
    subprocess.run(["gh", "release", "create", tag, "--repo", REPO, "--target", commit,
                    "--title", f"Agent Baton {tag}", "--notes",
                    f"macOS ({platform.machine()}). Download the notarized DMG and drag Agent Baton to Applications. "
                    "See the README for permissions and setup.", image, checksum], check=True)


if __name__ == "__main__":
    publish()
