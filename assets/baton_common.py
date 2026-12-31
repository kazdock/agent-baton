"""Shared adapter contracts, workspace identity and handoff text normalization."""

import hashlib
import json
import re
import string
import subprocess
import time
from datetime import datetime, timezone
from dialogue import HISTORY_OPEN
from external import DeliveryUnknown
from pathlib import Path
from providers import PROVIDERS, REGISTRY


HOME = Path.home()
NATIVE = Path(__file__).with_name("desktop")

REVIEW_PROMPT_PREFIX = "あなたはコードレビューの担当です。"
UNKNOWN_TARGET_OFFSET = 2**63 - 1  # Timestamp required for receipt. Never a history cursor.
STALLED_MS = 15 * 60 * 1000


def parse_timestamp_ms(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value <= 0:
            return None
        return int(value if value >= 1_000_000_000_000 else value * 1000)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.isdigit():
            return parse_timestamp_ms(int(text))
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    return None


class Adapter:
    """Common behavior independent of the desktop and transport."""

    exhaustive_discovery = False

    id_prefix = ""
    legacy_peer = None
    project_workspace = None
    window_guard = False
    paste_hint = ""
    paste_error = "貼り付けの完了を確認できません。相手の入力欄を確認してください。"

    def captured_id(self, raw, session_only):
        return raw

    def paste_problem(self, body):
        return None

    def pasted_session(self, identity):
        return identity.get("session")

    def recover_paste(self, sid, send):
        raise DeliveryUnknown(self.paste_error)

    @property
    def capture(self):
        return REGISTRY[self.provider]["capture"]

    def supports(self, operation):
        return True


def digest(messages):
    return hashlib.sha256(json.dumps(messages, ensure_ascii=False).encode()).hexdigest()


def is_delivery(text, body):
    if text == body:
        return True
    # Older Codex composers serialize Shift-Return as a Markdown hard break.
    # Compare an encoding of the entire known packet without rewriting user text.
    hard_breaks = body.replace("\n", "\\\n")
    if text in (hard_breaks, hard_breaks + "\n\n"):
        return True
    fence = re.fullmatch(r"(`{3,})[^\n]*\n(.*)\n\1\n*", text, re.S)
    return bool(fence and fence[2] == body)


CODEX_MARKDOWN_ESCAPE = re.compile(r"\\([" + re.escape(string.punctuation) + r"\n])")
CODEX_MARKDOWN_TOKEN = re.compile(
    r"\\([" + re.escape(string.punctuation) + r"\n])|&#x20;"
)
CODEX_AUTO_LINK = re.compile(
    r"\[(https?://(?:\\[^\n]|[^\s\\\]])+)\]\(((?:\\[^\n]|[^\s()\\])+)\)"
)


def decoded_auto_link(match):
    label, destination = (CODEX_MARKDOWN_ESCAPE.sub(r"\1", part) for part in match.groups())
    return label if label == destination else None


CLAUDE_PASTE = re.compile(
    r'^<pasted_content id="([^"\n]+)">\n(.*?)\n</pasted_content id="\1">(?=\n|$)',
    re.M | re.S,
)
# Antigravity strips Private Use Area (Unicode Co, e.g. Powerline prompts) and
# non-whitespace control characters (Unicode Cc except tab/CR/LF) from user logs.
ANTIGRAVITY_DROPPED_CHARS = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ue000-\uf8ff\U000f0000-\U000ffffd\U00100000-\U0010fffd]"
)
PUNCTUATION_OR_NEWLINE = set(string.punctuation) | {"\n"}


