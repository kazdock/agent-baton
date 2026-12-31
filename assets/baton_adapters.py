"""Baton-side adapter registry, conversation readers and workspace resolution."""

import contextlib
import dataclasses
import external
import json
import os
import sqlite3
import uuid
from baton_common import (
    Adapter, HANDOFF_OPEN, UNKNOWN_TARGET_OFFSET, body_variants, identified_prompt, match_filtered,
    match_markdown, match_pasted, match_plain, normalize_newlines, strip_send_history,
)
from baton_store import connect, find_pair
from external import BatonError
from providers import PROVIDERS, REGISTRY, STATE
from typing import Optional, Protocol


@dataclasses.dataclass(frozen=True)
class Session:
    provider: str
    id: str
    title: str
    cwd: str
    updated_ms: int = 0
    origin_cwd: str = ""

    def messages(self):
        return adapter(self.provider).reader(self.id).messages()

    def inspect(self):
        return adapter(self.provider).reader(self.id).inspect()


class ConversationReader(Protocol):
    """Bound to one conversation. Only complete turns can be used for checkpoints."""

    def revision(self) -> Optional[str]: ...
    def messages(self) -> list: ...
    def inspect(self) -> dict: ...


class Abbreviated(str):
    pass


class AnnotatedMessage(str):
    """Keep the raw message for history hashes, with the observed attachment alongside."""

    def __new__(cls, text, details):
        obj = super().__new__(cls, text)
        obj.details = details
        return obj


def observed_text(row):
    if row.get("abbreviated"):
        return Abbreviated(row["text"])
    if "comment" in row:
        return AnnotatedMessage(row["text"], row)
    return row["text"]


class ExternalReader:
    """Retain the first version and its messages together. Every recheck is live."""

    def __init__(self, owner, sid):
        self.owner = owner
        self.sid = sid
        self.snapshot = None

    def read(self, timeout=None):
        data = self.owner.call("read_messages", id=self.sid, timeout=timeout)
        rows = data["messages"]
        if data["completeness"] != "full" or any(row.get("truncated") for row in rows):
            raise BatonError("会話履歴を完全に取得できません。")
        return dict(messages=[(row["role"], observed_text(row)) for row in rows],
                    times=[row.get("timestampMs") for row in rows],
                    revision=data["revision"], completeness="full",
                    last_event_ms=data.get("updatedAtMs"), active_since_ms=data.get("activeSinceMs"), cache_miss=data.get("cacheMiss", True),
                    in_progress=data.get("inProgress", False))

    def inspect(self):
        if self.snapshot is None:
            self.snapshot = self.read()
        return self.snapshot

    def messages(self):
        return self.inspect()["messages"]

    def revision(self):
        try:
            if "revision" in self.owner.caps:
                return self.owner.call("revision", id=self.sid)["revision"]
            if self.snapshot is None:
                return self.inspect()["revision"]
            return self.read(0.5)["revision"]
        except BatonError:
            return None


