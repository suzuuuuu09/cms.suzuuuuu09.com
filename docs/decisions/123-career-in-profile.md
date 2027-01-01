# ADR-123: 記事にならない経歴を profile.md で管理する

## Status

Accepted

## Date

2027-01-02

## Context

公開サイトのトップページの経歴は、ブログ記事の `careerDate`・`careerTitle` と、サイトのコードに書いた一覧（`src/consts/career.ts`）を合わせて表示していた。入学や入会のように記事にならない経歴は、CMS から編集できなかった。

## Decision

- 記事にならない経歴は、`profile.md` の Frontmatter の `career` に一覧で置く。各項目は `start`（必須）・`end`・`title`（必須）・`description` を持つ。日付は `YYYY-MM-DD` で書く。
- `profile.md` の Frontmatter フォームで、項目の追加・編集・削除をできるようにする。変えた値のほかは、コメントや未知のキーも変えない（[ADR-053](053-frontmatter-raw-and-form.md)）。
- 必須項目、日付、期間の前後は公開時に検証し、下書きでは検証しない。入力途中の保存を止めないためである。`career` がない、または空欄の `profile.md` は公開できない。公開サイトは経歴が欠けたまま公開しないようビルドを止めるので、公開すると、直すまでほかの記事も反映されなくなるためである。経歴をなくすときは空の一覧（`career: []`）にする。
- 記事と結び付く経歴は、これまでどおり記事の `careerDate`・`careerTitle` に書く。

## Alternatives Considered

- 経歴専用のファイルを作る案は、CMS が管理する固定ページと公開 API の対象を増やす必要があるため不採用。
- 経歴をブログ記事として作る案は、本文のない記事が公開されるため不採用。

## Consequences

- 公開サイトは `profile.md` の `career` を読む。サイトの切り替えより先に、`career` を入れた `profile.md` を main に公開する必要がある。
- スキル一覧はサイトのコードに残る。