def normalize_newlines(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def body_variants(body):
    if body.endswith("\n"):
        trimmed = body.rstrip("\n")
        if trimmed:
            return (body, trimmed)
    return (body,)


def decode_codex_markdown(text):
    return CODEX_MARKDOWN_TOKEN.sub(
        lambda m: m[1] if m[1] is not None else " ", text
    )


def decode_codex_markdown_preserving_code(text, *, restore_links=False):
    """Decode Codex ProseMirror escapes outside unescaped code fences/spans."""
    out = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        # Escaped punctuation or hard line break is always plain text outside code.
        if ch == "\\" and i + 1 < n and text[i + 1] in PUNCTUATION_OR_NEWLINE:
            out.append(text[i + 1])
            i += 2
            continue
        if restore_links and ch == "[" and (link := CODEX_AUTO_LINK.match(text, i)):
            label = decoded_auto_link(link)
            if label is not None:
                out.append(label)
                i = link.end()
                continue
        if restore_links and text.startswith("&#x9;", i):
            out.append("\t")
            i += 5
            continue
        if text.startswith("&#x20;", i):
            out.append(" ")
            i += 6
            continue
        # Unescaped backticks can delimit fenced code blocks or inline code spans,
        # where backslashes must stay literal.
        if ch == "`":
            j = i
            while j < n and text[j] == "`":
                j += 1
            ticks = j - i
            at_line_start = i == 0 or text[i - 1] == "\n"
            if at_line_start and ticks >= 3:
                fence = re.search(
                    r"(?m)^`" + "{" + str(ticks) + r",}[ \t]*$",
                    text[j:],
                )
                end = j + fence.end() if fence else n
                out.append(text[i:end])
                i = end
                continue
            close = text.find("`" * ticks, j)
            while close != -1:
                before_ok = close == j or text[close - 1] != "`"
                after_ok = close + ticks == n or text[close + ticks] != "`"
                if before_ok and after_ok:
                    break
                close = text.find("`" * ticks, close + 1)
            if close != -1:
                out.append(text[i : close + ticks])
                i = close + ticks
                continue
            out.append(text[i:j])
            i = j
            continue
        out.append(ch)
        i += 1
    return "".join(out)


HANDOFF_OPEN = re.compile(r'<reference_conversations handoff="[0-9a-f]{20}">\n')
HISTORY_CLOSE = "\n</reference_conversations>"


def identified_prompt(text, history, tag, *, truncated=False):
    if not history.endswith(HISTORY_CLOSE):
        return None
    before, found, quote = text.partition(tag)
    if not found or HANDOFF_OPEN.search(before) or HANDOFF_OPEN.search(quote):
        return None
    if before and not before.endswith("\n"):
        return None
    if not text[len(before):].startswith(history):
        return None
    after = text[len(before)+len(history):]
    # Remove the separator, preserving extra authored blank lines next to real text.
    before = before.removesuffix("\n\n") if before.endswith("\n\n") else before.removesuffix("\n")
    after = after.removeprefix("\n\n") if after.startswith("\n\n") else after.removeprefix("\n")
    parts = (before, after, "［ログ末尾省略］" if truncated else "")
    return "\n".join(part for part in parts if part.strip("\n"))


def match_filtered(text_norm, body, note, variants):
    for candidate in variants:
        if text_norm in (candidate, candidate + "\n", candidate + "\n\n"):
            return note
    for candidate in variants:
        authored = replace_plain_packet(text_norm, candidate, note)
        if authored is not None:
            return authored
    if ANTIGRAVITY_DROPPED_CHARS.search(body):
        stripped_note = ANTIGRAVITY_DROPPED_CHARS.sub("", note)
        for candidate in variants:
            stripped = ANTIGRAVITY_DROPPED_CHARS.sub("", candidate)
            if not stripped or stripped == candidate:
                continue
            if text_norm in (stripped, stripped + "\n", stripped + "\n\n"):
                return note
            authored = replace_plain_packet(text_norm, stripped, stripped_note)
            if authored is not None:
                return authored
    return None


def match_markdown(text_norm, body, note, variants):
    for candidate in variants:
        if is_delivery(text_norm, candidate) or text_norm in (candidate + "\n", candidate + "\n\n"):
            return note
    if "](" in text_norm or "&#x9;" in text_norm:
        restored = decode_codex_markdown_preserving_code(text_norm, restore_links=True)
        authored = match_plain(restored.removesuffix("\n"), body, note)
        if authored is not None:
            return authored
    # Codex stores a pasted paragraph as Markdown. Compare its plain text
    # with the original packet, keeping source logs and history hashes raw.
    if text_norm.endswith("\n") and any(
        is_delivery(text_norm[:-1], candidate) for candidate in variants
    ):
        return note
    plain = (
        decode_codex_markdown(text_norm)
        if "`" not in CODEX_MARKDOWN_ESCAPE.sub("", text_norm)
        else decode_codex_markdown_preserving_code(text_norm)
    )
    for candidate in variants:
        if plain in (candidate, candidate + "\n", candidate + "\n\n"):
            return note
    if plain != text_norm:
        plain_check = (
            plain.removesuffix("\n")
            if text_norm.endswith("\n") and not text_norm.endswith("\\\n")
            else plain
        )
        for candidate in variants:
            authored = replace_plain_packet(plain_check, candidate, note)
            if authored is not None:
                return authored
    return match_embedded(text_norm, note, variants)


def match_pasted(text_norm, body, note, variants):
    for candidate in variants:
        if is_delivery(text_norm, candidate) or text_norm in (candidate + "\n", candidate + "\n\n"):
            return note
    unescaped = re.sub(r"<\\(/?pasted_content)(?=[ >])", r"<\1", text_norm)
    if unescaped != text_norm:
        authored = match_plain(unescaped, body, note)
        if authored is not None:
            return authored
    blocks = list(CLAUDE_PASTE.finditer(text_norm))
    if blocks:
        matched = [(m, match_plain(m[2], body, note)) for m in blocks]
        matched = [(m, authored) for m, authored in matched if authored is not None]
        if len(matched) != 1:
            return None
        # Claude adds a final newline after a pasted-content block.
        block, authored = matched[0]
        cleaned = text_norm[:-1] if text_norm[block.end() :] == "\n" else text_norm
        return CLAUDE_PASTE.sub(
            lambda m: authored if m.start() == block.start() else m[2], cleaned
        )
    return match_embedded(text_norm, note, variants)


def match_plain(text, body, note):
    text_norm = normalize_newlines(text)
    variants = body_variants(body)
    for candidate in variants:
        if is_delivery(text_norm, candidate) or text_norm in (candidate + "\n", candidate + "\n\n"):
            return note
    return match_embedded(text_norm, note, variants)


def match_embedded(text_norm, note, variants):
    for candidate in variants:
        authored = replace_plain_packet(text_norm, candidate, note)
        if authored is not None:
            return authored
    return None


def replace_plain_packet(text, body, note):
    history = strip_send_history(note, body)
    if opening := HANDOFF_OPEN.match(history):
        return identified_prompt(text, history, opening[0])
    # With a plain-text paste, preserve commentary on either side of the
    # complete packet. A prompt-only draft must match a complete message.
    if note and body.startswith(note + "\n\n"):
        known_history = SPEAKER_PREFIX.match(history) or history.startswith(
            ("----- [1] -----\n", HISTORY_OPEN + "\n")
        )
        if known_history:
            suffix = "\n\n" + history
            if text.endswith(suffix) and text.count(suffix) == 1:
                return text[: -len(suffix)]
            if text == history:
                return ""
            if text.startswith(history + "\n") and text.count(history) == 1:
                return text[len(history) + 1 :]
            if text.count(suffix) == 1:
                pos = text.find(suffix)
                end = pos + len(suffix)
                if end < len(text) and text[end] == "\n":
                    before = text[:pos]
                    after = text[end + 1 :]
                    return "\n".join(part for part in (before, after) if part)
    if body == note or "\n" not in body:
        return None
    start = text.find(body)
    end = start + len(body)
    if (
        start < 0
        or text.find(body, start + 1) >= 0
        or (start and text[start - 1] != "\n")
        or (end < len(text) and text[end] != "\n")
    ):
        return None
    return text[:start] + note + text[end:]


SPEAKER_LABEL = r"(?:Me|(?:" + "|".join(map(re.escape, PROVIDERS)) + r")(?: #\d+)?): "
SPEAKER_PREFIX = re.compile("^" + SPEAKER_LABEL)
SPEAKER_LINE = re.compile(r"(?m)^(?=" + SPEAKER_LABEL + ")")
HISTORY_TURN_SEPARATOR = re.compile(r"\n(?=" + SPEAKER_LABEL + ")")
MARKDOWN_PREFIX = re.compile(r"^[#>*\-+\d.)\s`]+")


FILE_REF_LINE = re.compile(
    r"^(?:[~/@]|[A-Za-z]:\\|\.{1,2}/|\S+/\S+|\S+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?)$"
)


def compact_line(text, limit=34):
    fallback = ""
    in_file_list = False
    for raw in text.splitlines():
        stripped = raw.strip()
        if not stripped:
            in_file_list = False
            continue
        if stripped.startswith("```"):
            continue
        cleaned = MARKDOWN_PREFIX.sub("", stripped).strip()
        if not cleaned:
            continue
        single = re.sub(r"\s+", " ", cleaned)
        if not fallback:
            fallback = single
        if BOILERPLATE_HEADER.match(single):
            in_file_list = True
            continue
        if in_file_list and FILE_REF_LINE.match(single):
            continue
        in_file_list = False
        return single if len(single) <= limit else single[: limit - 1].rstrip() + "…"
    return fallback if len(fallback) <= limit else fallback[: limit - 1].rstrip() + "…"


def board_read_time():
    # macOS system Python 3.9 uses a per-process origin for time.monotonic().
    # Use the kernel clock so a restarted worker and standalone forms agree.
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC) // 1000


