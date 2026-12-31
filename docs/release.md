# macOS 配布物の作成

配布用ビルドは現在の Mac と同じ CPU 向け。開発用の `make install` と同じ Bundle ID と保存先を使うため、別アプリとして並行運用しない。配布物を作成するだけではインストール先を変更しない。

## 準備

README のビルド環境に加え、秘密鍵を含む Developer ID Application 証明書と、同じチームの Apple 公証用 Keychain プロファイルを用意する。初回は `xcrun notarytool store-credentials` の対話案内に従う。プロファイル名と署名者をソースに書き込まない。

```sh
npm --prefix app ci
make check
NOTARY_PROFILE="<Keychain profile>" make release
make publish
```

証明書が複数あれば `SIGNING_IDENTITY` に対象の証明書名または SHA-1 を指定する。任意の `make release-preview` は署名のみで、出力は `.work/unnotarized/`。配布には使わない。

`make release` は同梱内容とビルド環境のパス混入を検査し、ヘルパーとアプリを署名する。署名済みアプリを一時 ZIP で Apple に提出し、公証チケットをアプリ本体に添付する。そのアプリと Applications へのリンクを収めた DMG も署名・公証し、DMG にもチケットを添付する。両方のチケット・署名・Gatekeeper 判定とディスクイメージの整合性を検証後、 `dist/` へ DMG と SHA-256 を出力する。

## GitHub Releases への公開

GitHub Actions や PR は不要。公開するバージョンを `app/src-tauri/tauri.conf.json` で確認してコミットし、kazdock/agent-baton の main に push する。依存更新時は同梱するライセンス表記も確認する。作業ツリーがクリーンな状態で同じコミットを検査・公証し、初回導入の確認後に `make publish` を実行する。

`make publish` は手元と GitHub の main、DMG 作成時のコミット、SHA-256、公証チケットを照合する。`gh` でバージョンから生成したタグ（例 `v0.1.0`）に DMG と SHA-256 を公開する。ビルド記録（.dmg.build）はローカル専用。

## 初回導入の確認

- テスト用の Mac または VM で、ダウンロード属性の付いた DMG から Applications にコピーする。セキュリティ設定を緩めずに起動し、macOS・CPU・各アプリの版を記録する。
- コピー後のアプリ単体で `xcrun stapler validate "/Applications/Agent Baton.app"` を確認する。オフライン初回起動を検証するときは、未起動の検証環境でネットワークを切ってから DMG を開き、コピーと初回起動を行う。
- Command Line Tools がない環境では、Python 起動前にインストール案内が出ることを確認する。別ユーザーでも開発ツールはシステムで共有される。インストール後はアプリを一度終了して再起動する。
- 日本語と英語で設定、権限の案内、診断、未導入アプリがある場合の表示を確認する。モバイル側でも言語を切り替え、再読み込み後の選択を確認する。
- API キーがあっても初回は両方の送信許可がオフ。履歴閲覧だけで AI サービスへのリクエストが発生しないことを確認する。
- 2つの対応アプリで空の検証用会話を使う。A から B に貼り付け、送信前に宛先と内容を確認する。手動で送信し、受領確認後に B から A に戻す。A の引用が重複せず、B の新しい返答が届くことを確認する。
- v7 の履歴と下書きがある検証環境で更新し、設定変更後も履歴、受領位置、下書きが維持されることを確認する。今後のスキーマ変更では v7 以降のデータを引き継ぐ。
