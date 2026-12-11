# 既存実装との互換性

2026-11-27にGitHubから既存ソースを参照した結果。実行テスト、R2バケット一覧、Cloudflare管理画面の確認は未実施。参照リンクは既存リポジトリのHEADを指すため将来変化する。

## コンテンツと公開

- `portfolio-content` の `blog/`、`product/` にMarkdownがある。ファイル名は記事タイトル等であり、URLのslugとは独立している。
- [content.config.ts](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/src/content.config.ts) にコレクション別のスキーマがある。ブログの `category` は `tech` / `idea` / `private` / `work`。`careerDate` と `careerTitle` は組で指定する。作品は `thumbnail` と空でない `carousel` の排他的指定が必要。
- [published-content.mjs](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/src/lib/published-content.mjs) は本番で `isPublish === true` の記事のみ取り込む。開発時は下書きも対象。
- [publication-rules.cjs](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/src/lib/publication-rules.cjs) はFrontmatter検査とコレクション内のslug重複検査を提供する。現行スキーマとの差異（例：必須日付）は共通化時に検証する。
- `portfolio-content/scripts/publish-toggle.js` は公開前に記事・アセット参照、slug重複等を確認し、初回公開時に `publishDate` と `publishedOnce` を設定する。非公開化時には日付を保持する。`mark-updated.js` は公開済み記事の `updateDate` を設定する。
- `portfolio-content/.github/workflows/rebuild-portfolio.yml` は `main` へのpushまたは手動実行でWorkers Buildを要求する。 [fetch-private-content.mjs](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/scripts/fetch-private-content.mjs) は既定で `main` のコミットを固定し取得する。

## Markdownとアセット

- [astro.config.mjs](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/astro.config.mjs) は unified と独自処理を使用する。WikiLink、Obsidianハイライト・コメント、コールアウト、KaTeX、Mermaid、Expressive Code、ファイルツリー、リンクカード、キャプション等を保持する。
- [WikiLink変換](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/src/lib/satteri/wiki-links/mdast.ts) と [サムネイルURL変換](https://github.com/suzuuuuu09/suzuuuuu09.com/blob/HEAD/src/lib/thumbnail.ts) は `assets/` から始まるパスをR2のベースURLへ連結し、ファイル名のみなら `/assets/` を補う。
- 既定R2オリジンは `https://content.suzuuuuu09.com`（環境変数で上書き可能）。既存Gitツリーには `assets/` 直下にタイトル＋Unixミリ秒の画像や手動名の動画がある。
- `![[image.webp]]` と `![[assets/image.webp]]` はどちらも `/assets/image.webp` へ解決される。`![[assets/slug/image.webp]]` もコード上は解決できるが、実際のR2配置・運用とは別途照合が必要。
- 既存ファイルの改名・移動は行わない。新規ファイルのキーは空白等を避ける。新規キーはADR-041に従い、形はADR-094（スラッグ＋Unixミリ秒＋8桁16進）とする。既存キーの旧形式もそのまま受け付ける。
- 過去には空白を含むファイル名等で取得に失敗したとの報告がある。原因の再現・切り分けは未実施。

## 既存の編集支援

- [Publish Desk](https://github.com/suzuuuuu09/suzuuuuu09.com/tree/HEAD/tools/publish-desk) はデスクトップ専用のObsidianプラグインで、公開検査のドメイン処理とUIが分離されている。純粋な検査処理の再利用を検討する。
- `portfolio-content/.obsidian/community-plugins.json` に `image-converter`、`ffmpeg-converter`、`textlint` 等がある。その後、利用者提供のZIPで画像・動画・Linter・Auto Link Titleの同梱設定・初期値、およびtextlintの同梱設定を確認した（ADR-041、044）。ZIP自体や秘密情報は保存していない。
- 既存テンプレートは `templates/blog.md` と `templates/product.md`。未知のFrontmatter項目も保持する。

- ZIPではBetter Word Countの単語数・文字数表示、Emoji Shortcodesの補完・即時置換、Templaterのフォルダ別テンプレート（blog/product/award）、QuickAddの公開・更新マクロ、Update Time on Editの`modifiedDate`（日本時間、1分間隔、作成日時は無効）を確認した。awardテンプレートは旧運用の残存物であり現在は未使用と利用者に確認済み。移行対象外とし、その他の機能の移行範囲はADR-043で確定。

- その他の編集支援の移行範囲はADR-043で確定。文字数・単語数表示とblog/productテンプレートを継承する。絵文字補完とmodifiedDate自動更新は不要と利用者が指定した。QuickAddは既存の公開・更新機能で代替する。
