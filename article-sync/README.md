# article-sync

1人で使うMarkdown記事エディターの、保存と同期の部分です。スマホとPCを行き来しても、書いた文字が消えず、もう一方の端末に届くことを目的にしています。画面は含みません。

- 下書きは、端末のIndexedDBと、Cloudflare D1（公開されないデータベース）に置きます。
- 公開記事の正本は、GitHubのmainです。公開と削除は、利用者が指示したときだけ行います。

設計は [DESIGN.md](DESIGN.md)、テスト結果と未確認の点は [REPORT.md](REPORT.md) にあります。

## テストを実行する

Node.js 24.11以上とpnpmを使います。

```sh
cd article-sync
pnpm install
pnpm typecheck
pnpm test
```

ブラウザのテストは、Playwrightが取得したChromiumを `~/.cache/ms-playwright` から探します。別の場所にある場合は `CHROMIUM` に実行ファイルのパスを指定します。見つからないときは、ブラウザのテストだけを飛ばします。容量不足のテストは、Linuxの `unshare` も使います。

乱数で出来事を並べるテストは、別のコマンドで動かします。

```sh
pnpm sim                      # 1万通り（16コアで約16秒）
pnpm sim --runs 20000 --from 1000001 --steps 60
pnpm sim --seed 402           # 1通りだけ再現し、起きた順にすべて表示する
pnpm mutants                  # わざとバグを入れ、テストが落ちることを確かめる（約80秒）
pnpm mutants 7                # 7番のバグだけを試す
```

失敗した種は、実行結果の最後に出ます。`--steps` を変えて実行していた場合は、再現するときも同じ値を付けます。

## 画面から使う

```ts
import { connectBrowser, listArticles, login } from './src/client/browser.ts'
import { Editor } from './src/client/editor.ts'

await login(passphrase)
const deps = await connectBrowser()
const editor = new Editor('my-post', deps, (view) => render(view))

textarea.addEventListener('input', () => editor.input(textarea.value))
textarea.addEventListener('compositionstart', () => editor.compositionStart())
textarea.addEventListener('compositionend', () => editor.compositionEnd())
```

`view` が変わるたびに、画面は次の項目を表示します。

| 項目 | 画面がすること |
|---|---|
| `editable` | `false` なら入力欄を無効にする。別のタブが編集中 |
| `known` | `false` なら、まだサーバーの記事を受け取っていない。既存の記事を開いたときは入力を待たせる |
| `storageFailed` | 端末に保存できないことを知らせる |
| `problem` | `login` ならログインを求める。`rejected` なら記事が大きすぎる |
| `choice` | `mine` と `theirs` を並べて選ばせ、`editor.choose(選んだ本文, 利用者が見ていたchoice)` を呼ぶ。`theirs` が `null` なら別端末で削除されている。`choose(null, …)` は削除を受け入れる。古い選択画面での手直しが今の本文と統合できなかった場合は、手直しが `mine`、今の本文が `theirs` に入る |
| `choiceOutdated` | 見ている間に内容が変わったので、確定していないことを知らせる。`choice` が残っていれば、もう一度選ばせる。手で直した本文は `mine` に入っている。次の `choose()`、`input()`、`order()` で `false` に戻る |
| `orderCancelled` | 公開または削除を取りやめたことを知らせる。押したあとに別端末の変更が届いた場合など |
| `refusal` | 受け付けた公開または削除を、GitHub上の変更のために取りやめたことを知らせる。`deleted-on-main` は記事が削除されていた場合、`changed-on-main` は書き換えられていた場合。`changed-on-main` は外部の版との選択を済ませた送信を受け付けると消える（普通の編集では消さない）。`deleted-on-main` など選択を伴わない知らせは、次の公開か削除を受け付けるまで全端末に出るので、画面側で閉じてよい |
| `job` | 公開または削除の処理中。`problem` が `limited` ならGitHubの利用制限で待っている |

公開は `editor.order('publish')`、削除は `editor.order('delete')` です。

記事を閉じるときは `await editor.close()` を呼びます。`true` は本文が残ったという意味です。公開や削除の依頼が取りやめになっていないかは、`orderCancelled` で確かめます。`false` が返ったら、文字が端末にもサーバーにも残っていません。編集は続けられるので、画面を閉じずに知らせます。文字を捨ててでも閉じる場合だけ、`editor.release()` を使います。

ブラウザのタブを閉じる操作は、`close()` の完了を待ってくれません。`view.notOnDisk` が `true` の間は、`beforeunload` で確認を出してください。

[test/page.html](test/page.html) が、動く最小の例です。

## Cloudflareに置く

`wrangler.jsonc` はひな形です。実際のCloudflareではまだ試していません。

1. D1のデータベースを作り、`wrangler.jsonc` の `database_id`、`GITHUB_REPOSITORY`、`ARTICLE_DIRECTORY` を書き換えます。
2. `schema.sql` をデータベースに適用します。
3. 次の3つを、ファイルではなくWorkersのシークレットに登録します。
   - `GITHUB_TOKEN`：対象のリポジトリだけに、Contentsの読み書きを許したトークン
   - `PASSPHRASE`：ログイン用。32文字以上の乱数
   - `SESSION_SECRET`：32文字以上の乱数
4. 画面とAPIを同じオリジンで配信します。

## フォルダ

| 場所 | 内容 |
|---|---|
| `src/client` | 端末側の保存と同期 |
| `src/server` | Workers側のAPI、D1、GitHub |
| `src/shared` | 通信の形式、3点マージ |
| `test` | テスト、シミュレーター、偽のGitHub |
| `evidence` | テストの実際の出力 |
| `prototypes` | 設計を選ぶための使い捨ての試作。製品からは使わない |