def git_common_root(cwd, *, include_subdirectories=False):
    if not cwd:
        return None
    path = Path(cwd)
    if not include_subdirectories and not (path / ".git").exists():
        return None
    try:
        result = subprocess.run(
            ["/usr/bin/git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True,
            text=True,
        )
    except OSError:
        return None
    if result.returncode != 0:
        return None
    common_dir = Path(result.stdout.rstrip("\n"))
    if common_dir.is_absolute() and common_dir.name == ".git":
        return str(common_dir.parent)
    return None


def same_workspace(cwd1, cwd2, *, root_cache=None):
    if not cwd1 or not cwd2:
        return False
    if cwd1 == cwd2:
        return True
    if root_cache is None:
        root_cache = {}
    if cwd1 not in root_cache:
        root_cache[cwd1] = git_common_root(cwd1)
    root1 = root_cache[cwd1]
    if not root1:
        return False
    if cwd2 not in root_cache:
        root_cache[cwd2] = git_common_root(cwd2)
    return root1 == root_cache[cwd2]


BOILERPLATE_HEADER = re.compile(
    r"^(?:files mentioned by the user|referenced files|attached files)\s*:$",
    re.I,
)


def strip_send_history(note, body):
    if note and body.startswith(note + "\n\n"):
        return body[len(note) + 2 :]
    if body == note:
        return ""
    return body
