# 調査：新規作成テンプレートと文字数・単語数の既存運用

調査日：2026-12-06。Phase 2 の後続スライス（R-17、R-18）の仕様を決めるための事実整理であり、決定事項ではない。決定は [ADR-052](../decisions/052-article-template-and-word-count.md) に記録した（質問はすべて推奨案を採用）。

## 調査対象と版

| 対象 | 版・状態 |
| --- | --- |
| `portfolio-content` | `HEAD` = `3665bb6`。`templates/`・`scripts/`・`.obsidian/hotkeys.json`・`.obsidian/templates.json` は未コミット変更なし。`.obsidian/community-plugins.json` は並び順のみの未コミット変更あり |
| `portfolio-content/.obsidian/plugins/*` | `.gitignore` で追跡対象外。この端末にインストール済みのローカル状態を読んだ（Git履歴では裏付けできない） |
| `suzuuuuu09.com` | `origin/master` = `1e4b96b`。参照したファイルは作業ツリーと差分なし |

非公開記事の本文は転記していない。既存記事は Frontmatter のキー名・件数と、ファイル名・slug の形式だけを集計した。

## 確認した事実

### テンプレートの適用方法

- Templater 2.26.0 が `trigger_on_file_creation_mode: "folder"` で、フォルダ別にテンプレートを自動適用する。対応は `award` → `templates/award.md`、`product` → `templates/product.md`、`blog` → `templates/blog.md`（`portfolio-content/.obsidian/plugins/templater-obsidian/data.json`）。
- コアの Templates プラグインも有効で、フォルダは `templates`（`.obsidian/core-plugins.json`、`.obsidian/templates.json`）。
- 新規ファイル名は Templater 側では決めていない。Obsidian の新規ファイル作成後に利用者が付けた名前がそのまま記事IDになっていた（ファイル名と slug の集計は後述）。

### 各テンプレートの内容

`blog.md`・`product.md` には `<% %>` などの Templater 記法がなく、静的なテキストだけを持つ。日付などの動的な値はテンプレートでは入らず、公開操作（`scripts/publish-toggle.js`、`scripts/mark-updated.js`）で書き込まれる。

| 項目（記載順） | `templates/blog.md` | `templates/product.md` |
| --- | --- | --- |
| `title` | 空（YAML上は `null`） | 空 |
| `slug` | 空 | 空（`author` の後） |
| `author` | `suzu` | `suzu` |
| `emoji` | `🗒️` | なし |
| `description` | 空 | 空 |
| `category` | 空 | なし |
| `tags` | 空 | 空 |
| `thumbnail` | なし | 空 |
| `carousel` | なし | 空 |
| `isPublish` | `false` | `false` |
| `publishDate` | 空 | 空 |
| `updateDate` | 空 | 空 |
| 本文 | `## 概要` の見出し1行 | なし |

- blog の記載順：`title, slug, author, emoji, description, category, tags, isPublish, publishDate, updateDate`。
- product の記載順：`title, author, slug, tags, thumbnail, carousel, description, isPublish, publishDate, updateDate`。
- `award.md` は要件上移行の対象外（`docs/requirements.md`）。内容の確認のみ行い、本調査の対象から外す。

### テンプレートの値と既存の検証規則の関係

- テンプレートの空欄は YAML で `null` になる。`suzuuuuu09.com/src/lib/publication-rules.cjs` は `category` が `undefined` 以外で文字列でないと不正とするため、blog テンプレートの `category:`（`null`）は値を入れるまで公開検査に通らない。`src/content.config.ts` の `z.enum([...]).optional()` も `null` を受け付けない。スキーマ上は任意項目だが、テンプレート経由の記事では実質的に公開時必須になっている。
- product テンプレートは `thumbnail`・`carousel` とも `null` のため、`hasProductMediaConflict` が真になり、どちらか一方を入れるまで公開できない。R-18 の「下書きでは未完成項目を許容し、公開時に厳密に検証する」と矛盾しない。
- `publishDate` は `content.config.ts` では必須、`publication-rules.cjs` では任意。初回公開時に `publish-toggle.js` が書き込む（ADR-049 に記録済み）。
- 既存記事の全件（blog 20、product 9）に `modifiedDate` がある（Update Time on Edit が付与。`templates` フォルダは対象外設定）。テンプレートには含まれず、公開サイトのコード（`src/`）は `modifiedDate` も `publishedOnce` も参照しない。CMS では `modifiedDate` の自動更新を行わない（`docs/requirements.md` 対象外）。

