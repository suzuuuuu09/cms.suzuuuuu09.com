# ADR-064: CLI の最小機能

## Status

Accepted（Consequencesの作成時間はGitHubに保存していたときの値。下書きの保存先は [ADR-124](124-drafts-in-d1.md) でD1に変更）

## Date

2026-12-08

## Context

[ADR-047](047-cli-design.md) の CLI のうち、記事の検索・取得、下書きの作成・更新と、認証のコマンドを作る。着手時に、ADR-047 の決定と合わない点が見つかった。

- Bun は利用者の端末に入っておらず、今回の範囲に Bun 専用の機能は要らない。必要になるのは Phase 4 の `Bun.Image` だけである。
- Citty 0.2.2 は、同じオプションを繰り返すと最後の値だけを残し、未知のオプションを無視する。`--tag a --tag b` や `--titel` が、エラーなしで意図と違う保存になる。
- 更新 API は CLI からも `frontmatterRaw` を受け付けるため、`isPublish`・`publishedOnce` などの公開操作で設定する項目を下書き上で変えられた。ADR-047 は汎用更新による迂回を認めていない。
- `cloudflared` にはログアウトのコマンドがない。Access のログアウト用 URL は、Web やほかの端末のログインも切る。
- `pnpm` のグローバル導入は端末で設定されていない。

## Decision

ADR-047 のうち、次の点を置き換える。ほかの決定は変えない。

### 実行環境と導入

- Node.js 24 で動かし、テストは既存の `pnpm test` に含める。Bun を使うかは、Phase 4 で画像変換を作るときに決める。
- コマンドの読み取りには Node.js 標準の `util.parseArgs` を使う。未知のオプションを拒否し、繰り返しを扱える。
- 依存を含めて1つのファイルにまとめ、`~/.local/bin/cms` に置く。macOS・WSL への配布は、Phase 4 で Agent Skill と一緒に決める。

### 変えられる項目

- CLI で変えられるのは、本文、title、slug、tags、description と、blog の category・emoji とする。author と career の項目は Web で編集し、作品の画像は Phase 4 で扱う。
- CLI 用の権限では、`frontmatterRaw` による更新を `403 FORBIDDEN_FOR_CLI` で拒否する。
- 更新 API の title・description・category・emoji は、`null` で空欄にする。記事の種別にない項目（固定ページの tags、作品の category など）は `VALIDATION_ERROR` で拒否する。
- Frontmatter のないファイルに、`---` で囲んだ部分から始まる本文を保存するときは、前に空の Frontmatter を置く。置かないと、次に読むときに本文の先頭が Frontmatter になり、上の制限を迂回できる。

### 誤操作の防止

- オプションの空の値は引数エラーにする。空欄にするには `--clear-*` を使う。
- 更新で本文が空なら中止する。パイプの前のコマンドが失敗すると、空の入力が届くためである。
- UTF-8 でない本文は拒否する。CRLF は LF にそろえる（[ADR-050](050-editor-poc-atomic-editor.md)）。

### ログアウト

- `cms auth logout` は、`cloudflared` が `~/.cloudflared` に保存した CLI 用トークンとチーム全体のトークン（org token）を、中身を読まずにファイル名で選んで消す。org token を残すと、次のログインがブラウザでの承認なしに成功する。
- 発行済みのトークンは失効しない。端末から漏れた疑いがあるときは、Access のログアウト用 URL か管理画面でセッションを切る。

## Alternatives Considered

- **今から Bun を使う**：導入と CI の変更が増え、今回の機能に得るものがない。
- **Citty を使い、足りない検査を足す**：引数を二重に解析することになる。
- **`frontmatterRaw` を許し、公開項目の変更だけを拒否する**：未知の項目を誤って消す余地が残る。
- **dotfiles で導入する**：作業中のほかの設定も同時に有効になる。

## Consequences

- `cloudflared` がトークンのファイル名を変えると、ログアウトで消し残す。更新したときに確かめる。
- トークンがないことは `cloudflared` のエラーの文面で見分ける。文面が変わると、`AUTH_REQUIRED` が `AUTH_FAILED` になる。
- CLI は自動で更新されない。API に合わせて更新するときは、導入のコマンドをもう一度実行する。
- デプロイした CMS（テスト用リポジトリ）で、ログイン、検索、取得、作成、更新、ログアウトと、開いている Web の編集画面への自動反映を確かめた。古いリビジョン、使用済みの slug、`frontmatterRaw` は拒否され、変更のない更新は版を作らなかった。
- 新しい記事の作成には9秒台かかった（2回）。GitHub への4回の書き込みに1.1秒以上の間隔を空けることが、原因の一部である。
- 画像コマンドの実行環境は[ADR-077](077-cli-image-upload.md)でBunに決めた（他のコマンドはNodeのまま）。
