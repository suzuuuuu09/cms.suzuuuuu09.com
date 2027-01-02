# ADR-082: GitHub 記事ストアでの公開・非公開化・削除

## Status

Accepted（公開と削除で `main`・履歴・下書きを1回の `updateRefs` で更新することは [ADR-124](124-drafts-in-d1.md) で置き換えた。2027-01-02 に本番を切り替え済み）

## Date

2026-12-10

## Context

[ADR-040](040-publication-and-references.md) は公開の手順と公開状態の遷移を決めた。一方、GitHub 記事ストア（[ADR-059](059-github-article-store.md)）の公開は `501 NOT_IMPLEMENTED` のままだった。モックストアの公開は、公開時の Frontmatter の検証（[ADR-053](053-frontmatter-raw-and-form.md)）を行わずに公開していた。非公開化と削除の API もなかった。

2026-12-10 の 3 回目の PoC で、次のことを確かめた（[PoC 結果](../research/github-graphql-update-refs.md#poc-結果2026-12-103-回目ルールセットと-actions-の起動)）。

- `updateRefs` による main の fast-forward 更新は、ルールセットのもとでも通る。
- その更新で、push の workflow が起動する。
- ルールセットに違反すると、同じ呼び出しのほかの ref も含めて全体が拒否される。

公開の日付規則と公開済みスキーマは、`@suzuuuuu09/portfolio-core@0.1.0` の `/publication` と `/schema` にある（[ADR-049](049-phase1-portfolio-core-design.md)）。ただし、CMS はまだ使っていなかった。

## Decision

### 公開（`POST /api/articles/publish`、Web 限定）

- 公開の対象は、下書きがあれば下書き、なければ main の版とする。送られたリビジョンがその版と一致しなければ `409 REVISION_CONFLICT` を返す。
- 公開済みかどうかは main の Frontmatter で決める。main で `isPublish: true` の記事には `computePublicationTransition("update")` を使い、それ以外の記事には `"publish"` を使う。`publishDate`、`updateDate`、`publishedOnce`、`isPublish` は、この関数の結果だけで設定する。日付の形式は関数の既定（JST、`YYYY-MM-DDTHH:MM+09:00`）に従う。
- 書き換えは、[ADR-053](053-frontmatter-raw-and-form.md) と同じ YAML の Document 編集で行う。そのため、変更は管理項目の行に限られる。
- 固定ページ（`MANAGED_FIXED_PAGES`）には遷移を使わず、下書きの内容をそのまま main に反映する。記事用のフラグや日付は設定しない（ADR-040）。
- 公開時の検証は、遷移後の Frontmatter に対して行う。違反があれば `422 INVALID_FRONTMATTER` で拒否し、`details.issues` で返す。検証の内容は次のとおり。
  - `checkDraftFrontmatter` の検証
  - portfolio-core の公開済みスキーマ（blog・product）、または固定ページのスキーマ
  - `getCollectionFrontmatterIssues` の検証（`careerDate` と `careerTitle` の組を含む）
  - main 上の他の記事との slug の重複
- main の更新は 1 回の `updateRefs` で行う。送る更新は次の 3 件である。
  - main：`beforeOid` は読み取った main、`afterOid` は公開コミット
  - 履歴 ref の作成：下書きのライフサイクルを閉じる。ADR-055 と同じ名前
  - 下書き ref の削除：`beforeOid` は下書きの先頭
- 公開コミットは、最新の main を単一の親とし、対象の 1 ファイルだけを変える。メッセージは `content(<種別>): publish <slug>` で、`CMS-Actor` と `CMS-Lifecycle` のトレーラーを付ける。
- 下書きの削除は、同じ呼び出しの履歴 ref の作成と組で成立する。そのため、ADR-040 の手順 5（履歴を保持したことを確かめてから、安全な下書きだけを削除する）は、別の手順ではなく原子的な更新で満たす。公開の確定前に下書きか main が進んだ場合は、呼び出し全体が拒否される。そのときは ref を読み直し、`409 REVISION_CONFLICT` を返す（ADR-059 と同じ判定）。
- 下書きのない記事を公開する場合は、main だけを更新する。

### 公開前の確認（`GET /api/articles/publication-check?id=`、Web 限定）

- 公開と同じ遷移と検証を、書き込まずに行う。返すものは次のとおり。
  - 遷移の種類（`publish` または `update`）
  - Frontmatter の違反
  - 参照の問題：portfolio-core の `inspectContentReferences` の結果（`reference.unresolved`、`reference.ambiguous`、`reference.draft`）
- 参照の問題は警告とし、公開を止めない。画面は警告を表示して、利用者の確認を得てから公開する。Frontmatter の違反だけが公開を止める。

### 非公開化（`POST /api/articles/unpublish`、Web 限定）

- main の版に `computePublicationTransition("unpublish")` を適用し、main だけを 1 ファイル変えるコミットで更新する。下書きは変更しない。リビジョンは公開と同じく、今の版（下書きがあれば下書き）と照合する。
- 対象は、main で `isPublish: true` の記事だけとする。それ以外の記事は `409 NOT_PUBLISHED` で拒否する。公開済みの R2 アセットは削除しない（ADR-040）。

### 削除（`POST /api/articles/delete`、Web 限定）

- main からファイルを削除するコミットで main を更新する。同じ `updateRefs` で、削除前の内容を履歴 ref に残す。
  - 下書きがある場合は、その下書きのライフサイクルを閉じる（下書きの削除と履歴 ref の作成）。
  - 下書きがない場合は、main の版の上にライフサイクルを開く空のコミットを作り、それを履歴 ref にする（ADR-061 の `ensureLifecycle` と同じ扱い）。
- こうすると、削除した記事は「破棄・削除済み」の一覧に載り、既存の復元（ADR-061）で戻せる。
- main にない記事（下書きだけの記事）は削除の対象外とし、`409 NOT_ON_MAIN` を返す。下書きだけの記事は「下書きの破棄」で扱う。
- 影響の提示には、既存のバックリンク（`GET /api/articles/backlinks`、[ADR-054](054-article-references.md)）を使う。明示的な確認は画面で得る。公開済みの R2 アセットは削除しない。

### モックストア

モックストアも、公開・非公開化・削除で GitHub 記事ストアと同じ遷移と検証の関数を使う。モックだけで公開できる記事をなくすためである。

### 対象外（後続の PR で決める）

- 公開時のアセットのコピー：公開する記事が非公開バケットにしかないアセットを参照する場合の扱い。公開用 R2 への接続は、利用者の承認が要る。
- デプロイ状態の表示と再試行：GitHub App に Actions の権限を足すかどうかは、利用者の承認が要る。

## Alternatives Considered

- **公開後に、別の手順で下書きを削除する（ADR-040 の手順どおりに 2 段階で行う）**：公開と削除のあいだの保存や失敗を、別に扱う必要がある。`updateRefs` は複数の ref を原子的に更新でき、PoC でも確かめたので不採用とした。
- **下書きのコミットを、そのまま main にする（fast-forward）**：ライフサイクルの空コミットと自動保存のコミットが main に入る。ADR-040 は main に自動保存の履歴を入れないとしているので、不採用とした。
- **参照の問題で公開を止める**：既存の記事には、`reference.draft`（未公開記事への参照）が含まれうる。止めると公開できなくなるため、警告にとどめた。
- **CMS 独自の日付規則を実装する**：既存サイトの規則と食い違うおそれがあるため、不採用とした。portfolio-core の関数を使う。

## Consequences

- 下書きを作った後に、同じファイルが main で変わった場合（例：下書きの作成後に非公開化した）、公開は下書きの内容で main を上書きする。ただし、管理項目は遷移で設定し直す。
- 公開済みスキーマと `checkDraftFrontmatter` は、一部の検証が重複する。どちらの結果も `details.issues` に入れる。
- App のトークンで main を更新したときに Actions が起動するかは、公開の結合テストで確かめる（2026-12-11 に確認済み。公開・非公開化・削除の 3 回とも起動した）。
- 公開による Actions の実行は、`portfolio-content` では Workers Builds のデプロイを伴う。本番の `portfolio-content` への接続は Phase 6 で行い、この ADR はテスト用リポジトリとモックでの実装の範囲とする。

## 実装時の追記（2026-12-10）

Decision の範囲内で、次の実装上の判断を加えた。

- 遷移結果の書き戻しは、管理項目のうち値が実際に変わったものだけを行う。公開済みの更新では `updateDate` の行だけが増え、`publishDate` の行は書き換えないため、日付の表記が変わらない。
- `update` の判定は main の Frontmatter で行うが、遷移関数の前提（入力が公開済みであること）は対象の版で満たす。対象の下書きで `isPublish` が `true` でない場合（下書きの作成後に main が公開された場合など）は、判定どおりに計算し直し、`isPublish: true` の差分を書き戻す。
- 公開コミットの `CMS-Lifecycle` トレーラーは、閉じる下書きのライフサイクルIDを付ける。[ADR-061](061-draft-discard-history-and-restore.md) の Consequences には付けないとあるが、本 ADR の Decision を優先した。履歴の版は下書きの先頭から親をたどるため、main 上の公開コミットは履歴の連鎖に入らず、その後の新しい下書きも空のコミットで連鎖が止まる。下書きがない場合はライフサイクルがないため、`CMS-Actor` だけを付ける。
- 非公開化と削除のコミットメッセージは `content(<種別>): unpublish <slug>` と `content(<種別>): delete <slug>` とし、`CMS-Actor` だけを付ける。ライフサイクルは閉じない非公開化に付けると誤解を招くためである。
- 非公開化の `409 NOT_PUBLISHED` と削除の `409 NOT_ON_MAIN` は、記事が存在することを確認したうえで、リビジョン検証より先に判定する。破棄の `409 NO_DRAFT` と同じ順序である。どちらも存在しない記事は `404 NOT_FOUND` とする。
- 公開時検証の入力は、遷移後の Frontmatter を解析したそのままのオブジェクトとする。空欄の `category:` は `null` として公開済みスキーマとコレクション検証の両方で不正になるため、テンプレートから作った記事は公開前に `category` の指定が要る。
- 参照問題の解決に使う main 上の固定ページは、公開済みとして扱う。固定ページには `isPublish` がないため、そのままでは未公開記事への参照として誤って警告される。
- モックストアでも、公開したライフサイクルを履歴に残す。GitHub ストアの履歴 ref と同じく、履歴一覧では「破棄済み」として並ぶ。
