# ADR-053: Frontmatter の原文正本とフォーム編集

## Status

Accepted（本文にあるGitHubへの下書きの保存・同期は、[ADR-124](124-drafts-in-d1.md) でD1への保存に変更）

## Date

2026-12-06

## Context

R-03（Frontmatter のフォーム編集と YAML 直接編集の切り替え）は [ADR-043](043-editor-and-responsive-ui.md) で提供を決めた。ただし、データの持ち方、フォームで扱う項目、下書きの検証範囲は未決定だった。

実装前の API は Frontmatter を解析済みのオブジェクト（`frontmatter: Record<string, unknown>`）として返していた。この形では YAML のコメントや書き方、空欄の `key:` という表記が残らない。また、更新 API で変更できる Frontmatter 項目は `title`・`slug`・`tags` だけだった。

エディターの保存先は端末（IndexedDB）で、GitHub への同期は Phase 3 で実装する。そのため、画面からの保存に対して API が返す検証結果をフォームに表示する経路は、まだ存在しない。

## Decision

### 正本は YAML の原文

- API の記事文書は `frontmatterRaw`（`---` の区切り線に挟まれた YAML の原文）を返し、`frontmatter` オブジェクトは廃止する。更新 API は `frontmatterRaw` を受け取る。従来の `title`・`slug`・`tags`・`clearTags` による部分更新も残し、サーバーが原文の該当行を書き換える。`frontmatterRaw` と部分更新は同時に送れない（`VALIDATION_ERROR`）。（`frontmatterRaw` は [ADR-064](064-cli-minimum.md) で Web 限定にした）
- 原文の編集には `yaml`（ISC、2.9.1）の Document API を使い、`nullStr: ""`・`lineWidth: 0` で書き出す。この設定では、`portfolio-content` の blog・product 全件と blog・product テンプレートの計31件で、無変更なら原文がバイト単位で一致する。1項目を変えたときの差分も、その1行だけで済むことを確かめた（2026-12-06）。`yaml` は既存の間接依存で、直接依存にしても追加費用はかからない。
- 空にした項目は削除せず、テンプレートと同じ空欄の `key:` で残す。
- 記事一覧の title・slug・tags は原文から求める。そのため、YAML だけを編集しても一覧に反映される。
- 記事テンプレート（[ADR-052](052-article-template-and-word-count.md)）も原文で持ち、`templates/blog.md`・`templates/product.md` とバイト単位で同じにする。
- 端末に保存する **未同期の変更** には本文と原文の両方を入れる。原文を持たない旧形式の記録は Frontmatter を変更していないとみなし、リモートの原文を使う。

### 下書きの検証

- 検証は `packages/api-contract` の `checkDraftFrontmatter` に置き、API（Web UI・CLI 共通）と編集画面の両方から同じ関数を呼ぶ。API は違反を `422 INVALID_FRONTMATTER` で拒否し、`details.issues` に項目名とメッセージを返す。
- 下書きで拒否するのは、入力を進めても解消しない矛盾だけとする。
  - YAML の文法エラー、またはキーと値の組でない YAML
  - blog の `category` が `tech`・`idea`・`private`・`work` 以外
  - product の `thumbnail` と、空でない `carousel` の両方を指定している
  - 変更後の slug が [ADR-052](052-article-template-and-word-count.md) の規則に合わない（既存の slug は変更しない限り検査しない）
  - 公開したことがある記事（`publishedOnce: true`）の slug を変更した（[ADR-065](065-no-file-rename.md) で、main 上で公開済みか非公開の記事にも広げた）
  - 公開したことがある記事の `publishedOnce: true` を削除した、または `true` 以外に変えた。slug の固定は前回保存した原文の `publishedOnce` で判定するため、これを許すと「1回目の保存で `publishedOnce` を消し、2回目で slug を変える」手順で固定を外せてしまう
- `careerDate`・`careerTitle` の組の検証は公開時に行い、下書きでは行わない。フォームで片方を入力した時点で保存が失敗するのを避けるためである（[ADR-049](049-phase1-portfolio-core-design.md) の公開済みスキーマと同じ扱い）。公開時の検証は Phase 5 で実装する予定で、この変更の時点では未実装である。モックの公開処理は組を検証せずに公開する。

### フォーム

- PC は右ペイン、スマートフォンは下部シートに置く（[ADR-043](043-editor-and-responsive-ui.md)）。フォームと YAML 直接編集はボタンで切り替える。
- フォームで編集できる項目は次のとおりとする。
  - blog：title, slug, author, emoji, description, category（選択式）, tags, careerDate, careerTitle
  - product：title, author, slug, tags, thumbnail, carousel, description
  - 固定ページ：title（`profile.md` は [ADR-123](123-career-in-profile.md) で career を追加した）
- `isPublish`・`publishDate`・`updateDate`・`publishedOnce`・`modifiedDate` は公開操作で設定する項目（[ADR-040](040-publication-and-references.md)）のため、フォームでは表示だけにする。未知の項目も表示だけにし、どちらも YAML 直接編集で変更する。YAML 直接編集で変えた管理項目は、公開時の検証（Phase 5）で扱う。
- 公開したことがある記事の slug 欄は読み取り専用にする。
- YAML が文法エラーのあいだはフォームに切り替えず、エラーの行を表示する。原文は自動で直さない。

## Alternatives Considered

- 解析済みオブジェクトのまま更新 API に `frontmatter` を加える案は、変更が小さい。しかし保存のたびにコメントや書き方が失われ、非機能要件「既存記事の Frontmatter を損なわない」を満たせないため不採用。
- 解析済みオブジェクトと原文の両方を返す案は、正本が2つになるため不採用。クライアントは `readFrontmatter` で原文を解析する。
- 下書きでも career の組を検証する案は、入力途中の保存が失敗するため不採用。
- 検証を API の応答でだけ表示する案は、画面からの保存が Phase 3 まで存在しないため、今は表示できない。同じ関数を共有することで、Web UI と CLI の結果を一致させる。
- `@suzuuuuu09/portfolio-core` の `/schema` を使う案は、npm 公開前で CMS から参照できないため見送った。公開後に置き換える。
- 未知の項目をフォームで編集できるようにする案は、型を推測して書き換えると値が変わるおそれがあるため不採用。

## Consequences

- API 契約が変わり、`frontmatter` を読んでいたクライアントは `frontmatterRaw` を解析する必要がある。CLI は未実装のため、現時点で影響を受けるものはない。
- 下書きの検証規則は `@suzuuuuu09/portfolio-core` の下書き・公開済みスキーマと重複する。portfolio-core を CMS に組み込むときに置き換える。
- 1項目の編集で差分が1行に収まることは、`CMS_EDITOR_POC_CONTENT_DIR` を指定したテストで確認する。上記31件の確認はこのテストによる。未知の書き方（アンカー、複数行文字列など）を持つ記事が増えた場合は、このテストで検出する。
- PC の右ペインの折りたたみ（ADR-043）は画面基盤とあわせて実装済み。スマートフォン実機（Android Chrome）でのシートの操作性と日本語入力は未検証。
- 動作はモックストア上のみで、GitHub への保存は Phase 3 で実装する。