### `enter2.md` の用途と現状

- 中身は Templater のスクリプト `<%* return "  \n"; %>` のみで、半角スペース2つと改行を挿入する。
- `.obsidian/plugins/templater-obsidian/data.json` の `enabled_templates_hotkeys` に登録され、`.obsidian/hotkeys.json` で `Shift+Enter` に割り当てられている。新規作成用のテンプレートではなく、強制改行の入力手段である。
- `.obsidian/snippets/enter2.css` が行末スペースを `↵` で表示する。
- 既存記事で行末に半角スペース2つの強制改行を含むのは blog 20件中11件、product 9件中7件。継続して使われていたと判断できる。最後に使った日時は、`portfolio-content` の Git 履歴が 2026-11-11 の初期投入（`f790cde`）からしかないため特定できない。
- この機能は R-19（Shift+Enter で半角スペース2つと改行）として要件化済み。

### 既存記事のファイル名と slug（R-18 との整合）

| 集計 | blog（20件） | product（9件） |
| --- | --- | --- |
| slug が空 | 0 | 0 |
| ファイル名（拡張子なし）= slug | 0 | 3 |
| ファイル名 ≠ slug | 20 | 6 |
| ファイル名に非ASCII文字 | 20 | 2 |
| ファイル名に空白 | 6 | 2 |
| slug が `[a-z0-9-]` 以外を含む | 0 | 0 |

- 公開URLは `entry.data.slug` から作られる（`suzuuuuu09.com/src/pages/blog/[...slug].astro`、`src/pages/product/[...slug].astro`、`src/pages/[collection]/[...slug].md.ts`）。ファイル名は公開URLに影響しない。
- slug 重複検査（`hasDuplicateSlug`）は同一コレクション内で、`trim`・先頭 `/` 除去・`decodeURIComponent`・小文字化してから比較する。
- R-18 と ADR-047 は新規記事のファイル名を `<slug>.md` とし、以後は原則固定とする。既存記事はファイル名が slug と一致しないものが大半だが、既存ファイルは移行しないため、新規作成の規則と衝突はしない。ただし新旧の命名規則がコレクション内に混在する。
- slug の許容文字は未決定（`docs/open-questions.md` の V-04）。既存の slug はすべて `[a-z0-9-]` の範囲に収まっている。過去に空白を含むファイル名で取得に失敗した報告がある（`docs/compatibility.md`、原因は未切り分け）。

### 文字数・単語数の既存の数え方

使われていたのはコミュニティプラグイン Better Word Count 0.10.1（`.obsidian/plugins/better-word-count/`）。コアの `word-count` も有効（`.obsidian/core-plugins.json`）だが、コアプラグインの計数規則はソースがなく確認していない。

設定（`.obsidian/plugins/better-word-count/data.json`）：

- ステータスバーに「現在のノートの単語数」「現在のノートの文字数」を ` words` / ` characters` の接尾辞で表示する。
- `countComments: true`。設定画面の表示名は「Don't Count Comments」であり、`true` のときは `%%…%%` と HTML コメントを除いて数える。
- `displaySectionCounts: true`。見出しの横に節ごとの単語数を表示する。
- `collectStats: true`（日別・Vault全体の統計を `.obsidian/vault-stats.json` に保存）。`altBar` は Vault 全体のファイル数。

