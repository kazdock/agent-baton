# Adapter 契約 v1

Adapter はアプリの会話と操作結果を報告する。Agent Baton が転送文を作り、差分位置・受領・引用除去・履歴を管理する。会話を開けても全履歴を読めるとは限らないため、操作ごとに対応を宣言する。

## 登録する

1 Adapter を 1 ディレクトリにまとめ、直下に UTF-8 の `manifest.json`（64 KiB 以内）を置く。有効化した Adapter のコードは利用者の権限で実行される。サブプロセスはセキュリティサンドボックスではない。内容と更新元を信頼できるものだけを置く。AX が必要なら実行環境で権限を確認し、許可を仮定しない。

| 優先順 | 場所 |
| --- | --- |
| 1 | 同梱領域 `Contents/Resources/adapters/<id>/`。ソース実行時はリポジトリ直下の `adapters/<id>/` |
| 2 | `~/Library/Application Support/Agent Baton/adapters/<id>/` |

同じ領域ではフォルダ名順に処理する。ID または Bundle ID が大文字小文字を無視して登録済みなら、後の Adapter 全体をスキップする。読み取れないマニフェストや未対応の版もスキップする。配置・差し替え・取り外しの後は「設定」→「ハーネスと列表示」で再スキャンする。CLI は起動ごとに検出する。ユーザー領域の変更時に本体のビルドや署名は不要。フォルダへのシンボリックリンクも利用できる。

アプリと CLI は `~/Library/Application Support/Agent Baton/adapters.json` を共有する。配列順が表示順で、各要素は `{"id":"example","state":"visible"}` の形式。状態は `visible`（列を表示）、`hidden`（有効・一覧の定期更新なし）、`disabled`（無効）。同梱品は初期表示し、未設定のユーザー追加品は実行しない。初期順は同梱品、ユーザー追加品の順で、それぞれ任意の整数 `order`、フォルダ名の順。`list_sessions` を持たないものは有効化しても列を作らない。保存時に配置元も `bundled` として記録する。同じ ID・同じ配置元で再配置すると状態を復元し、配置元が変われば初期状態に戻す。旧設定では ID で照合する。更新元を変更する際は取り外す前に無効化する。未導入でも履歴と設定を保持する。

以下はマニフェストの例。

```json
{
  "protocolVersion": 1,
  "id": "example-editor",
  "name": "Example Editor",
  "bundleIds": ["com.example.editor"],
  "command": ["/usr/bin/python3", "-IB", "adapter.py"],
  "capabilities": ["list_sessions", "resolve_session", "read_messages"]
}
```

| フィールド | 型と制約 |
| --- | --- |
| protocolVersion | 整数 1。互換性のない変更では版を上げる |
| id | フォルダ名と同じ `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`。baton、constructor、prototype、toString、valueOf、hasOwnProperty、isPrototypeOf、propertyIsEnumerable、toLocaleString は大文字小文字を問わず予約。DB・診断・引用の `source` に使う不変の識別子 |
| name | 空白だけではない表示名。改名しても id は維持 |
| command | 空でない文字列の配列。先頭は絶対パスかパッケージ内の相対パス。作業ディレクトリは Adapter のディレクトリ。シェル、PATH 検索、チルダや環境変数の展開は使わない |
| capabilities | 下表の操作名の配列。最低1個。各操作は独立し、未宣言の操作は起動しない |
| bundleIds | 任意。英数字と `._-` からなる Bundle ID の配列。既定は空。前面検出には foreground_session の宣言も必要 |
| worker | 任意の真偽値。true は下記の JSON Lines、既定は単発。watchPaths は予約 |
| timeoutMs | 任意。宣言した操作名をキー、1〜90000 の整数を値とするオブジェクト。既定 2000（revision は 500） |
| historyLimitMiB | 任意。read_messages の応答上限。1〜64 の整数で既定は 16 |
| color / starred / sidebar | 任意。テーマの ink 色名、スター表示、サイドバーからの未読取得。色の省略時は ID から割り当てる |
| openRequiresAccessibility / foregroundRequiresAccessibility / archiveRequiresAccessibility | 任意の真偽値。画面遷移、前面取得、アーカイブ時の AX 権限案内。省略時は事前チェックなし |
| warnings | 警告コードから表示文または null（表示不要）への辞書。コロン以降は付加情報 |
| reconcileArchives / archiveUnknownWarning | 確認済みアーカイブを古い一覧から除外するか、一覧のアーカイブ状態が不明な場合の警告コード |

