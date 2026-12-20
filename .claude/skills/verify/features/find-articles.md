# 記事を探す

記事一覧を種別・語句・公開状態で絞り込み、目的の記事を開く。

## Sub-features

- `find-type` は種別で一覧を切り替える。
- `find-query` は題名や記事IDで絞り込む。
- `find-empty` は一致がないことを示し、解除の手段を出す。
- `find-removed` は破棄・削除した記事を一覧に出す。

## How to get to it (user POV)

- PC 幅では `/edit` の左側に一覧が常に出ている。
- スマホ幅では「記事一覧を開閉」または「記事一覧を開く」を押す。

## Driving it with cms-verify

Preconditions:

- 種データのまま。`$V browser open http://localhost:5199/edit` を開いている。

- **種別。** `$V browser find role button click --name 作品 --exact`。一覧が `Sample Portfolio Product` だけになる。「ブログ」に戻す。
- **検索。** `$V browser fill 'input[aria-label="記事を検索"]' sandbox` のあと `wait 900`。`Phase 0 Sandbox Draft` だけが残る。
- **0件。** 同じ欄に `zzz` を入れる。`$V browser get text 'nav[aria-label="記事一覧"]'` に「条件に合う記事はありません。」と「絞り込みをクリア」が出る。
- **解除。** `$V browser find role button click --name 絞り込みをクリア`。種データの記事が戻る。
- **破棄・削除済み。** `$V browser select 'select[aria-label="公開状態"]' removed`。ブログに `Discarded Idea` が出る。
- **開く。** `$V browser click 'nav[aria-label="記事一覧"] a[href*="phase0-hello-world"]'`。URL に記事IDが入り、本文が出る。
- **スマホ。** `set viewport 390 844` で開き直し、「記事一覧を開く」から同じ検索をする。

## Gotchas

- 一覧は常にどれかの種別で絞られている。作品は「ブログ」の一覧に出ない。
- 「破棄・削除済み」ではタグの絞り込みが無効になる。仕様どおりである。
- 検索は入力の少しあとに反映される。`wait 900` を省くと前の一覧を読む。
