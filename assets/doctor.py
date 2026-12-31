"""On-demand diagnostics. Only fixed labels, status codes and counts cross into the report."""
import argparse
import os
from concurrent.futures import ThreadPoolExecutor
import json
import subprocess
import time

import diagnostics
import external
from providers import REGISTRY

# name, expectation, required capability
FEATURES = {
    "diagnose": ("自己診断", "Adapter が診断結果を返す", "diagnose"),
    "list_sessions": ("会話一覧", "一覧に重複のない会話がある", "list_sessions"),
    "live": ("ライブ接続", "ライブ情報源に接続できる", "diagnose"),
    "status": ("稼働状態", "ライブ情報または最終ターンから状態を判別できる会話がある", "list_sessions"),
    "read_messages": ("履歴", "同じ会話に依頼と回答があり、読み取り中に更新がない", "read_messages"),
    "unread": ("未読判定", "未読・既読を判定できる会話がある", "unread"),
    "window": ("背面 AX", "表示中のウィンドウを取得できる", "diagnose"),
    "current": ("表示中の会話", "画面から特定した会話が一覧にある", "foreground_session"),
    "composer": ("入力欄", "入力欄を一意に識別できる", "paste"),
    "open_session": ("会話を開く", "指定した会話に移動できる", "open_session"),
    "new_session": ("新規会話", "新しい会話を準備できる", "new_session"),
    "paste": ("貼り付け", "貼り付けた全文が一致する", "paste"),
    "receipt": ("受領", "転送内容の受領を確認できる", "read_messages"),
    "archive": ("アーカイブ", "会話をアーカイブできる", "archive"),
}
PASSIVE = {"list_sessions", "live", "status", "read_messages", "unread", "window", "current", "composer"}
LABELS = {"pass": "正常", "warn": "要確認", "fail": "異常", "unknown": "未確認", "unsupported": "非対応"}
REASONS = {
    "permission": "実行元にアクセシビリティ権限が必要",
    "inactive": "起動してウィンドウを表示してください",
    "conversation": "既存会話を単独表示してください。Codex は依頼文、Claude は Code タブを表示",
    "sidebar": "サイドバーに識別可能な会話を表示してください",
    "empty": "会話がありません",
    "sample": "完了した会話で再確認してください",
    "changed": "読み取り中に更新されました",
    "fallback": "一部の情報源を取得できません",
    "offline": "接続設定なし",
    "mismatch": "画面の情報とローカルの会話を照合できません",
    "missing": "期待した構造を確認できません",
    "timeout": "時間切れ",
    "invalid": "応答形式が不正です",
    "unavailable": "取得できません",
    "manual": "実操作が必要です",
    "skipped": "検査結果なし",
}
COUNTS = dict(total="対象", known="判定", rows="表示行", user="依頼", assistant="回答", warnings="警告", attempts="調査数")


EN = os.environ.get("BATON_LANGUAGE") == "en"
if EN:
    ENGLISH = {
        "diagnose": ("Self-test", "Adapter returns diagnostics"),
        "list_sessions": ("Sessions", "Unique sessions are listed"),
        "live": ("Live connection", "Live source is reachable"),
        "status": ("Activity", "Live data or last turn identifies activity"),
        "read_messages": ("History", "A request and reply are available without concurrent changes"),
        "unread": ("Unread", "Read status can be determined"),
        "window": ("Background AX", "A visible window is accessible"),
        "current": ("Current session", "The displayed conversation matches a listed session"),
        "composer": ("Composer", "Exactly one input is identified"),
        "open_session": ("Open", "The target conversation opens"),
        "new_session": ("New", "A new conversation can be prepared"),
        "paste": ("Paste", "Pasted text matches exactly"),
        "receipt": ("Receipt", "Delivery can be confirmed"),
        "archive": ("Archive", "The conversation can be archived"),
    }
    FEATURES = {k: (*ENGLISH[k], v[2]) for k, v in FEATURES.items()}
    LABELS = {"pass": "OK", "warn": "Review", "fail": "Failed", "unknown": "Unknown", "unsupported": "Unsupported"}
    REASONS = dict(permission="Allow Accessibility access for the launching app",
                   inactive="Launch the app and show its window",
                   conversation="Show a single conversation, including a prompt in Codex or the Code tab in Claude",
                   sidebar="Show identifiable conversations in the sidebar",
                   empty="No conversations", sample="Retry with a completed conversation",
                   changed="Changed while reading", fallback="Some sources unavailable",
                   offline="Connection not configured", mismatch="Screen does not match local history",
                   missing="Expected structure missing", timeout="Timed out",
                   invalid="Invalid response", unavailable="Unavailable",
                   manual="Requires interaction", skipped="No result")
    COUNTS = dict(total="Total", known="Known", rows="Rows", user="Requests", assistant="Replies",
                  warnings="Warnings", attempts="Checked")