計数処理（同 `main.js` の `getWordCount`・`getCharacterCount`・`StatusBarEditorPlugin`）：

- 対象は CodeMirror のドキュメント全体。Frontmatter、コードブロック、リンクの URL も数える。範囲を選択している間は選択範囲だけを数える。
- 文字数は `text.length`（UTF-16 コード単位）。空白・改行・記号も数え、サロゲートペアや異体字セレクタを含む絵文字は2以上になる。
- 単語数は正規表現で数える。英数字の連続（`1,000.5` のような数値を含む）を1語、ひらがな・カタカナ・CJK統合漢字（`U+4E00`〜`U+9FD5`）は1文字を1語とする。英数字と同じ文字クラスにハイフン `-` が含まれるため、`---` や `--` のようにハイフンだけが並んだ部分も1語になる（`a-b` も1語）。ハイフン以外の句読点や記号（`、`・`。`・`！` など）は数えない。

抽出した関数をローカルで実行した結果：

| 入力 | 単語数 | 文字数 |
| --- | --- | --- |
| `日本語の文章です。` | 8 | 9 |
| `CMS を Cloudflare Workers で動かす` | 8 | 29 |
| `1,000.5 と 2026 年` | 4 | 16 |
| `ＡＢＣ　１２３`（全角英数字） | 1 | 7 |
| `🗒️絵文字` | 3 | 6 |
| `---\ntitle: テスト\nslug: test\n---\n本文` | 10 | 32 |
| `[リンク](https://example.com/a-b)` | 7 | 30 |
| `本文%%コメント%%<!-- html -->` | 2 | 2 |

Frontmatter の行の単語数10には、区切り線 `---` の2語が含まれる。最後の行は `countComments: true` でコメントを除いた後の値で、除く前は単語数9（HTML コメントの `<!--`・`-->` のハイフン部分で2語）、文字数23になる。全角数字 `１２３` は単語として数えられない。

### Obsidian のその他の新規作成時の挙動

- Obsidian Linter は `lintOnSave: true` で、有効なルールは CJK と英数字の間へのスペース挿入だけ（`.obsidian/plugins/obsidian-linter/data.json`）。テンプレートの Frontmatter を書き換えるルールはない。保存時整形は R-15 で扱う。
- QuickAdd のマクロは「記事を公開」（`scripts/publish-toggle.js`）と「記事を更新」（`scripts/mark-updated.js`）の2つで、新規作成のマクロはない（`.obsidian/plugins/quickadd/data.json`）。

### 未確認事項

- Better Word Count のライセンス。プラグインフォルダに LICENSE がなく、配布元は確認していない。コードを流用する場合は事前に確認する。同等の規則を自作するだけなら不要。
- コア `word-count` プラグインの計数規則と、Better Word Count と同時に表示されていたかどうか。
- 既存のポートフォリオ共有パッケージ（ADR-049 の `/schema`）が、テンプレート由来の `null` 値（`category: null` など）を下書きスキーマでどう扱うか。

## 利用者が決める必要のある質問

### Q1/8 `enter2.md` の扱い

`enter2.md` は新規作成用ではなく、Shift+Enter の強制改行スクリプトだった。

- A（推奨）：R-19 で置き換え済みとし、テンプレートとしては移行しない。行末スペースの `↵` 表示（`enter2.css`）を CMS で再現するかは R-19 の実装で別に決める。
- B：テンプレート機能の一部として汎用の挿入テンプレートを用意する。

推奨理由：中身は R-19 と同一で、挿入テンプレートの仕組みを作る必要がない。

### Q2/8 テンプレートの持ち方

- A（推奨）：`blog.md`・`product.md` の内容（項目、記載順、初期値、本文の `## 概要`）を CMS のコードに固定値として持つ。CMS 上でのテンプレート編集は提供しない。
- B：作成時に GitHub から `portfolio-content/templates/*.md` を読む。
- C：CMS の設定画面でテンプレートを編集できるようにする。

