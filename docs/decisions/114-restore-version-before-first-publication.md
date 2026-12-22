# ADR-114: 初回公開前の版は、公開情報と slug を今の値のまま復元する

## Status

Accepted（コードの実装はこれから）

## Date

2026-12-22

## Context

[ADR-061](061-draft-discard-history-and-restore.md) の復元は、選んだ版のファイルをそのまま新しい版として保存する。公開したことがある記事では、初回公開前の版に `publishedOnce` がないため、保存時の検査（[ADR-053](053-frontmatter-raw-and-form.md)）で拒否される。

検査自体は必要である。`publishedOnce` を消せると slug の固定が外れ、公開 URL が変わり得る（[ADR-065](065-no-file-rename.md)）。しかし利用者から見ると、履歴に見えている版を戻せない。本文だけを戻すにも、手で写すしかない。ADR-061 は、公開情報と slug を今の値から引き継ぐかを後で決めるとし、[未決定事項](../open-questions.md) の V-04 に残っている。

## Decision

公開したことがある記事へ `publishedOnce` のない版を復元するとき、公開に関わる項目だけを今の値にして保存する。

- 今の値を使う項目は、`isPublish`・`publishDate`・`updateDate`・`publishedOnce`・`modifiedDate`・`slug` の6つ。今の Frontmatter にない項目は、版からも行ごと除く。
- 「今の値」は、編集画面に出ている内容の値とする。下書きがあれば下書き、なければ main から取る。
- 本文と、ほかの Frontmatter（題名、説明、タグ、未知の項目など）は版の内容に戻す。
- 書き換えは、複製（[ADR-063](063-duplicate-article.md)）と同じ YAML の Document 編集で行い、ほかの行を変えない。項目の削除が要るので、値だけを変える公開処理の関数は使えない。
- 差分の画面には、引き継いだ後の内容を出す。利用者が見る差分と、保存する内容を同じにするためである。引き継ぐ項目があるときは「公開日と slug は今の値のままです」と示す。
- 復元先は今と同じく下書きだけで、公開中の内容は公開し直すまで変わらない。
- `publishedOnce` がある版の復元、main にない記事の復元（ADR-061 の 2026-12-11 の追記）、固定ページの復元は変えない。

ADR-061 の「初回公開前の版を復元できない」をこの ADR で置き換える。

## Alternatives Considered

- **今のまま拒否する**：コードは増えないが、履歴から戻せない版が残り続ける。
- **本文だけを復元する**：規則は簡単になる。ただし、題名や説明は戻らず、版の一覧に見えている内容と結果が食い違う。
- **検査を緩めて、版をそのまま戻す**：slug の固定が外れ、公開 URL が変わり得る。

## Consequences

- 履歴に見えている版は、公開前のものも戻せる。
- 復元した内容は、選んだ版と完全には一致しない。差分の画面で、保存前に分かるようにする。
- 記事ストア（GitHub とモック）と差分の画面の両方を変える。
- 今の「拒否する」を確かめるテスト（`apps/cms/tests/github-article-store.test.ts` の `refuses a version from before the first publication`）は、期待する結果が変わる。
