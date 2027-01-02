---
name: verify
description: CMS（cms.suzuuuuu09.com）のWeb画面を使い捨てのローカルサーバーで起動し、ブラウザで利用者と同じ操作をして変更が動くことを確かめる。apps/cms の画面・API・記事ストアを変更したあと、「動作確認して」「実際に動かして」と言われたとき、UIの不具合を再現するときに使う。
---

# CMS の動作検証

対象は `apps/cms` の Web 画面。起動・点検・操作・後片付けは `scripts/cms-verify` が行う。以下、リポジトリ直下で実行する。

```bash
V=.claude/skills/verify/scripts/cms-verify
```

サーバーはメモリ上のモック記事ストアにつながる。記事は起動ごとに種データの3件（`blog/phase0-hello-world.md`・`product/sample-project.md`・`about.md`）へ戻る。GitHub にも本番にも書き込まない。

## Launch

```bash
$V start   # 起動し、使える状態になったら doctor まで通す
$V login   # ブラウザを開き、ローカル鍵のJWTをCookieに入れて /edit へ進む
```

- `ok: http://localhost:5199（…モックの記事ストア）` が出たら使える。
- ポートは `CMS_VERIFY_PORT=5201 $V start` のように変える。以降のコマンドにも同じ変数を付ける。
- `.dev-keys/` がない環境では、先に `pnpm install` と `pnpm dev:setup-auth` を実行する。
- `pnpm dev` を別ポートで直接起動しない。`WEB_ORIGIN` が 5173 のままになり、保存がすべて拒否される。
- Linux 専用（`/proc` と `setsid` を使う）。Nix があれば Chromium を Nix ストアから使い、なければ agent-browser が持つ Chrome を使う。

**並行起動**：同じチェックアウトで開発サーバーを2つ動かさない。`apps/cms/.void/v3`（ローカルの R2 と Durable Object）を共有するため、`start` が拒否する。別の worktree なら、ポートを変えれば並行して動かせる。利用者の開発サーバー（通常は 5173）は、操作も停止もしない。

## Doctor

```bash
$V doctor
```

自分が起動したサーバーが生きていること、ログインできること、接続先がモックであること、起動後に HEAD が変わっていないことを調べる。表示がおかしいときは、操作を続ける前に実行する。ログインの有効期限は1時間。ブラウザの再ログインは `$V login`。

`doctor` はブラウザの固着を見つけられない。`doctor` が `ok` なのに編集画面が「読み込み中…」のまま進まないときは、`$V browser close` のあと `$V login` でブラウザだけを開き直す。Chromium が IndexedDB を開けずに待ち続けることが、まれにある。

## Drive

`$V browser <引数>` は、専用セッションの agent-browser に引数をそのまま渡す。

```bash
$V browser set viewport 1280 900                                        # PC 幅
$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'
$V browser wait 2500
$V browser snapshot -i -s main                                          # ラベルと @ref を調べる
$V browser find role button click --name "今すぐ保存"                      # 状態の表示が兼ねる。整形もする
$V browser eval 'document.querySelector("main [role=status]").innerText' # 同期状態
```

- ボタンは名前（`--name … --exact`）で、入力欄は `aria-label` で選ぶ。`--exact` がないと「公開」が「更新を公開」などにも一致する。
- 確認ダイアログの中は `dialog[open]` に絞る。確定ボタンも名前で選ぶ。`dialog[open] button:last-child` は、別のボタンに当たっても成功と表示される。
- 画面は要素が増減するので、`@ref` は取り直した直後にだけ使う。
- スマホが主な利用環境なので、画面の変更は `set viewport 390 844` でも確かめる。
- 複製・非公開・削除・破棄は、どの幅でも `summary[aria-label="その他の操作"]` の中にある。画像と動画のアップロードも、PC 幅ではこの中にある。公開と記事情報は、PC 幅では上の行、スマホ幅ではこの中にある。閉じたままでは `find role` で見つからない。

機能ごとの手順は [features/README.md](features/README.md) にある。変更に関係する機能のファイルを読み、載っている入口をすべて通す。

## Evidence

```bash
$V capture <名前>                                # アクセシビリティツリー（URL付き）とスクリーンショット
$V api 'articles/item?id=blog/a.md&ref=main'     # 画面とは別の経路で、保存された値を読む
```

保存先は `/tmp/cms-verify-<ポート>/evidence/`。`stop` しても残る。

- 操作の前と後の両方を残す。最後の画面だけでは証明にならない。
- 書き込みは、画面の表示に加えて `$V api` でも確かめる。`api` は読み取り専用で、操作の代わりには使わない。
- 画面を通さずに状態を作ったり、テスト用の入口を使ったりしない。
- モックは記事ストア（GitHub との境界）だけを置き換える。GitHub の ref 更新と競合は、ここでは証明できない。`draft-publication` スキルを使う。

## Cleanup

```bash
$V stop
```

自分が起動したプロセスグループとブラウザセッションだけを止める。失敗した試行のあとにも必ず実行する。プロセス名で kill しない。

## この手順で確かめられないこと

- 画像・動画のアップロード成功。R2 使用量の資格情報がローカルにないので、費用を守るために 503 で拒否される（[features/upload-image.md](features/upload-image.md)）。
- デプロイ状態の成功・失敗。モックは常に「取得できませんでした」になる。
- CLI（`packages/cli`）。`cloudflared` の承認が要る。`packages/cli/tests` で確かめる。
- Cloudflare Access での本番ログイン、Android 実機の IME。
