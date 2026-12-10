# 画像

## アップロード

```bash
cms image upload photo.png --article blog/example.md
cms image upload photo.png --article blog/example.md --idempotency-key <キー>
```

- `--article` は必須で、保存先の記事IDを指定します。
- 受け付けるのはローカルファイル1件だけです。URL や標準入力からは読みません。
- 画像は非公開のアセットとして保存され、成功すると Markdown の参照（`![[ファイル名]]`）、保存キー、冪等キー、`converted`（変換したかどうか）が出力されます。公開用の URL は発行されません。

## Bun が必要です

CLI のほかのコマンドは Node.js で動きますが、画像の変換には Bun が必要です。Node.js で起動された場合は同じ CLI が `bun` で起動し直されます。`bun` が見つからない場合は `BUN_REQUIRED` で止まります。Bun をインストールするか、`bun` で CLI を実行してください。

## 変換

変換には、毎回取得するサーバーに保存された画像設定を使います。設定の形式に対応していない場合は `SETTINGS_UNSUPPORTED` で止まり、初期値で代わりに変換することはありません。その場合は、ヒントに従って CLI を更新してください。

規則は Web と同じです。

- 長辺が設定の上限以下の WebP は、そのまま送ります。
- それ以外は、長辺を設定の上限まで縮小（拡大はしません）して、設定の画質で WebP に変換します。
- `allowLargerOutput` が `false` で、元の WebP を変換すると大きくなる場合は、元のファイルを送ります。
- JPEG の EXIF の向きは `Bun.Image` の既定で反映されます。
- 変換後の大きさが 10 MB を超える場合は `PAYLOAD_TOO_LARGE` で送りません。

読み込めない画像ファイルは `INPUT_UNREADABLE`、対応していない画像は `IMAGE_UNREADABLE` になります。

## 冪等キーと再実行

冪等キーを省略すると、実行ごとに UUID が作られます。通信の結果が分からないとき（`TIMEOUT`、`NETWORK_ERROR`、`UNEXPECTED_RESPONSE` など）は、エラーに示される同じ `--idempotency-key` を付けて再実行してください。

同じキーで同じ操作を再実行すると、既存の結果が返され、画像が二重に保存されません。同じキーは同じ画像・記事の操作にだけ使ってください。異なる入力に使うと `ASSET_CONFLICT`（409）になります。

CLI は書き込みを自動で再送しません。再実行は、結果が分からないときに利用者が明示的に行います。