class SubprocessAdapter(Adapter):
    exhaustive_discovery = True

    def __init__(self, spec):
        self.spec = spec
        self.provider = spec["id"]
        self.caps = spec["capabilities"]
        self.legacy_peer = spec.get("legacyPeer")
        self.exhaustive_discovery = "receipt_candidates" not in self.caps
        if "project_workspace" in self.caps:
            self.project_workspace = self.resolve_project

    def resolve_project(self, cwd):
        if not cwd:
            return cwd, None
        try:
            data = self.call("project_workspace", cwd=cwd)
        except BatonError:
            return cwd, None
        return data["cwd"], data["project"]

    def verified_route(self, option, known_active):
        if self.spec.get("reconcileArchives"):
            return option["sessionId"] in known_active
        return option["kind"] == "recent" or _load_unarchived_recent_session(self.provider, option["sessionId"])


    def workspace(self, con, pair, sender, source, **options):
        return project_workspace(self, con, pair, sender, source, **options)

    def search_scope(self, con, outbound, pair):
        target = con.execute("SELECT cwd FROM antigravity_targets WHERE seq=?", (outbound["seq"],)).fetchone()
        return dict(pair, target_cwd=target[0]) if target else pair

    def record_project(self, con, seq, cwd, project):
        with con:
            con.execute(
                "INSERT INTO antigravity_targets(seq,cwd,project_id) VALUES(?,?,?) "
                "ON CONFLICT(seq) DO UPDATE SET cwd=excluded.cwd,project_id=excluded.project_id",
                (seq, cwd, project[0]),
            )

    def call(self, op, **params):
        return external.invoke(self.spec, op, **params)

    def validate(self, value):
        if "sessionIdPrefix" in self.spec:
            prefix = self.spec["sessionIdPrefix"]
            try:
                if value != prefix + str(uuid.UUID(value.removeprefix(prefix))):
                    raise ValueError
            except ValueError:
                raise BatonError("会話 ID の形式が不正です。") from None
        if not external.session_id(value):
            raise BatonError("会話 ID の形式が不正です。")
        return value

    def reader(self, sid, hint=None):
        return ExternalReader(self, self.validate(sid))

    def listing(self, archived=False):
        if "list_sessions" not in self.caps:
            return [], False
        data = self.call("list_sessions", includeArchived=archived)
        rows = [r for r in data["sessions"] if archived or not r["archived"]]
        rows.sort(key=lambda row: -(row.get("updatedAtMs") or 0))
        return rows, data["completeness"] == "full"

    def resolve(self, sid):
        if "resolve_session" in self.caps:
            return self.call("resolve_session", id=sid)
        for row in self.listing(True)[0]:
            if row["id"] == sid:
                return row
        raise BatonError("会話を確認できません。")

    def as_session(self, row):
        return Session(self.provider, row["id"], row["title"], row.get("cwd") or "", updated_ms=row.get("updatedAtMs") or 0,
                       origin_cwd=row.get("originCwd", ""))

    def lookup(self, value):
        if not {"resolve_session", "list_sessions"}.intersection(self.caps):
            return Session(self.provider, value, self.spec["name"], "")
        if "recent_sessions" in self.caps:
            return self.as_session(self.call("resolve_session", id=value, lookupOnly=True))
        return self.as_session(self.resolve(value))

    def recent(self):
        rows = self.call("recent_sessions")["sessions"] if "recent_sessions" in self.caps else self.listing()[0]
        return (self.as_session(row) for row in rows)

    def load_recent(self, sid, known_active):
        if "recent_sessions" in self.caps:
            try:
                row = self.call("resolve_session", id=sid, recent=True)
            except external.SessionNotFound:
                return None
            if known_active is not None and row.get("confirmed"):
                known_active.add(sid)
        else:
            row = self.resolve(sid)
        return None if row["archived"] else self.as_session(row)

    def is_archived(self, sid):
        return self.resolve(sid)["archived"]

    def resolve_offlist(self, sids, board=False):
        result = {(self.provider, sid): dict(availability="unknown") for sid in sids}
        try:
            if "resolve_many" in self.caps:
                rows = self.call("resolve_many", ids=list(sids), board=board)["entries"]
                result.update({(self.provider, k): v for k, v in rows.items()})
            elif "resolve_session" in self.caps:
                for sid in sids:
                    try:
                        row = self.resolve(sid)
                    except external.SessionNotFound:
                        result[self.provider, sid] = dict(availability="missing")
                    else:
                        result[self.provider, sid] = self.offlist_entry(row)
            else:
                rows, full = self.listing(True)
                listed = {row["id"]: row for row in rows}
                for sid in sids:
                    if sid in listed:
                        result[self.provider, sid] = self.offlist_entry(listed[sid])
                    elif full:
                        result[self.provider, sid] = dict(availability="missing")
        except BatonError:
            pass  # Keep unresolved members unknown when the provider is unavailable.
        return result

    @staticmethod
    def offlist_entry(row):
        return dict(availability="archived" if row["archived"] else "unknown",
                    title=row["title"], updatedAtMs=row.get("updatedAtMs"))

    def candidates(self, pair, packet, since):
        if "receipt_candidates" in self.caps:
            return self.call("receipt_candidates", cwd=pair["cwd"], targetCwd=pair.get("target_cwd"),
                             packet=packet, since=since)["ids"]
        rows, full = self.listing(True)
        if not full or "read_messages" not in self.caps:
            raise BatonError("受領先を一意に確認できません。")
        return [r["id"] for r in rows]

    def broad_candidates(self, pair, since, limit):
        if "receipt_candidates" in self.caps:
            return self.call("receipt_candidates", cwd=pair["cwd"], since=since, limit=limit)["ids"]
        return []

    def match_post(self, text_norm, body, note, variants):
        match = {"filtered": match_filtered, "markdown": match_markdown, "pasted": match_pasted}.get(self.spec.get("messageFormat"))
        return match(text_norm, body, note, variants) if match else match_plain(text_norm, body, note)

    def foreground(self, pid):
        return self.call("foreground_session", pid=pid)["id"]

    def focused_target(self, sid):
        if "foreground_session" in self.caps:
            with contextlib.suppress(BatonError):
                if self.foreground(None) == sid:
                    return sid
        return None

    def open(self, sid, *, board=False, title=None):
        return self.call("open_session", id=sid, **(dict(board=board, title=title) if "prepare_composer" in self.caps else {}))

    def paste_problem(self, body):
        if "\0" in body and self.spec.get("messageFormat") == "markdown":
            return "本文に入力欄で保持できない NUL 文字があります。保存した全文は「本文をコピー」で取り出せます。"
        if "paste" not in self.caps:
            return "自動貼り付けに対応していません。手動で貼り付けてください。"

    def supports(self, operation):
        return operation in self.caps

    def check_destination(self, sid, linked):
        if "prepare_composer" in self.caps:
            if self.is_archived(sid):
                raise BatonError("選択した会話はアーカイブ済みです。別の送信先を選んでください。")
            return
        # Preserve the manual draft path for a linked recipient that is offline.
        if not linked and not self.load_recent(sid, None):
            raise BatonError("選択した会話はアーカイブ済みです。別の送信先を選んでください。")

    def target_offset(self, sid):
        try:
            return len(self.reader(sid).messages())
        except BatonError:
            if "prepare_composer" in self.caps and "latest_exchange" not in self.caps:
                raise
            # No baseline. Require a timestamp on every candidate post.
            return UNKNOWN_TARGET_OFFSET

    def guard_new(self, con, token, extra, bound):
        if "check_composer" in self.caps:
            if bound:
                self.call("check_composer", token=token, extra=extra)
            return
        if token in bound or find_pair(con, self.provider, token):
            raise BatonError("新規会話を確認できません。")

    def prepare_delivery(self, sid, cwd, *, project=None, existing_only=False, refocus=False):
        if "prepare_composer" in self.caps:
            data = self.call("prepare_composer" if sid else "new_session", cwd=cwd,
                             existingOnly=existing_only, refocus=refocus, project=project, **({"id": sid} if sid else {}))
            return data["token"], data["extra"]
        if not sid:
            if existing_only:
                raise BatonError("既存の入力先を確認できません。")
            return self.call("new_session", cwd=cwd)["id"], ["new"]
        if {"list_sessions", "resolve_session"}.intersection(self.caps) and self.is_archived(sid):
            raise BatonError("選択した会話はアーカイブ済みです。")
        if "open_session" in self.caps and not self.focused_target(sid):
            self.open(sid)
        return sid, []

    def paste(self, action, token, extra, payload, sid):
        params = json.loads(payload) if action == "resume" else dict(body=payload, previous=[], retry=False)
        if "prepare_composer" in self.caps:
            return self.call("paste", token=token, extra=extra, fresh=not sid,
                             **({"id": sid} if sid else {}), **params).get("outcome")
        self.call("paste", id=token, fresh=bool(extra), **params)
        if extra:
            return json.dumps(dict(status="pasted", session=token))

    def recover_paste(self, sid, send):
        result = self.call("recover_composer", id=sid, note=send["note"], body=send["body"])
        return result["token"], result["visible"]


