# 記事を作る

slug と題名を入れて、新しい下書きを作る。作成後はその記事の編集画面が開く。

## Sub-features

- `create-save` は下書きを作って開く。
- `create-invalid` は使えない slug を理由付きで断る。
- `create-cancel` は何も作らずに閉じる。

## How to get to it (user POV)

- 記事一覧の「新規作成」を押す。スマホ幅では先に記事一覧を開く。
- 既存の記事の「複製」から、内容を写した下書きを作る。

## Driving it with cms-verify

Preconditions:

- `blog/verify-run.md` がない。

- **開く。** `$V browser find role button click --name 新規作成`。`dialog[open]` に「記事を新規作成」が出る。
- **取り消す。** `$V browser find role button click --name キャンセル --exact`。ダイアログが閉じ、一覧は変わらない。
- **断られる。** 開き直して `$V browser find label slug fill phase0-hello-world`、`$V browser find role button click --name 作成 --exact`。既に使われている旨のエラーがダイアログ内に出る。
- **作る。** `$V browser find label slug fill verify-run`、`$V browser find label タイトル fill "Verify run"`、`$V browser find role button click --name 作成 --exact`、`wait 2000`。`get url` が `id=blog%2Fverify-run.md` を含み、題名の欄が `Verify run` になる。
- **複製。** 記事を開いた状態で `$V browser find role button click --name 複製 --exact`。`dialog[open]` に新しい slug を入れて作る。
- **証明。** `$V api 'articles/item?id=blog/verify-run.md'` が `"hasDraft":true` と `"onMain":false` を返す。

## Gotchas

- 新しいブログ記事はカテゴリーが空なので、そのままでは公開できない。
- ダイアログが閉じた状態では `find label タイトル` が本文上の題名欄に一致する。`dialog[open]` があることを先に確かめる。
