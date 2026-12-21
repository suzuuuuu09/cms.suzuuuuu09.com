# 画像のアップロード

選んだ画像を変換して非公開バケットに置き、本文に参照を入れる。ローカルでは、保存を断られたときの表示までを確かめられる。

## Sub-features

- `image-refused` は保存できない理由と、再試行・閉じるの操作を出す。本文は変えない。
- `image-saved` は本文に参照を入れる。**ローカルでは確かめられない。**

## How to get to it (user POV)

- PC 幅では「その他の操作」の中の「画像をアップロード」。
- スマホ幅では、本文にカーソルがあるときに出る Markdown ツールバーの「画像を挿入」。
- 本文への貼り付けとドラッグ＆ドロップ。

## Driving it with cms-verify

Preconditions:

- `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` を開いている。
- 手元に小さな PNG がある（以下 `/tmp/pic.png`）。

- **選ぶ。** `$V browser upload 'input[type=file][aria-label="画像をアップロード"]' /tmp/pic.png`、`wait 4000`。スマホ幅では `aria-label` を `画像を挿入` にする。
- **断られる。** `$V browser get text main` に「R2 の使用量を確認できないため、画像を保存できませんでした。」と「再試行」「閉じる」が出る。
- **本文は変わらない。** `$V api 'articles/item?id=blog/phase0-hello-world.md'` の本文に画像の参照がない。

## Gotchas

- 503 は不具合ではない。`R2_USAGE_ACCOUNT_ID` と `R2_USAGE_API_TOKEN` がないと、費用を守るために書き込みを断る。検証のために資格情報を入れない。
- 成功の経路は `pnpm test asset-upload image-upload-editor` で確かめ、画面では未確認と報告する。
- PC 幅では「画像を挿入」の入力欄も隠れて DOM にある。`accept` だけで選ぶと2つに一致する。
