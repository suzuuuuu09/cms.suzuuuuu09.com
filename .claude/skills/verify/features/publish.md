# 公開・非公開化・削除

下書きを検証してから main に反映する。公開した記事は、非公開に戻したり削除したりできる。

## Sub-features

- `publish-blocked` は公開できない理由を並べ、確定ボタンを無効にする。
- `publish-first` は初回の公開日を付けて main に反映する。
- `publish-update` は公開済みの記事を更新する。
- `publish-unpublish` は main の記事を非公開にする。
- `publish-redate` は非公開に戻した記事を、公開日を今日に変えて再公開する。
- `publish-delete` は main から記事を消し、履歴に残す。

## How to get to it (user POV)

- 「公開」「更新を公開」は、PC 幅では上の行、スマホ幅では「その他の操作」の中にある。
- 「非公開にする」「削除」は、どの幅でも「その他の操作」の中にある。

## Driving it with cms-verify

Preconditions:

- [記事を作る](create-article.md) の手順で `blog/verify-run.md` をタイトル付きで作り、開いている。

- **止まる。** `$V browser find role button click --name 公開 --exact`、`wait 2000`。`snapshot -s 'dialog[open]'` に「公開できない理由」と category の指摘が出て、「公開する」が `disabled` になる。
- **直す。** `$V browser find role button click --name '閉じて Frontmatter を直す'`、`$V browser find role button click --name 記事情報 --exact`、`$V browser select 'section[aria-label="Frontmatter"] select' tech`。
- **公開する。** `$V browser find role button click --name 公開 --exact`、`wait 2500`、`$V browser find role button click --name 公開する --exact`、`wait 1500`。「main に反映しました」が出る。
- **main を確かめる。** `$V api 'articles/item?id=blog/verify-run.md&ref=main'` が `isPublish: true`、`publishedOnce: true`、今日の `publishDate`、`"hasDraft":false` を返す。
- **更新する。** `$V browser find role button click --name 閉じる --exact` のあと本文を追記し、`$V browser find role button click --name 更新を公開 --exact`、`wait 2500`、同じ名前の確定ボタンをもう一度押す。`publishDate` は変わらず `updateDate` が付く。
- **非公開にする。** 「閉じる」のあと `$V browser click 'summary[aria-label="その他の操作"]'`、`$V browser find role button click --name 非公開にする --exact`、`wait 1200`、同じ名前の確定ボタンをもう一度押して `wait 1500`。main の版が `isPublish: false` になる。
- **公開日を変えて再公開する。** YAML の `publishDate` を `2026年1月1日` にして「公開」を開く。書き方の例が出て「公開する」が `disabled` になる。`$V browser click 'dialog[open] input[type=checkbox]'` で「公開日を今日にする」を選んで確定すると、main の `publishDate` が今の日時になる。
- **削除する。** `$V browser find role button click --name 削除 --exact`、`wait 1200`、`$V browser find role button click --name 削除する --exact`、`wait 2000`。一覧へ戻り、`$V api 'articles/item?id=blog/verify-run.md'` が `NOT_FOUND` を返す。
- **スマホ。** 公開できる下書き `blog/phase0-hello-world.md` を開き、`set viewport 390 844` で `$V browser click 'summary[aria-label="その他の操作"]'` を開き、「公開」から同じ手順で確定する。

## Gotchas

- 「デプロイの状態は取得できませんでした」はモックでは正常。デプロイ状態の証明には使えない。
- 非公開化に成功すると、成功表示を残さずにダイアログが閉じる。結果は main の版で確かめる。
- 確定ボタンと画面のボタンが同じ名前（「非公開にする」「更新を公開」）になる。ダイアログが開いている間は、名前で選ぶと確定ボタンだけに当たる。
- 非公開化のあとは「その他の操作」が開いたまま残る。もう一度押すと閉じてしまい、次の「削除」が見つからない。
- 種データの `product/sample-project.md` はサムネイルがないので公開できない。公開の確認には使わない。
- 公開済みの画像は、非公開化や削除では消えない。仕様どおりである。