ADAPTERS = {key: SubprocessAdapter(spec) for key, spec in REGISTRY.items()}


def adapter(provider):
    try:
        return ADAPTERS[provider]
    except KeyError:
        raise BatonError("未登録のハーネスです。") from None


def valid_id(provider, value):
    return adapter(provider).validate(value)


def session(provider, value):
    return adapter(provider).lookup(valid_id(provider, value))


def foreground_session_id(provider, pid=None):
    return adapter(provider).foreground(pid)


def database():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    return connect(STATE / "baton.sqlite")


def other_providers(provider):
    return [p for p in PROVIDERS if p != provider]


def received_prompt(provider, text, body, note):
    """Return the authored turn with just the verified handoff quotation removed."""
    if isinstance(text, Abbreviated):
        history = normalize_newlines(strip_send_history(note, body))
        opening = HANDOFF_OPEN.match(history)
        if not opening:
            return None
        visible = normalize_newlines(text.removesuffix("\n［ログ末尾省略］"))
        return identified_prompt(visible, history, opening[0], truncated=True)
    if isinstance(text, AnnotatedMessage):
        if "pastedText" in text.details:
            authored = match_plain(text.details["pastedText"], body, note)
            if authored is not None:
                return "\n".join(part for part in (authored, text.details["comment"]) if part)
        else:
            text = text.details["comment"]
    text_norm = normalize_newlines(text)
    body = normalize_newlines(body)
    note = normalize_newlines(note)
    variants = body_variants(body)
    return adapter(provider).match_post(text_norm, body, note, variants)


