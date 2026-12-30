# ADR-077: CLIの画像アップロードとBunでの変換

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-047](047-cli-design.md)は、CLIの画像を `Bun.Image` で手元で変換・圧縮し、Web UIと変換設定を共有し、操作ごとの冪等キーで非公開R2へアップロードすると決めた。sharpは採用しない。[ADR-064](064-cli-minimum.md)はCLIの最小機能をNode.js 24で作り、Bunを使うかは画像変換を作るときに決めるとした。

アップロードAPI（`POST /api/assets`、[ADR-068](068-r2-image-upload.md)）、Webの変換規則（[ADR-070](070-browser-image-upload-ui.md)）、共有設定（`GET /api/settings`、[ADR-073](073-settings-schema-and-api.md)）は実装済みである。Bun 1.4.4（nixpkgs）で `Bun.Image`（`metadata()`・`resize()`・`webp()`・`bytes()`、JPEGのEXIF向きの既定適用）が使えることを確かめた。

## Decision

### コマンド

- `cms image upload <file> --article <記事ID> [--idempotency-key <キー>]` を追加する。ローカルファイル1件だけを受け付け、URLや標準入力からは読まない（ADR-047）。
- 成功時は、キー（`assets/<slug>-<Unixミリ秒>.webp`）、Markdownの参照（`![[ファイル名]]`。Webの挿入と同じ）、冪等キー、変換したかどうかを出力する。

### 実行環境

- CLIはNode.jsのまま動かし、`image upload` だけをBunで動かす。Nodeで起動されたときは、同じCLIのファイルを `bun` で起動し直し、引数・入出力・終了コードをそのまま引き継ぐ。`bun` が見つからないときは `BUN_REQUIRED` で止まる。
- 追記（[PR #118](https://github.com/suzuuuuu09/cms.suzuuuuu09.com/pull/118) / [issue #111](https://github.com/suzuuuuu09/cms.suzuuuuu09.com/issues/111)）: Nodeで起動された場合は、まずNode側でコマンドを解析して検証し、`--help` と引数エラー（必須引数不足・不正な `--timeout`・不正な `CMS_API_URL`）をBunなしで処理する。Bunへの再起動は、検証を通ったアップロードだけが行い、変換の直前に限る。
- Bunは利用者の端末にNixで入れる。CIでは入れず、変換の部分を差し替えてテストする。

### 変換

- 毎回 `GET /api/settings` の画像設定を使う。応答が共有の設定スキーマに合わないときは、変換せず `SETTINGS_UNSUPPORTED` で止めてCLIの更新を案内する（ADR-047）。初期値で代わりにしない。検証する範囲は[ADR-121](121-cli-tolerant-settings-and-doctor.md)で画像設定だけに狭め、未知の項目は無視するよう置き換えた。
- 規則はWebと同じにする。長辺が上限以下のWebPはそのまま送り、それ以外は長辺を上限まで縮小（拡大しない）してWebPに変換する。`allowLargerOutput` が `false` で、元がWebPで変換後のほうが大きいときは元のファイルを送る。送る大きさが10MBを超えるときは、送らずに止める。
- JPEGのEXIFの向きは `Bun.Image` の既定（`autoOrient: true`）で反映する。

### 冪等キー

- 既定では実行ごとにUUIDを作る。通信の結果が分からないとき（時間切れ・通信失敗・不正な応答）は、同じ `--idempotency-key` を付けて再実行するよう、キーを含めて案内する。CLIは書き込みを自動で再送しない（ADR-064）。

## Alternatives Considered

- **CLI全体をBunで動かす**：画像を使わないコマンドまでBunが必要になり、ADR-064のNode前提のテストと配布が変わる。
- **WebPだけを受け付け、変換しない**：ADR-047の手元での変換を満たさない。
- **WASMの変換ライブラリ（`@jsquash/webp` など）をNodeで使う**：依存が増え、ADR-047のBun.Imageの決定を変える必要がある。

## Consequences

- 変換そのもの（`Bun.Image` の呼び出し）はCIで動かさない。手元のBunで確かめた範囲だけを実装済みとする。
- アニメーションGIF・WebPの扱いは `Bun.Image` の資料に記載がなく、確かめていない。
- `cms image list`（ADR-047）は今回作らない。
