"""Render both public pages with only the Python standard library."""
from html import escape
import json
from pathlib import Path
import shutil
from string import Template

SITE = Path(__file__).resolve().parent
OUT = SITE / "public"
template = Template((SITE / "template.html").read_text(encoding="utf-8"))
pages = {}
for lang, path in (("en", "/"), ("ja", "/ja/")):
    copy = json.loads((SITE / "content" / f"{lang}.json").read_text(encoding="utf-8"))
    pages[path] = template.substitute(
        lang=lang, path=path, **{k: escape(v) for k, v in copy.items()}
    )

if OUT.exists():
    shutil.rmtree(OUT)
# Publish only the site's assets, even if a designer keeps drafts alongside them.
(OUT / "assets").mkdir(parents=True)
for name in ("style.css", "demo.js", "board.png", "og-en.png", "og-ja.png"):
    shutil.copyfile(SITE / "assets" / name, OUT / "assets" / name)
shutil.copyfile(SITE / "assets/_headers", OUT / "_headers")
shutil.copyfile(SITE.parent / "docs/round-trip.gif", OUT / "assets/round-trip.gif")
shutil.copyfile(SITE.parent / "app/src-tauri/icons/128x128.png", OUT / "assets/icon.png")
for path, html in pages.items():
    folder = OUT / path.lstrip("/")
    folder.mkdir(exist_ok=True)
    (folder / "index.html").write_text(html, encoding="utf-8")