推奨理由：テンプレートは静的で、2026-11-11 の投入以降変更されていない。`templates/` は CMS の管理対象外（`docs/requirements.md`）のため、B は管理対象の範囲を広げる。将来テンプレートを変えたくなったら CMS のコードを変更する。

### Q3/8 初期値をそのまま使うか

- A（推奨）：テンプレートと同じく空欄は `null`（`key:` の空値）として書き出し、`author: suzu`・`emoji: 🗒️`・`isPublish: false` も同じ値にする。記載順も合わせる。
- B：空欄の項目は出力せず、入力された項目だけを書き出す。

推奨理由：既存記事と差分の形がそろい、Obsidian で作った記事と見分けがつかない。B だと `category` を省略すれば公開検査を通る（`undefined` は許可）という挙動の違いが生まれる。

### Q4/8 作成時に必須とする項目

R-18 と ADR-047 は slug を必須とする。

- A（推奨）：slug のみ必須。title など他の項目は空でも作成できる。
- B：slug と title を必須にする。

推奨理由：R-18 は「下書きでは未完成項目を許容する」としており、title は公開検査で必須化されている。

### Q5/8 新規 slug の許容文字

V-04 で未決定。新規作成時のファイル名 `<slug>.md` にも使われる。

- A（推奨）：新規作成時は `^[a-z0-9]+(?:-[a-z0-9]+)*$` に限る。既存記事の slug は検査しない。
- B：既存の公開規則（空でないこと）だけを検査する。
- C：日本語など URL エンコードが必要な文字も許す。

推奨理由：既存の slug はすべて `[a-z0-9-]` に収まっていて現行運用を狭めない。空白を含むファイル名で取得に失敗した報告もあり、ファイル名として安全な形に限るのがよい。A を採る場合は V-04 を解消する ADR に記録する。

### Q6/8 作成時の衝突検査

- A（推奨）：同一コレクション内で、slug の重複（`hasDuplicateSlug` と同じ正規化。公開済み・下書きの両方）と、`<slug>.md` のファイルの存在（大文字・小文字を区別しない）の両方を検査し、どちらかに当たれば作成を拒否する。
- B：slug の重複だけを検査する。

推奨理由：既存ファイル名は slug と独立しており、slug が空いていても同名ファイルが既にある場合がある。大文字・小文字を区別しないのは、macOS のファイルシステムでの衝突を避けるため。

### Q7/8 文字数・単語数の数え方

- A（推奨）：単語数・文字数とも Better Word Count と同じ規則（コメント除外、CJK は1文字1語、文字数は UTF-16 長）で、本文だけを数える。Frontmatter は数えない。
- B：Better Word Count と完全に同じく、Frontmatter を含むドキュメント全体を数える。
- C：独自の規則にする（例：文字数を書記素単位にする、空白を数えない、コードブロックを除く）。

推奨理由：CMS では Frontmatter をフォームで編集し、本文エディターとは分かれる（ADR-043）。本文以外を数えると表示と画面の内容が対応しない。規則自体は従来どおりなので、Obsidian での数値とは Frontmatter の分（区切り線 `---` の2語を含む）だけずれる。本文中の水平線 `---` やハイフンだけの並びは、従来どおり1語として数える。

### Q8/8 表示する範囲

既存設定では、選択範囲の計数・見出しごとの節単語数・日別統計が有効だった。

- A（推奨）：今回のスライスはドキュメント全体と選択範囲の単語数・文字数だけを表示する。節単語数と日別・全体統計は扱わない。
- B：節単語数も表示する。
- C：日別統計も含めて再現する。

推奨理由：R-17 は「文字数・単語数を表示する」までで、節単語数や統計は要件にない。選択範囲の計数はエディターの選択状態から求められ、追加の保存先が要らない。日別統計は CMS 設定の同期（R-24）など保存先の設計が必要になる。