def validate(result):
    checks = result["checks"]
    external.require(isinstance(checks, dict) and bool(checks) and checks.keys() <= PASSIVE)
    for item in checks.values():
        external.require(isinstance(item, dict) and item.keys() <= {"status", "reason", *COUNTS}
                         and item["status"] in LABELS and ("reason" not in item or item["reason"] in REASONS))
        for key in item.keys() & COUNTS.keys():
            external.require(type(item[key]) is int and 0 <= item[key] < 2**31)


def inspect(provider):
    started = time.monotonic()
    spec = REGISTRY[provider]
    caps = spec["capabilities"]
    checks = {}
    for key, (_, _, capability) in FEATURES.items():
        if capability not in caps:
            checks[key] = dict(status="unsupported")
        else:
            checks[key] = dict(status="unknown", reason="skipped" if key in PASSIVE else "manual")
    if "diagnose" in caps:
        try:
            reply = external.checked_response(spec, "diagnose", {}, min(20, external.operation_timeout(spec, "diagnose")))
            if "error" in reply:
                reason = {"permission_denied": "permission", "timeout": "timeout"}.get(reply["error"], "unavailable")
                checks["diagnose"] = dict(status="unknown" if reason == "permission" else "fail", reason=reason)
            else:
                for key, item in reply["result"]["checks"].items():
                    if checks[key]["status"] != "unsupported":
                        checks[key] = item
                checks["diagnose"] = dict(status="pass")
        except subprocess.TimeoutExpired:
            checks["diagnose"] = dict(status="fail", reason="timeout")
        except OSError:
            checks["diagnose"] = dict(status="fail", reason="unavailable")
        except Exception as error:
            # Isolate a broken adapter. Never export its exception or arbitrary stdout.
            reason = "timeout" if isinstance(error, external.ProtocolError) and str(error) == "timeout" else "invalid"
            checks["diagnose"] = dict(status="fail", reason=reason)
    for item in checks.values():
        item["label"] = LABELS[item["status"]]
        item["observed"] = " · ".join(filter(None, [REASONS.get(item.get("reason")),
            *(f"{label} {item[k]}" for k, label in COUNTS.items() if k in item)]))
    try:
        version = diagnostics.provider_version(provider)
    except (TypeError, ValueError, KeyError, OSError):
        version = None
    return dict(provider=provider, providerVersion=version,
                retry=f"baton doctor {provider} --json", elapsedMs=round((time.monotonic()-started)*1000), checks=checks)


def main(argv):
    parser = argparse.ArgumentParser(description="Check enabled apps without interacting with their windows" if EN else "有効なハーネスを画面操作なしで一括診断")
    parser.add_argument("provider", nargs="?", choices=list(REGISTRY))
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    start = time.monotonic()
    with ThreadPoolExecutor() as pool:
        reports = list(pool.map(inspect, [args.provider] if args.provider else REGISTRY))
    elapsed = round((time.monotonic()-start)*1000)
    if args.json:
        print(json.dumps(dict(schema="agent-baton.doctor.v1", elapsedMs=elapsed, reports=reports,
                              features={k: dict(name=n, expected=e) for k, (n,e,_) in FEATURES.items()}),
                         ensure_ascii=False, indent=2))
    else:
        for report in reports:
            print(report["provider"], report["providerVersion"] or ("Unknown version" if EN else "版不明"), report["elapsedMs"], "ms")
            for key, item in report["checks"].items():
                print(" ", FEATURES[key][0], item["label"], item["observed"])
        total = f"Total: {len(reports)}" if EN else f"計 {len(reports)} 件"
        print(f"{total} / {elapsed} ms")
    return int(any(c["status"] == "fail" for r in reports for c in r["checks"].values()))
