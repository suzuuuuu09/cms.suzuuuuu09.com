# ADR-074: エディターへの公開前プレビュー組み込み

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-042](042-shared-package-and-preview.md)と[ADR-049](049-phase1-portfolio-core-design.md)で決めたブラウザ向け公開前プレビュー（要件R-04）を、Phase 4の残件としてCMS編集画面に組み込む。[ADR-042](042-shared-package-and-preview.md)の追記（2026-12-08決定）のとおり、npmへの初回公開は`pnpm pack`の出力を手元で確かめた後、`main`に入れる直前に利用者の承認を得て行う。

前提と制約は次のとおりである。

- エディターはFrontmatterと本文を分離して保持する（[ADR-053](053-frontmatter-raw-and-form.md)）。本文だけを描画すればFrontmatterが混ざることはない。
- 下書き画像は認証付き取得API（[ADR-069](069-r2-asset-download.md)）、公開済み画像は公開URLで読む。読み込み失敗時のフォールバック規則はエディター内画像表示（[ADR-071](071-editor-image-display.md)）で決まっている。
- プレビュー描画は下書きを外部へ送らず、ブラウザ内で完結しなければならない（[ADR-049](049-phase1-portfolio-core-design.md)の`renderPreviewHtml`、外部fetchなし・サニタイズ済みHTML）。
- 新規依存は`@suzuuuuu09/portfolio-core`と、そのCSSを解決するために必要な`katex` 0.18.2だけとする。追加固定費は0円を維持する（[ADR-056](056-zero-cost-configuration.md)）。

## Decision

### 表示と切替

- 編集画面ヘッダー（記事を開いているときだけ）に「プレビュー」と「編集」を切り替えるボタン（`aria-pressed`）を置く。PC・スマホとも同じ操作である。
- プレビュー中はエディター領域をプレビューに置き換える。CodeMirrorはアンマウントせず非表示にし、undo履歴・カーソル・スクロール位置を保つ。記事を切り替えたときはプレビューを閉じる。

### 描画のタイミング

- プレビューに切り替えたときに、その時点のエディター本文（Frontmatterを除く本文。編集中の未同期の入力も含む）で1回だけ描画する。入力ごとの再描画はしない。再度開き直すと、その時点の本文で描画し直す。

### 依存の読み込み

- `@suzuuuuu09/portfolio-core/browser`と`@suzuuuuu09/portfolio-core/styles`は、プレビューを初めて開いたときにdynamic importで読み込む。エディターの初期バンドルには含めない。読み込みに失敗した場合はキャッシュを捨て、次に開いたときに再試行できるようにする。
- KaTeXのCSSは、`renderPreviewHtml`の結果が数式あり（`hasMath`）のときだけ読み込む。数式の描画自体は共通パッケージ内蔵の`katex`が行い、CMS側の`katex`依存はCSSの解決のためだけに使う。

### アセット・リンク・エラー

- アセットURLは`resolveAssetUrl = (key) => "/api/assets?key=" + encodeURIComponent(key)`とし、下書き画像も認証付き取得で読む。
- 描画後、画像・動画の読み込みに失敗したときは1回だけ公開URL（`PUBLIC_ASSET_BASE_URL`＋ファイル名）へ差し替える（[ADR-071](071-editor-image-display.md)と同じ規則。動画で`<source>`から失敗が届く場合も含む）。公開URLを読むときは、差し替え前に`referrerpolicy="no-referrer"`を設定する。
- プレビュー内のリンクはすべて新しいタブで開く（`target="_blank"`、`rel="noopener noreferrer"`）。編集画面からの遷移を防ぐため、ページ内アンカーも対象にする。
- 描画や読み込みに失敗したときは`role="alert"`で理由を表示し、ヘッダーの切替から編集へ戻れるようにする。

### 再現しないもの

- 公開ページのタイトル・日付・タグなどのレイアウト（Astro側の表示）はプレビューに含めない。本文だけを表示する。
- MermaidとExpressive Codeのクライアント描画は行わず、共通パッケージのフォールバック表示のままにする。
- リンクカードのOGP取得はせず、共通パッケージのフォールバックカードのままにする。

### 依存の入手手順

- ローカル検証では、共通パッケージを`pnpm pack`したtarballを`file:`指定で一時的に組み込み、手元のブラウザで表示を確かめた。
- 利用者の承認を得て、そのtarballを`--access public`でnpmへ公開した（2026-12-10、`0.1.0`）。公開版の`dist.integrity`は手元で確かめたtarballのsha512と一致する。`apps/cms`は`"@suzuuuuu09/portfolio-core": "0.1.0"`に固定する。
- 公開直後の版は`minimumReleaseAge`の待機期間に入るため、`pnpm-workspace.yaml`の`minimumReleaseAgeExclude`に`@suzuuuuu09/portfolio-core@0.1.0`を加える。自分で公開した版であり、内容は上記のとおり照合済みである。

## Alternatives Considered

- **右ペインのタブにする**：記事情報ペインはスマホでは下部シートであり、プレビューをそこに入れると本文幅が狭くなり、開閉のたびに本文の見え方が変わる。ヘッダーの切替でエディター領域全体を置き換える。
- **PCで左右分割画面にする**：スマホでは置き場所がなく操作が割れる上、スクロール同期などの追加の複雑さが増える。一度にどちらか一方を表示する。
- **入力ごとに再描画する**：共通パッケージの描画は非同期で重く、日本語IME入力や長文編集への影響が大きい。開いた時点の1回描画に限定する。
- **静的にimportする**：描画器とスタイルがエディターの初期バンドルに乗り、プレビューを使わない編集でも読み込みが重くなる。初回表示時のdynamic importにする。
- **公開URLでアセットを解決する**：未公開の下書き画像は公開URLでは読めない。認証付き取得を先行させ、失敗時だけ公開URLへ1回フォールバックする（[ADR-071](071-editor-image-display.md)と同じ規則）。

## Consequences

- **検証済みの範囲**：DOMテスト（happy-dom）で、実際の共通パッケージを使い、切替での`.markdown-content`への描画、Frontmatterが描画されないこと、`![[a.webp]]`が`/api/assets?key=assets%2Fa.webp`の画像になること、読み込み失敗で1回だけ公開URLに差し替わること、`<script>`が出力されないこと、新しいタブで開くリンクと数式の描画、編集に戻したときにエディターの内容とundo履歴が残ること、描画エラー時の`role="alert"`表示を確認した。
- **バンドルの分離**：2026-12-10のビルドでは、プレビュー描画器（約699kB、gzip約203kB）と共有スタイル（約42kB）、KaTeX CSS（約30kB）はエディターの初期チャンクとは別の非同期チャンクになり、編集画面を開いただけでは読み込まれない。初回のプレビュー表示時だけ追加でダウンロードする。
- **未検証のまま残ること**：実ブラウザでの表示（遅延チャンクの読み込み、非表示から再表示したCodeMirrorの再計測、ダークテーマ、スマホでのスクロール、KaTeXフォントの読み込み）は未検証である。実機確認は後続で行う。
- **表示差が残ること**：MermaidとExpressive Code、リンクカードのOGP、公開ページのレイアウト（タイトル・日付・タグなど）は再現しない。見出しアンカーはプレビューでは新しいタブで開く。
- **依存**：`@suzuuuuu09/portfolio-core` 0.1.0（Apache-2.0）はnpm公開版に固定した。公開した版は取り消しても同じ番号を使えないため、修正は新しい版で出す。`katex` 0.18.2（MIT）は導入時点で供給網ポリシーを通過した。