例の Python `-IB` はパッケージのディレクトリや `PYTHONPATH` を自動で読み込まない。同梱モジュールにはスクリプトのディレクトリ、`adapter_sdk` には `os.environ["BATON_BACKEND"]` を明示的に `sys.path` に加える。

## 通信する

既定は 1 操作につき 1 プロセス。標準入力から UTF-8 JSON オブジェクトを EOF まで読み、標準出力に 1 オブジェクトを書いて終了コード 0 で終了する。成功時は result、操作失敗時は error のどちらか一方を返す。標準出力にログを混ぜない。標準エラーは破棄する。例は同じ呼び出しに対する要求と応答。

```json
{"protocolVersion":1,"operation":"read_messages","params":{"id":"chat-1"}}
```

```json
{"protocolVersion":1,"result":{"id":"chat-1","revision":"v1-77","completeness":"full","messages":[{"role":"user","text":"確認して"},{"role":"assistant","text":"確認しました"}]}}
```

```json
{"protocolVersion":1,"error":"unavailable"}
```

`worker: true` では command の末尾に `--worker` を追加する。同じ形式の要求・応答をそれぞれ UTF-8 の1行とし、応答ごとに flush する。1つのホストプロセスで Adapter ごとに直列化し、次の要求まで接続を維持する。標準入力の EOF で終了すること。状態は揮発性で、時間切れ・切断後の次の操作は新しいプロセスで始まる。失敗した操作を自動再送しない。

同梱品もこの経路で起動する。ランナーが設定する `BATON_BACKEND` は共通の Python 補助モジュールと署名済み `desktop` の場所を示す。Python を使わない Adapter には不要。

### 操作スキーマ

以下の型は JSON で表現する。引用符のないキーはフィールド名、`?` は省略可、`|` は選択、`T[]` は配列。時刻は Unix ミリ秒の非負整数（2⁵³ 未満）、不明なら null または省略。発言本文の原文以外の文字列は NUL を含めない。

```text
ID       = 印字可能な1〜512文字。先頭のハイフンは禁止。アカウント・プロファイルをまたいで一意かつ安定
Session  = {id: ID, title: 非空文字列, archived: boolean, cwd?: 絶対パス|null, updatedAtMs?: 時刻}
Message  = {role: "user"|"assistant", text: 非空文字列, timestampMs?: 時刻, truncated?: boolean}
Snapshot = {id: ID, messages: Message[], revision: 非空文字列(512文字以内),
            completeness: "full"|"partial"|"unknown", updatedAtMs?: 時刻, inProgress?: boolean}
Verified = {id: ID, verified: true}
```

