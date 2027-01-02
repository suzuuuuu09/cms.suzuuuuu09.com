# ADR-063: 記事の複製

## Status

Accepted（下書きの保存先は [ADR-124](124-drafts-in-d1.md) でGitHubからD1に変更）

## Date

2026-12-07

## Context

R-01 の記事の複製は、[実装計画](../implementation-plan.md) で「slug は必須で、重複は拒否する」ことだけを決めていた。引き継ぐ項目、複製元の未同期の変更の扱い、API、入口は未決定だった。

`POST /api/articles` はテンプレートから記事を作る API で、Frontmatter の原文を受け取らない（[ADR-052](052-article-template-and-word-count.md)）。そのままでは、未知の項目やコメントを引き継げない。

## Decision

**複製** は、似た記事や続きの記事を既存の記事から書き始めるための操作とする。

### 引き継ぐ内容

- 公開操作で設定する項目だけを、未公開の状態に戻す。`isPublish` は `false`、`publishDate` と `updateDate` は空欄にし、テンプレートにない `publishedOnce` と `modifiedDate` は行ごと消す。`publishedOnce` を残すと、複製先の slug が固定される（[ADR-053](053-frontmatter-raw-and-form.md)）。
- slug は入力した値に置き換える。ほかの Frontmatter は、未知の項目、コメント、`careerDate`・`careerTitle` を含めてそのまま引き継ぐ。
- 本文は書き換えない。自分自身へのリンクは、複製後も複製元を指す。画像・動画は同じファイルを共有する（[ADR-041](041-media-storage-and-conversion.md)）。
- 複製先は、新しい **下書きライフサイクル** で始める。複製元の履歴は引き継がず、複製元の記事IDは最初のコミットの件名にだけ残す。

### API

- `POST /api/articles/duplicate`（ボディ `id`・`revision`・`slug`・任意の `title`）を加える。サーバーが、複製元の現在の内容（**下書き**。なければ main）から複製する。
- `title` を省くと複製元の表記のまま残し、空文字なら空欄にする。
- `revision` が複製元と一致しなければ `409 REVISION_CONFLICT` で拒否する。slug の形式と重複の検査は、新規作成と同じにする（ADR-052）。
- 固定ページは `400 INVALID_ARTICLE_ID`、Frontmatter が下書きの検証（ADR-053）を通らない記事は `422 INVALID_FRONTMATTER` で拒否する。
- Web UI に限り、CLI 用の権限では `403 FORBIDDEN_FOR_CLI` で拒否する。[ADR-047](047-cli-design.md) の CLI の範囲に複製はない。

### 画面

- 編集画面の「下書きを破棄」の隣に「複製」ボタンを置き、slug とタイトルを入力するダイアログを開く。slug は空欄、タイトルは複製元の値から始める。複製先のコレクションは複製元と同じにする。
- **未同期の変更** があれば、先に GitHub へ保存する。保存できなければ複製を中止する。
- 作成後は、複製先の編集画面へ移る。

## Alternatives Considered

- **画面の内容をクライアントから送る**：複製元を保存せずに済む。しかし、作成 API で Frontmatter の原文を受け取ることになり、クライアントが送る項目を絞った ADR-052 の判断を変える必要がある。
- **`careerDate` なども外す**：外す項目が増えるほど、何が消えるのかを予測しにくい。残った項目はフォームで確認して消せる。
- **slug に `<元のslug>-copy` を入れておく**：slug はファイル名になり、作成後は原則変えない。仮の値がそのまま残るおそれがある。
- **自分自身へのリンクを複製先へ書き換える**：続きの記事で「前の記事」を指すリンクまで変わってしまう。
- **記事一覧や過去の版からも複製できるようにする**：入口が増える割に利用場面が少ない。過去の版は、**復元** してから複製できる。

## Consequences

- 公開済みの記事に未同期の変更がある状態で複製すると、複製元は **編集中** になる。
- 消した `publishedOnce`・`modifiedDate` の行に付いた YAML のコメントも消える。
- `careerDate`・`careerTitle` が不要な場合は、利用者が公開前に消す。
- 未公開アセットを複数の下書きが共有し得る。未使用アセットの整理（Phase 4）では、すべての下書きからの参照を確かめる必要がある。
