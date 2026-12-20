# 公開・非公開化・削除

下書きを検証してから main に反映する。公開した記事は、非公開に戻したり削除したりできる。

## Sub-features

- `publish-blocked` は公開できない理由を並べ、確定ボタンを無効にする。
- `publish-first` は初回の公開日を付けて main に反映する。
- `publish-update` は公開済みの記事を更新する。
- `publish-unpublish` は main の記事を非公開にする。
- `publish-delete` は main から記事を消し、履歴に残す。

## How to get to it (user POV)

- PC 幅では編集画面の上の行にある「公開」「更新を公開」「非公開にする」「削除」。
- スマホ幅では「その他の操作」の中の同じ名前のボタン。

## Driving it with cms-verify

Preconditions:

- [記事を作る](create-article.md) の手順で `blog/verify-run.md` を作り、開いている。

- **止まる。** `$V browser find role button click --name 公開 --exact`、`wait 2000`。`snapshot -s 'dialog[open]'` に「公開できない理由」と category の指摘が出て、「公開する」が `disabled` になる。
- **直す。** `$V browser find role button click --name '閉じて Frontmatter を直す'`、`$V browser select 'section[aria-label="Frontmatter"] select' tech`。
- **公開する。** `$V browser find role button click --name 公開 --exact`、`wait 2500`、`$V browser find role button click --name 公開する --exact`、`wait 1500`。「main に反映しました」が出る。
- **main を確かめる。** `$V api 'articles/item?id=blog/verify-run.md&ref=main'` が `isPublish: true`、`publishedOnce: true`、今日の `publishDate`、`"hasDraft":false` を返す。
- **更新する。** 「閉じる」のあと本文を追記し、「更新を公開」から同じ手順で確定する。`publishDate` は変わらず `updateDate` が付く。
- **非公開にする。** `$V browser find role button click --name 非公開にする --exact`、`wait 1200`、`$V browser click 'dialog[open] button:last-child'`、`wait 1200`。main の版が `isPublish: false` になる。
- **削除する。** `$V browser find role button click --name 削除 --exact`、`wait 1200`、`$V browser click 'dialog[open] button:last-child'`、`wait 2000`。一覧へ戻り、`$V api 'articles/item?id=blog/verify-run.md'` が `NOT_FOUND` を返す。
- **スマホ。** `set viewport 390 844` で `$V browser click 'summary[aria-label="その他の操作"]'` を開き、公開のダイアログまで進む。

## Gotchas

- 「デプロイの状態は取得できませんでした」はモックでは正常。デプロイ状態の証明には使えない。
- 非公開化に成功すると、成功表示を残さずにダイアログが閉じる。結果は main の版で確かめる。
- 確定ボタンと画面のボタンが同じ名前（「非公開にする」「更新を公開」）になる。ダイアログ内は `dialog[open] button:last-child` で押す。
- 公開済みの画像は、非公開化や削除では消えない。仕様どおりである。
