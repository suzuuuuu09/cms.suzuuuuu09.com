# 破棄と履歴からの復元

下書きを捨てて公開側の内容に戻す。捨てた内容や削除した記事は、履歴の版から戻せる。

## Sub-features

- `discard-published` は公開済みの記事を main の内容に戻す。
- `discard-new` は未公開の下書きを一覧から外す。
- `history-view` は編集期間ごとの版を表示する。
- `history-restore` は選んだ版を新しい下書きとして戻す。

## How to get to it (user POV)

- 破棄は「その他の操作」の中の「下書きを破棄」。
- 履歴は「記事情報」の「変更履歴」タブ。「記事情報」は最初は閉じていて、スマホ幅では「その他の操作」の中にある。
- 一覧から消えた記事は、公開状態の「破棄・削除済み」から開く。

## Driving it with cms-verify

Preconditions:

- `$V browser open 'http://localhost:5199/edit?id=product/sample-project.md'` を開き、本文に ` throwaway` を足して「今すぐ GitHub に保存」を押している。

- **破棄する。** `$V browser click 'summary[aria-label="その他の操作"]'`、`$V browser find role button click --name 下書きを破棄 --exact`、`$V browser dialog accept`、`wait 1500`。本文から ` throwaway` が消える。`$V api 'articles/item?id=product/sample-project.md'` が `"hasDraft":false` を返す。
- **履歴を見る。** `$V browser find role button click --name 記事情報 --exact`、`$V browser find role button click --name 変更履歴 --exact`、`wait 1200`、`$V browser click '[aria-label="変更履歴"] summary'`、`wait 1000`。「破棄済み」の期間の下に版が並ぶ。
- **復元する。** `$V browser click '[aria-label="変更履歴"] li button'`、`wait 1200`、`$V browser find role button click --name この版を復元 --exact`、`wait 1500`。編集画面に戻り、` throwaway` が本文に戻る。
- **証明。** `$V api 'articles/history?id=product/sample-project.md'` に `discarded` の期間が残り、`$V api 'articles/item?id=product/sample-project.md'` の本文に ` throwaway` がある。
- **削除した記事。** [公開・非公開化・削除](publish.md) の手順で削除し、`$V browser select 'select[aria-label="公開状態"]' removed` から開く。編集画面の代わりに変更履歴が直接出るので、`summary` を開くところから同じ手順で復元する。

## Gotchas

- 破棄の確認はブラウザ標準の confirm。`dialog accept` か `dialog dismiss` をするまで、ほかのコマンドはすべて失敗する。
- 版の並びは新しい順で、`li button` は最も新しい版を選ぶ。公開中の記事の編集期間では、最も古い版が main の内容になる。
- 公開でも編集期間は閉じる。履歴では公開した期間も「破棄済み」と表示される。
