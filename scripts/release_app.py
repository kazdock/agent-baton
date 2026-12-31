"""Build a signed disk image without touching the installed development copy."""
import argparse
import hashlib
import os
from pathlib import Path
import platform
import plistlib
import subprocess
import tempfile
import time

from publish import clean_commit
from deploy_app import (APP_NAME, METADATA, ROOT, compile_app, locked, resolve_identity,
                        selection, sign_app, verify)


def run(*args):
    subprocess.run(args, check=True)


def audit(app):
    if (app / METADATA).exists():
        raise ValueError("Local deployment metadata in public build")
    private = [os.fsencode(str(p) + "/") for p in (ROOT, Path.home())]
    for file in app.rglob("*"):
        if file.is_symlink():
            raise ValueError(f"Unexpected symlink in bundle: {file.relative_to(app)}")
        if file.is_file():
            content = file.read_bytes()
            if any(path in content for path in private):
                raise ValueError(f"Local path in {file.relative_to(app)}")


def notarize(submission, target, profile):
    run("xcrun", "notarytool", "submit", submission, "--keychain-profile", profile, "--wait")
    run("xcrun", "stapler", "staple", target)
    run("xcrun", "stapler", "validate", target)


def release(work, profile):
    commit = clean_commit() if profile else None
    listing = subprocess.check_output(["security", "find-identity", "-v", "-p", "codesigning"], text=True)
    key, signer = resolve_identity(listing, os.environ.get("SIGNING_IDENTITY"))
    app = compile_app(work / "release-target", selection(), public=True)
    # Remove linker debug references to the local Rust toolchain before signing.
    run("strip", "-S", app / "Contents/MacOS/agent-baton")
    audit(app)
    sign_app(app, key, signer)
    with (app / "Contents/Info.plist").open("rb") as info:
        version = plistlib.load(info)["CFBundleShortVersionString"]
    name = f"Agent-Baton-{version}-{platform.machine()}"
    dest = ROOT / "dist" if profile else work / "unnotarized"
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        stage = Path(tmp) / "image"
        stage.mkdir()
        staged_app = stage / APP_NAME
        run("ditto", app, staged_app)
        verify(staged_app, signer)
        if profile:
            # The app needs its own ticket after it is copied off the disk image.
            archive = Path(tmp) / (name + ".zip")
            run("ditto", "-c", "-k", "--keepParent", staged_app, archive)
            notarize(archive, staged_app, profile)
            verify(staged_app, signer)
            run("spctl", "--assess", "--type", "execute", "-vv", staged_app)
        (stage / "Applications").symlink_to("/Applications")
        dmg = Path(tmp) / (name + ".dmg")
        run("hdiutil", "create", "-volname", "Agent Baton", "-srcfolder", stage, "-format", "UDZO", dmg)
        run("codesign", "--timestamp", "--sign", key, dmg)
        if profile:
            notarize(dmg, dmg, profile)
            run("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "-vv", dmg)
        run("codesign", "--verify", "--verbose", dmg)
        # Spotlight may hold a freshly signed image briefly. Verify again
        # after a short delay, and never publish a failed image.
        for attempt in range(4):
            try:
                run("hdiutil", "verify", dmg)
                break
            except subprocess.CalledProcessError:
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt)
        output = dest / dmg.name
        if profile and clean_commit() != commit:
            raise SystemExit("Checkout changed during the build.")
        dmg.replace(output)
        digest = hashlib.sha256(output.read_bytes()).hexdigest()
        output.with_suffix(".dmg.sha256").write_text(f"{digest}  {output.name}\n")
        if profile:
            output.with_suffix(".dmg.build").write_text(f"{commit} {digest}\n")
        print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--signed-only", action="store_true", help="Local preview only, never published to dist/")
    args = parser.parse_args()
    profile = None if args.signed_only else os.environ.get("NOTARY_PROFILE")
    if not profile and not args.signed_only:
        parser.error("Set NOTARY_PROFILE to a notarytool Keychain profile")
    work = ROOT / ".work"
    work.mkdir(exist_ok=True)
    with locked(work):
        release(work, profile)
