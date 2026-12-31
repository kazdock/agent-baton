---
name: agent-baton-adapter
description: Agent Baton 用の外部ハーネス Adapter を新規作成するとき、または既存 Adapter の機能追加・診断・不具合修正を行うときに使う。通常の会話転送や Agent Baton 本体の開発には使わない。
---

# Agent Baton 外部 Adapter の作成と保守

利用者の Mac 上にある AI ハーネスを Agent Baton に接続するための外部 Adapter（`~/Library/Application Support/Agent Baton/adapters/<id>/`）を作成・診断・修正する。

## 稼働版の契約を確認する

このファイルの実体から見て `../../backend/cli.py`（配備版）、`../../assets/cli.py`（開発版）、`/Applications/Agent Baton.app/Contents/Resources/backend/cli.py` の順に探す。
`/usr/bin/python3 -B "<cli.py>" adapter env --json` を実行し、返された `contractDoc` を読む。以下も同じ CLI を使う。同梱 Adapter がなくても作成できる。

## 守る境界

- 本体にアプリ固有の分岐を足さず、観測できた機能だけを宣言する。重大な制限や対象アプリ側の改修は先に利用者と相談する。
- 発言は利用者とアシスタントの本文を順に返し、ツール出力や圧縮要約を混ぜない。欠落があれば full にしない。`<reference_conversations ...>` は原文を保ち、受領判定・引用除去・差分管理は本体に任せる。
- 貼り付けは共通補助を使い、対象と全文一致の確認まで。自動送信せず、手書き下書きは composer_occupied で保護し、クリップボードを直接上書きしない。
- 子プロセスを別セッションに切り離さない。転送・受領の試験は一時的な `BATON_STATE_DIR` で行う。対象アプリは隔離されない。画面操作は作業を妨げないテスト会話に限り、実投稿・課金には明示許可を得る。

## 診断と導入

- 修正時は `diagnosticsDir/<id>__<feature>.json` の providerVersion、stage、expected、observed を確認する。画面は `adapter ax-inspect --bundle-id <bundle-id> --redact` で調べる。記録は手動削除せず同じ操作の成功で解消する。
- `adapter verify <ディレクトリまたはID> --json` で読み取りとエラー応答を検証し、失敗を解消する。未対応・未検証と制限を明示する。
- 導入先は `userAdaptersDir/<id>/`。新規は無効のまま配置し「設定 → ハーネスと列表示 → 再スキャン」から確認・有効化を案内する。manifest またはワーカーの変更後も再スキャンする。
