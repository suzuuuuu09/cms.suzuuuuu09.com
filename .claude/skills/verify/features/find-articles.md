# 記事を探す

記事一覧を種別・語句・公開状態・タグで絞り込み、目的の記事を開く。

## Sub-features

- `find-type` は種別で一覧を切り替える。
- `find-query` は題名・スラッグ・記事ID・本文で絞り込む。
- `find-empty` は一致がないことを示し、解除の手段を出す。
- `find-sort` は一覧の並び順を変える。
- `find-theme` は明暗の表示を切り替える。
- `find-removed` は破棄・削除した記事を一覧に出す。

## How to get to it (user POV)

- PC 幅では `/edit` の左側に出る。左上の「記事一覧を開閉」で閉じられ、その状態は次に開いたときも残る。
- スマホ幅では「記事一覧を開閉」を押す。記事を開いていないときは「記事一覧を開く」も出る。

## Driving it with cms-verify

Preconditions:

- 種データのまま。`$V browser open http://localhost:5199/edit` を開いている。

- **種別。** `$V browser find role button click --name 作品 --exact`。一覧が `Sample Portfolio Product` だけになる。「ブログ」に戻す。
- **検索。** `$V browser fill 'input[aria-label="記事を検索"]' sandbox`。`Phase 0 Sandbox Draft` だけが残る。本文にしかない `optimistic` でも同じ記事が残る。
- **0件。** 同じ欄に `zzz` を入れる。`$V browser get text 'nav[aria-label="記事一覧"]'` に「条件に合う記事はありません。」と「絞り込みをクリア」が出る。
- **解除。** `$V browser find role button click --name 絞り込みをクリア`。種データの記事が戻る。
- **破棄・削除済み。** `$V browser select 'select[aria-label="公開状態"]' removed`。ブログに `Discarded Idea` が出る。`$V browser select 'select[aria-label="公開状態"]' ''` で「すべての状態」に戻す。
- **タグと並び替え。** `$V browser select 'select[aria-label="タグ"]' cms` で `cms` の付いた記事だけが残る。空の値に戻し、`$V browser select 'select[aria-label="並び替え"]' title`。URL に `sort=title` が入る。
- **テーマ。** `$V browser find role button click --name ダークモードにする --exact`。`$V browser eval 'document.documentElement.className'` に `dark` が入り、再読み込みでも残る。「ライトモードにする」で戻す。
- **開く。** `$V browser click 'nav[aria-label="記事一覧"] a[href*="phase0-hello-world"]'`。URL に記事IDが入り、本文が出る。
- **スマホ。** `set viewport 390 844` のあと `$V browser open http://localhost:5199/edit` で記事を選んでいない画面に戻り、「記事一覧を開く」から同じ検索をする。

## Gotchas

- 一覧は常にどれかの種別で絞られている。作品は「ブログ」の一覧に出ない。
- 「破棄・削除済み」ではタグの絞り込みが無効になる。仕様どおりである。
- 記事を開いていると「記事一覧を開く」はない。「記事一覧を開閉」を使う。
