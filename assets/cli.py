"""Interactive Agent Baton handoff from the terminal."""

import argparse
import base64
from contextlib import closing, contextmanager
import fcntl
from itertools import islice
import shutil
import sqlite3
import subprocess
import sys

import baton


@contextmanager
def send_lock():
    with (baton.STATE / "send.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def label(text):
    return "".join(c if c.isprintable() else " " for c in text)


def use_fzf():
    return sys.stdin.isatty() and sys.stderr.isatty() and shutil.which("fzf")


def choose_fzf(prompt, options):
    # Keep identity separate from titles, which can be identical.
    rows = "".join(f"{index}\t{label(title)}\n" for index, (title, _) in enumerate(options))
    result = subprocess.run(
        ["fzf", "--no-multi", "--layout=reverse", "--delimiter=\t",
         "--with-nth=2..", "--prompt", prompt + " > "],
        input=rows, stdout=subprocess.PIPE, encoding="utf-8",
    )
    if result.returncode in (1, 130):
        raise KeyboardInterrupt
    if result.returncode:
        raise baton.BatonError(f"fzf が終了コード {result.returncode} で終了しました。")
    index = int(result.stdout.split("\t", 1)[0])
    return options[index][1]


def choose(prompt, options):
    if not options:
        raise baton.BatonError(f"{prompt}の候補がありません。")
    if use_fzf():
        return choose_fzf(prompt, options)
    visible = options
    while True:
        print(prompt, file=sys.stderr)
        for number, (title, _) in enumerate(visible, 1):
            print(f"{number}  {label(title)}", file=sys.stderr)
        key = ask("番号・検索語（Enter で先頭）> ").strip()
        if not key and visible:
            return visible[0][1]
        if key.isascii() and key.isdecimal():
            if 1 <= int(key) <= len(visible):
                return visible[int(key) - 1][1]
        else:
            visible = [row for row in options if key.casefold() in row[0].casefold()]


def ask(prompt):
    print(prompt, end="", file=sys.stderr, flush=True)
    return input()


def source_candidates(con, provider, all_sessions):
    recent = baton.recent_sessions(provider)
    if all_sessions:
        yield from recent
        return
    seen = set()
    for source in islice(recent, 30):
        seen.add(source.id)
        yield source
    for (sid,) in con.execute(
        "SELECT DISTINCT session_id FROM nodes WHERE provider=? AND session_id IS NOT NULL",
        (provider,),
    ):
        if sid not in seen:
            source = baton._load_unarchived_recent_session(provider, sid)
            if source:
                yield source


def sources(con, all_sessions):
    # A terminal handoff to a new chat starts without a destination session ID.
    # Resolve those receipts before displaying either end's link indicator.
    with (baton.STATE / "send.lock").open("a") as lock:
        for (seq,) in con.execute("SELECT s.seq " + baton.PENDING_RECEIPTS).fetchall():
            try:
                baton.check_pending_receipt(con, seq, lock)
            except (baton.BatonError, OSError, ValueError, KeyError, sqlite3.Error):
                continue
    options = []
    for provider in baton.PROVIDERS:
        try:
            for source in source_candidates(con, provider, all_sessions):
                pair = baton.find_pair(con, provider, source.id)
                name = baton.REGISTRY[provider].get("name", provider)
                title = f"[{name}] {source.title}"
                if pair:
                    partners = [baton.member_short_label(pair, m) for m in pair["participants"]
                                if (m["provider"], m["session_id"]) != (provider, source.id)]
                    if partners:
                        title += "  ↔ " + "・".join(partners)
                updated = source.updated_ms
                options.append((updated, title, source))
        except (baton.BatonError, OSError, ValueError, sqlite3.Error) as exc:
            print(f"{provider} の候補を取得できません: {exc}", file=sys.stderr)
    options.sort(key=lambda row: row[0], reverse=True)
    return [(title, source) for _, title, source in options]


def destination(con, source, all_sessions):
    with send_lock():
        pair = baton.find_pair(con, source.provider, source.id)
        if pair:
            baton.observe(con, pair)
    choices = baton.routes(con, source, offer_recent=True, terminal=True,
                           recent_limit=None if all_sessions else 20)
    kinds = {"linked": "連携中", "return": "戻り先", "new": "新規", "recent": "既存"}
    priority = {"linked": 0, "return": 0, "new": 1, "recent": 2}
    ordered = sorted(choices["options"], key=lambda item: (
        priority[item["kind"]], item["value"] != choices["default"],
    ))
    options = []
    for item in ordered:
        provider = item["provider"]
        title = item["label"]
        if item["kind"] in ("linked", "return") and item["sessionId"]:
            title = baton._member_display_title(provider, item["sessionId"], title)
        participant = item.get("shortLabel") or baton.REGISTRY.get(provider, {}).get("name", provider)
        name = f"{kinds[item['kind']]}  [{participant}] {title}"
        options.append((name, (name, item)))
    return choose("転送先", options)


def pending(con, source, route):
    target = baton.parse_route_choice(route)
    if target["k"] != "member":
        return None
    pair = baton.find_pair(con, source.provider, source.id)
    if not pair or pair["id"] != target["p"]:
        return None
    baton.observe(con, pair)
    sender = baton.member_of_session(pair, source.provider, source.id)
    row = con.execute(
        """SELECT seq, created_ms FROM deliveries JOIN drafts USING(seq)
           WHERE pair=? AND sender_id=? AND recipient_id=?
             AND pasted=0 AND receipt_status='pending' AND rewound=0 ORDER BY seq DESC LIMIT 1""",
        (pair["id"], sender["id"], target["m"]),
    ).fetchone()
    if row:
        return f"{row['seq']}:{row['created_ms']}:{pair['id']}"


def bind_destination(con, item, all_sessions):
    provider = item["provider"]
    linked = {row[0] for row in con.execute(
        "SELECT session_id FROM nodes WHERE provider=? AND session_id IS NOT NULL",
        (provider,),
    )}
    candidates = (s for s in baton.recent_sessions(provider) if s.id not in linked)
    options = [(f"{s.title} [{s.id}]", s) for s in islice(candidates, None if all_sessions else 30)]
    selected = choose("貼り付けた会話", options)
    route = baton.parse_route_choice(item["value"])
    with send_lock():
        baton.manual_bind_slot(con, route["p"], route["m"], selected.id)
    print(label(f"{selected.title} と紐付けました。"), file=sys.stderr)


def run(con, args):
    source = choose("転送元", sources(con, args.all))
    target, item = destination(con, source, args.all)
    route = item["value"]
    print(label(f"[{source.provider}] {source.title} → {target}"), file=sys.stderr)
    with send_lock():
        token = pending(con, source, route)
    actions = []
    if token:
        actions = [("再コピー", "copy"), ("貼り付け済みにする", "mark"), ("破棄", "discard"),
                   ("破棄して新しく作る", "replace")]
    if item.get("pending"):
        if not actions:
            actions.append(("新しい下書きを作る", "create"))
        actions.append(("貼り付けた会話と紐付ける", "bind"))
    action = choose("下書きの操作", actions) if actions else "create"
    if action == "bind":
        bind_destination(con, item, args.all)
        return
    if action in ("create", "replace"):
        note = ask("依頼文（省略可）> ")
    with send_lock():
        if pending(con, source, route) != token:
            raise baton.BatonError("下書きが更新されました。もう一度選んでください。")
        if action in ("create", "replace"):
            result = baton.paste(con, source, note, route, latest=args.latest, copy_only=True)
            if action == "replace" and result.get("token") != token:
                baton.pending_action(con, token, "discard")
        else:
            result = baton.pending_action(con, token, action)
            if action != "copy":
                print(result.get("message", "下書きを破棄しました。"), file=sys.stderr)
                return
    if "body" in result:
        body = result["body"]
        if args.stdout:
            sys.stdout.buffer.write(body.encode("utf-8"))
            return
        encoded = base64.b64encode(body.encode("utf-8")).decode("ascii")
        if len(encoded) > 75 * 1024:
            print("長文のため端末によってはコピーが途切れます。全文の出力には --stdout を使えます。",
                  file=sys.stderr)
        print(f"\033]52;c;{encoded}\a", end="", flush=True)
        print(f"コピーを要求しました（{len(body)}文字）。転送先に貼り付けてください。")
    else:
        print(result["status"], file=sys.stderr)


if __name__ == "__main__":
    if sys.argv[1:2] == ["doctor"]:
        import doctor
        sys.exit(doctor.main(sys.argv[2:]))
    if sys.argv[1:2] == ["adapter"]:
        import adapter_tools
        sys.exit(adapter_tools.main(sys.argv[2:]))
    parser = argparse.ArgumentParser(description="端末から Baton を渡す")
    parser.add_argument("--stdout", action="store_true", help="転送本文だけを標準出力へ書く")
    parser.add_argument("--latest", action="store_true", help="直近の返答だけを添付")
    parser.add_argument("--all", action="store_true", help="件数制限なしで会話を検索")
    args = parser.parse_args()
    try:
        with closing(baton.database()) as database:
            run(database, args)
    except (KeyboardInterrupt, EOFError):
        sys.exit("中断しました。")
    except (baton.BatonError, OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(str(exc))
