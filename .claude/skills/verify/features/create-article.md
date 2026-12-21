# 記事を作る

slug と題名を入れて、新しい下書きを作る。作成後はその記事の編集画面が開く。

## Sub-features

- `create-save` は下書きを作って開く。
- `create-invalid` は使えない slug を理由付きで断る。
- `create-cancel` は何も作らずに閉じる。

## How to get to it (user POV)

- 記事一覧の「新規作成」を押す。スマホ幅では先に記事一覧を開く。
- 既存の記事の「その他の操作」にある「複製」から、内容を写した下書きを作る。固定ページにはない。

## Driving it with cms-verify

Preconditions:

- `blog/verify-run.md` がない。

- **開く。** `$V browser find role button click --name 新規作成`。`dialog[open]` に「記事を新規作成」が出る。
- **取り消す。** `$V browser find role button click --name キャンセル --exact`。ダイアログが閉じ、一覧は変わらない。
- **断られる。** 開き直して `$V browser find label slug fill phase0-hello-world`、`$V browser find role button click --name 作成 --exact`。「この slug は blog の別の記事で使われています。」がダイアログ内に出る。
- **作る。** `$V browser find label slug fill verify-run`、`$V browser find label タイトル fill "Verify run"`、`$V browser find role button click --name 作成 --exact`、`wait 2000`。`get url` が `id=blog%2Fverify-run.md` を含み、題名の欄が `Verify run` になる。
- **複製。** 記事を開いた状態で `$V browser click 'summary[aria-label="その他の操作"]'`、`$V browser find role button click --name 複製 --exact`、`$V browser fill 'dialog[open] input[required]' verify-copy`、`$V browser find role button click --name 複製する --exact`、`wait 2000`。`get url` が `id=blog%2Fverify-copy.md` を含む。
- **証明。** `$V api 'articles/item?id=blog/verify-run.md'` が `"hasDraft":true` と `"onMain":false` を返す。

## Gotchas

- タイトルは空でも作れる。新しいブログ記事はカテゴリーも空なので、そのままでは公開できない。
- 複製のダイアログでは `find label slug` を使わない。隠れている新規作成のダイアログの欄に当たって失敗する。
- ダイアログが閉じた状態では `find label タイトル` が本文上の題名欄に一致する。`dialog[open]` があることを先に確かめる。