def recent_sessions(provider):
    return adapter(provider).recent()


def project_workspace(target, con, pair, sender_ref, source=None, *, recipient_id=None):
    if pair:
        if recipient_id:
            pending = con.execute(
                "SELECT t.cwd,t.project_id FROM antigravity_targets t JOIN deliveries s USING(seq) "
                "WHERE s.pair=? AND s.recipient_id=? AND s.receipt_status='pending' AND s.rewound=0 "
                "GROUP BY t.cwd,t.project_id ORDER BY MAX(s.seq) DESC",
                (pair["id"], recipient_id),
            ).fetchall()
        else:
            pending = []
        if not pending:
            pending = con.execute(
                "SELECT t.cwd,t.project_id FROM antigravity_targets t JOIN deliveries s USING(seq) "
                "WHERE s.pair=? AND s.receipt_status='pending' AND s.rewound=0 "
                "GROUP BY t.cwd,t.project_id ORDER BY MAX(s.seq) DESC",
                (pair["id"],),
            ).fetchall()
        for cwd, project_id in pending:
            project = target.project_workspace(cwd)[1] if os.path.isdir(cwd) else None
            if project and project[0] == project_id:
                return cwd, project

    def folders():
        if pair:
            yield pair["cwd"]
        if source:
            yield source.cwd
            yield source.origin_cwd
        if pair:
            bound = pair.get("bound", ())
            prioritized = []
            for member in bound:
                if member["id"] == sender_ref or member["provider"] == sender_ref:
                    prioritized.append(member)
            for member in bound:
                if member not in prioritized:
                    prioritized.append(member)
            for member in prioritized:
                if source and (
                    member["provider"] == source.provider
                    and member["session_id"] == source.id
                ):
                    continue
                try:
                    item = session(member["provider"], member["session_id"])
                except (BatonError, ValueError, KeyError, OSError, sqlite3.Error):
                    continue
                yield item.cwd
                yield item.origin_cwd

    seen = set()
    for folder in folders():
        if folder and folder not in seen:
            seen.add(folder)
            cwd, project = target.project_workspace(folder)
            if project:
                return cwd, project
    return None, None


def _load_unarchived_recent_session(provider, sid, *, known_active=None):
    try:
        valid_id(provider, sid)
        return adapter(provider).load_recent(sid, known_active)
    except (BatonError, OSError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error):
        return None


def _is_archived_session(provider, sid):
    try:
        return adapter(provider).is_archived(sid)
    except (BatonError, OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        return False