| operation | params | result と成功の条件 |
| --- | --- | --- |
| diagnose | `{}` | 任意。画面操作を伴わない[連携診断](#連携診断) |
| list_sessions | `{includeArchived: boolean}` | `{sessions: Session[], completeness: "full"\|"partial"}`。ID 重複不可。要求された範囲に漏れがあれば partial |
| resolve_session | `{id: ID}` | Session。存在しない場合だけ not_found。確認不能なら unavailable |
| read_messages | `{id: ID}` | Snapshot。古い発言から会話順。ツール・内部指示・進捗を除き、引用付き投稿の原文を維持 |
| foreground_session | `{pid: 正整数\|null}` | `{id: ID}`。指定プロセスの前面会話を返す。null は現在の前面。曖昧なら target_changed |
| open_session | `{id: ID}` | Verified。指定会話への遷移を確認。`board: true` が明示されたときだけ、起動要求に成功して到達を確認できなければ `{id: ID, launched: true, verified: false}` も返せる。未読印は維持する |
| new_session | `{cwd: string}` | `{id: ID, cwd: string, fresh: true}`。指定場所に新しい空の会話を確認。空文字は場所指定なし。ID 発行前なら自動入力を見送る |
| paste | `{id: ID, fresh: boolean, body: string, previous: string[], retry: boolean}` | Verified。入力直前に対象を再確認。fresh は新規会話。空欄か previous の既知の本文だけを置換し、同一本文なら重複入力しない。入力後に対象 ID と全文の一致を検証。投稿しない |
| unread | `{ids: ID[]}` | `{states: {ID: boolean\|null}}`。要求した ID だけをキーにする。未取得・null は不明 |
| archive | `{id: ID}` | Verified。指定会話のアーカイブを確認。明示操作は `session_inventory.py --provider <provider> --archive-external <id>` |

要求に id があれば返却する id も一致させる。会話を識別するキーは Provider ID と会話 ID の組。タイトルや作業場所の一致だけで代替しない。一覧外なら resolve_session を使い、未対応なら一覧の再取得で確認する。一覧から漏れただけで過去の参加者や履歴は削除しない。

### 任意の拡張

以下も同じ v1 エンベロープで扱う。ビルトイン専用の通信経路はない。単発の Adapter は上記の基本操作だけで動作する。

| operation | params | result |
| --- | --- | --- |
| revision | id | id, revision。本文を転送せず更新を確認 |
| recent_sessions | 空 | sessions。最近の転送候補。resolve_session の recent 指定時は候補資格も再確認し、lookupOnly なら基本情報だけを取得 |
| resolve_many | ids, board | entries。ID ごとの availability（archived / missing / unknown）、任意の title と updatedAtMs |
| linked_title | id, confirmed | id, title。confirmed は同じ Adapter でアーカイブを確認した ID 群。遷移不可なら title は null |
| latest_exchange | id | id, state, prompt?, reply?。開いている会話の直近の投稿と回答。state は complete（両方の全文を確認）、partial（部分表示）、working（生成中）、approval（許可待ち）、not_open（対象未表示）、unavailable（確認不能）。操作ボタンや処理ログは本文から除く。complete の回答だけを latest で転送できる。read_messages と併用する場合もプレビューはこの操作を優先し、差分は完全な履歴から計算する。履歴・差分・受領判定には使わない |
| first_post_receipts | handoff（引用開始行） | posts は {id, sha256, text?} の配列。指定の開始行を含む場合は投稿全文 text も返せる。会話 ID と投稿済みの先頭ユーザー発言の対応を安定して確認し、全文の UTF-8 バイト列の SHA-256 を小文字の16進64桁で返す。下書き・省略・推測は除外し、同じ ID は一度だけ返す |
| receipt_candidates | cwd, since, packet と targetCwd または limit | ids。時刻・ワークスペースによる探索と、その後の範囲を広げた探索。受領判定は本体が行う |
| project_workspace | cwd | cwd, project。登録先がある場合は先頭が ID の文字列配列、なければ null |
| prepare_composer | id, cwd, existingOnly, refocus, project | id, token, extra。会話を開き、入力先の照合に使う文字列と文字列配列を返す |
| check_composer | token, extra | verified。新規入力欄の再照合 |
| recover_composer | id, body, note | id, token, extra, visible。貼り付け直前の画面変更時に再照合。visible は投稿が見えているかを表す |

- `prepare_composer` は `check_composer` と `paste` を併せて宣言する。この場合に限り new_session で ID 発行前の入力欄を扱える。cwd, existingOnly, refocus, project を受け、token と extra を返す。paste は token と extra を追加で受け取り、ID 発行前は id を省く。既存下書きを保護し、対象と全文が一致したときだけ verified を返す。入力先が確定した場合は outcome に status と session を含む JSON 文字列を返せる。既存会話の open_session では board, title も受け取れる。
- 一覧ワーカーには groups, fresh, awayMs, socket を渡す。セッションには folders, repositories, projectId, projectName, localGitDir, status, statusSource, requestAtMs, lastTurn, lastTurnSource, pinned, unread, unreadSource, sideSessions, subagentActivityAtMs を付加できる。snapshot は保存時の状態、liveQuestion は稼働中の質問、alsoWaitingForUser は waiting_for_approval と同時に発生している入力待ち、readReceipt は明示的な既読を示す。応答の provisional で未読取得前の先行表示を許可する。unread の details は ID ごとの unreadSource と sideSessions。どちらも warnings を返せる。
- Claude の `unreadSource: "claude_reply_after_focus"` は、最終表示時刻より新しい完了返答があることを示す。このとき `unread` は `null` のままにして未読数に含めない。サイドバーで既読・未読を確認できた場合は `claude_sidebar` とその真偽値を優先する。
- read_messages は activeSinceMs, cacheMiss（不一致をキャッシュ可能か）、発言ごとの pastedText と comment（添付本文と追記）を返せる。原文は text に残す。messageFormat は plain（既定）、markdown、filtered（制御文字の除去）、pasted（貼り付けブロック）。sessionIdPrefix を宣言すると、その接頭辞と正規形 UUID の組だけを受け付ける。
- desktopCapture は共通 AX ヘルパーの取得方法。foreground_session は board と sessionOnly を受け取れる。errorDetails が true の場合は本文を含めないエラー案内 message と diagnostic を返せる。

### 受領と差分

- full は先頭から現時点までの転送対象の本文と順序を復元できる場合だけ。画面内のみ、欠落・圧縮・省略ありなら partial、範囲が分からなければ unknown。個別の末尾省略は truncated にも明記する。既定のログに明示的な省略記録がある場合に限り、abbreviated で原文の残存部分を保持できる。識別子付きの引用の先頭が送信記録と一致した場合だけ照合し、省略を履歴に示す。v1 は完全な履歴だけを履歴による受領照合、差分計算、引用除去、未転送件数に利用する。履歴を転送する場合も full が必要。直近の回答単体は latest_exchange の条件に従う。
- revision は同一会話・同一抽出条件で比較する不透明な値。同じ状態なら再読しても同じ値を返す。発言の内容・順序・時刻や完全性、抽出規則の変更を反映させる。添付の後読みも含め、同じ版で異なる照合材料を返さない。一貫した読み取りができなければ unavailable。
- コピーや成否不明の入力で差分位置は進めない。貼り付け確認で差分位置を進めても、受領は未確定。利用者の投稿が一意に一致し、再読時と DB 確定直前に同じ版を確認できた場合に Baton が受領を確定する。コピー経由でも同じ。基準発言数を取得できなかった既存会話では投稿自身の時刻も要求する。
- 宛先 ID が未確定なら、同じ依頼文を別の会話にも送れるため、依頼文だけでは自動で紐付けない。履歴付きの引用から宛先が一意に決まる必要がある。
- 履歴の取得可否にかかわらず Adapter は first_post_receipts で新規会話の初回受領だけを証明できる。本体は貼り付け済みでランダムな handoff 識別子を含む転送文の全文一致を要求する。text がある場合は投稿のダイジェストと引用全体の一致を確認し、引用の前後の追記を許容する。一致が1件で未連携かつ競合のない場合だけ紐付ける。履歴取得や返送には使わない。
- 履歴から探索する場合、receipt_candidates のない Adapter の宛先未確定の自動探索には、アーカイブを含む完全な一覧と候補すべての完全な発言列が必要。候補競合や読み取り失敗は保留。手動で会話を指定できる。返送時は照合済みの引用だけを除き、依頼と追記、回答を残す。

### エラーと時間制限

Adapter が返せる error は `unsupported`、`not_found`、`permission_denied`、`composer_occupied`、`target_changed`、`paste_unverified`、`harness_mismatch`、`unavailable`、`timeout`。それぞれ未対応、対象なし、権限不足、入力中、対象変更、入力未確認、画面構造不一致、取得不能、時間切れを表す。

`paste` で貼り付け操作を発行した後に入力を検証できなかった場合は、`error: "paste_unverified"` とともに応答直下に `pasteTrace: {"dispatched": true}` を返せる。Baton はこの場合に限り手動復旧の前に今回の受領を照合する。発行しただけでは送信済みと扱わない。

本体は起動・通信失敗を process_error、異常終了を exit、契約違反を invalid_response、各方向の上限（既定 16 MiB）超を too_large として扱う。既定は 1 操作 2 秒、版の再確認は 0.5 秒。受領候補の探索とボードのグループ更新にはそれぞれ外部呼び出しの合計を抑えるため 4 秒の期限を設ける。時間切れは timeout。単発操作の終了時、ワーカーの終了時または通信失敗時に独立プロセスグループを停止し、直接の子を回収する。ホスト強制終了時は専用パイプの切断を監視するプロセスがグループを終了する。Adapter は子を別セッションに切り離さない。

一覧は列ごとに並列取得し、完了した列から配信する。貼り付け失敗時は保存済みの転送文を呼び出し側に返してコピーに退避する。副作用を伴う操作を自動で再発行しない。診断に本文・標準出力・標準エラーを含めない。

## 作成・検証ツール

アプリの設定から「Skill を登録・更新」を押すか、同じ版の `cli.py adapter install-skill` を実行する。Codex・Antigravity は `~/.agents/skills/agent-baton-adapter`、Claude は `~/.claude/skills/agent-baton-adapter` から同じ原本を読む。登録元の移動後は新しい版から登録し直す。状態確認は `--status`、登録解除は `--uninstall`。ユーザーが作成した Adapter は変更しない。

```sh
baton adapter env --json
baton adapter verify ./my-adapter --json
baton adapter verify my-adapter --session chat-1
baton adapter ax-inspect --bundle-id org.example.app --max-depth 8 --redact
```

`verify` は無効なものも含め指定したパッケージのコードを実行する。ID なら同梱、ユーザー領域の順で検索し、開発中のパッケージはパスで指定する。信頼できるコードだけを検証する。Baton 側では一時状態を使用し、会話本文を出力しない。対象アプリのログやネットワークへのアクセスは隔離されない。既定では一覧や履歴などの観測とエラー応答を検査し、一覧の先頭または指定 ID の完全な履歴があればメモリ上で引用を組み立てる。投稿・受領・返送の確認は別途必要。

- `checks` の各項目に `status`、該当時に `detail` と `elapsedMs` を返し、`counts` に集計する。`pass` は確認済み、`fail` は契約違反や実行失敗、`unsupported` は未宣言、`unverified` は未実行または観測不能。失敗があれば終了コード 1。失敗ゼロでも未検証項目を確認する。
- `--open ID` は画面を切り替える。`--paste-probe ID` はテスト本文を入力し、送信せず下書きを残す。併用時は同一 ID に限り、遷移確認後に入力する。テスト専用の会話を使う。新規作成・アーカイブは実行しない。
- CLI で `BATON_STATE_DIR` を設定すると DB、設定、ユーザー Adapter の探索先、診断記録をまとめて切り替える。対象ハーネスのホームは変わらない。隔離先の `adapters/<id>` に検証対象を置き、必要なものだけ隔離先の `adapters.json` で有効化する。

### 共通の画面操作

```sh
"$BATON_BACKEND/desktop" ax-inspect --bundle-id org.example.app --pid 123 --max-depth 8 --redact
"$BATON_BACKEND/desktop" ax-paste --bundle-id org.example.app --pid 123 --window-id 45 --path 0.1.2
```

- `ax-inspect` の PID は任意。結果の `trusted` は AX 権限、`processes[].windows[]` がウィンドウ単位のツリー。各要素に `role`、ウィンドウからの子番号をドットで結んだ `path`、取得できた選択・フォーカス状態と `children` を返す。深さは 0〜32、既定 8、最大 800 要素。打ち切り時は `truncated`。まず `--redact` を使う。識別子は `hasIdentifier` と UTF-8 の `identifierSHA256` で照合できる。伏字指定を外すとタイトル・本文・URL 等を含み得るため、出力を診断に保存しない。
- `ax-paste` には直前の観測で確認した前面ウィンドウの `windowId` と入力欄の `path` を渡す。標準入力は `{"body":"テスト","previous":[],"format":"plain"}`。既知の下書きのみ置換できる。貼り付け中に他者がクリップボードを更新した場合は上書き復元しない。成功は終了コード 0、確認不能 2、入力中 3、対象変更 4、構造不一致 5、権限不足は 1 と標準エラー `permission_denied`。操作中にプロセスを強制終了すると復元できないため `timeoutMs.paste` に余裕を持たせる。対象会話の ID は必ず Adapter が入力前後に再確認する。
- Python では `adapter_sdk.ax_inspect(bundle_id, pid=None, max_depth=8, redact=True)` と `adapter_sdk.ax_paste(bundle_id, pid, window_id, path, body, previous=())` を使える。後者は入力確認時に None、失敗時に v1 エラー名を返す。

### 連携診断

`baton doctor` は有効で `diagnose` を宣言した Adapter にのみ要求を送る。上限は `timeoutMs.diagnose` と 20000 ms の短い方。実行時の表示内容とローカルデータを読み取る。起動、画面操作、クリップボード変更、投稿、アーカイブは禁止。通常の警告を消したり生成したりしない。

```json
{"protocolVersion":1,"result":{"checks":{"list_sessions":{"status":"pass","total":12},"unread":{"status":"warn","reason":"missing","rows":12,"known":0}}}}
```

`checks` に次のキーを 1 つ以上返す。未報告の対応項目は未確認。会話を開く操作や貼り付けなどの実操作は正常と報告できない。

- `list_sessions` 一覧、`live` ライブ接続、`status` 稼働状態、`read_messages` 同じ履歴の依頼と回答、`unread` 未読判定、`window` 背面ウィンドウ、`current` 表示会話と一覧の照合、`composer` 入力欄の識別。
- 各値はオブジェクト。必須の `status` は `pass`、`warn`、`fail`、`unknown`、`unsupported`。未起動など観測できないときは `unknown`。
- 任意の `reason` は `permission`、`inactive`、`conversation`、`sidebar`、`empty`、`sample`、`changed`、`fallback`、`offline`、`mismatch`、`missing`、`timeout`、`invalid`、`unavailable`、`manual`、`skipped`。
- 任意の件数は `total`、`known`、`rows`、`user`、`assistant`、`warnings`、`attempts`。0 以上 2³¹ 未満の整数。自由記述、会話 ID、タイトル、本文、パスを含めない。
