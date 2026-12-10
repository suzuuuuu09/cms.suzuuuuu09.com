# 認証

`cms` の認証は `cloudflared` が担います。CLI は独自の資格情報ストアを持ちません。`cloudflared` が端末にインストールされ、`PATH` から実行できることが前提です。見つからない場合は `CLOUDFLARED_NOT_FOUND` になります。

## ログイン・状態確認・ログアウト

```bash
cms auth login
cms auth status
cms auth logout
```

- `cms auth login` は `cloudflared access login` でログインします。表示された URL を、利用者がブラウザで承認します。通常の操作から CLI が自動でログインすることはありません。
- `cms auth status` はログインの状態と接続先を表示します。
- `cms auth logout` は、この端末に `cloudflared` が保存したログイン情報を消します。Web のログインは続きます。発行済みのトークンは無効化されません。同じ Access チームのほかのアプリに `cloudflared` でログインしている場合、次にログインし直す必要があります。トークンの漏えいが疑われるときは、Access のログアウト用 URL か管理画面でセッションを切ってください。

ログイン情報の対象は、ファイルの中身を読まずにファイル名で選ばれます。

## ログインが必要なとき

ログインしていない場合、期限が切れた場合、Access 側でログインへ誘導された場合は `AUTH_REQUIRED` になります。

対処は `cms auth login` を実行し、利用者がブラウザで承認することです。承認後に、元の操作を改めて実行してください。CLI は自動でログインし直したり、元の操作を自動で再実行したりしません。

## その他の認証エラー

- `AUTH_FAILED`：`cloudflared` の認証処理に失敗したときや、ログアウト時にチームを確認できないときです。接続と `CMS_API_URL` を確認してください。
- `CLOUDFLARED_NOT_FOUND`：`cloudflared` が見つかりません。インストールして `PATH` に追加してください。

## トークンの取り扱い

- トークンを出力・共有したり、ログや配布物に含めたりしないでください。`--debug` の出力にも認証情報は含まれません。
- 接続先の既定値は `https://cms-cli.suzuuuuu09.com` で、`CMS_API_URL` で変更できます。`https://` で始まる URL だけが受け付けられます。
