# エラー処理

## 終了コード

- `0`：成功です。`--help` と `cms docs` も成功として扱われます。
- `1`：実行の失敗です。通信、認証、API 側の拒否、読み込めない入力などが該当します。
- `2`：引数・使用方法の誤りです。未知のコマンドやオプション、必須項目の不足、互いに排他なオプションの同時指定、空のオプション値などが該当します。

## 出力先と形式

正常な出力は stdout、エラーと診断情報は stderr に出ます。

`--json` を付けると、成功時は `{"data": ...}`（一覧など必要に応じて `meta` が付くこともあります）が stdout に出ます。失敗時は stderr に1行の JSON が出ます。

```json
{"error":{"code":"...","message":"...","hint":"...","details":...}}
```

`hint` と `details` は、値がある場合だけ含まれます。

`--json` を付けない場合のエラーは、`コード: メッセージ` の行に続いて、あれば `hint` と `details` が次の行に出ます。

使い方の誤りのコードは `USAGE_ERROR` で、ヒントには `` `cms --help` で使い方を確認してください。`` が付きます。

`--debug` は、HTTP メソッド、接続先、パス、状態コード、処理時間、試行回数を stderr に出します。トークン、認証ヘッダー、Cookie、本文、検索語は含まれません。

`--timeout` は通信全体の期限で、既定は 30 秒です。秒で変更できます。

## 主なエラーコードと対処

- `USAGE_ERROR`（終了コード 2）：メッセージと `cms --help`、`cms docs show <topic>` で使い方を確認し、引数を直してください。
- `AUTH_REQUIRED`：`cms auth login` を実行し、利用者がブラウザで承認してください。詳しくは `cms docs show authentication` を参照してください。
- `AUTH_FAILED` / `CLOUDFLARED_NOT_FOUND`：`cloudflared` のインストールと `PATH`、接続、`CMS_API_URL` を確認してください。
- `REVISION_CONFLICT`（409）：最新の記事を取得し、差分を確認してから編集し直してください。詳しくは `cms docs show article` を参照してください。
- `ARTICLE_ALREADY_EXISTS` / `SLUG_ALREADY_USED`（409）：作成時の衝突です。別の slug を使うか、既存の記事を開いてください。
- `NOT_FOUND`：対象の記事が見つかりません。記事IDを確認してください。
- `INVALID_ARTICLE_ID`：記事IDの形式が正しくありません。`blog/<name>.md`、`product/<name>.md`、`about.md` のような形を確認してください。
- `VALIDATION_ERROR`：指定した項目や値が記事の種別や規則に合いません。メッセージを確認してください。
- `INVALID_FRONTMATTER`：保存できない Frontmatter です。`details.issues` にある項目とメッセージを確認してください。
- `FORBIDDEN_FOR_CLI`（403）：CLI 用の権限ではできない操作です。公開・削除・改名・履歴などの操作は Web で行います。
- `EMPTY_BODY`：更新時の本文が空なため中止しました。入力を確認してください。本文を空にする操作は Web で行います。
- `INPUT_UNREADABLE`：本文や画像ファイルを読み込めませんでした。ファイルの場所と、本文の場合は UTF-8 であることを確認してください。
- `BUN_REQUIRED` / `IMAGE_UNREADABLE` / `SETTINGS_UNSUPPORTED` / `PAYLOAD_TOO_LARGE`：画像アップロードのエラーです。`cms docs show image` を参照してください。
- `TEXTLINT_UNAVAILABLE` / `TEXTLINT_FAILED`：校正用の textlint ワーカーが見つからないか、校正できませんでした。`pnpm --filter @cms/cli install:local` を再実行してください。詳しくは `cms docs show article` を参照してください。
- `NETWORK_ERROR` / `TIMEOUT`：接続を確認してください。`CMS_API_URL` が正しいことも確認してください。
- `UNEXPECTED_RESPONSE`：API の応答が正しくありません。書き込みの場合は、保存されたかどうか分からないことがあります。下の「結果が分からない書き込み」を参照してください。
- `INCOMPATIBLE_API_VERSION`：CLI と API の互換性が失われています。CLI を更新してください（`pnpm --filter @cms/cli install:local`）。
- `INTERNAL_ERROR`：CLI 側の想定外のエラーです。メッセージを確認してください。

## 再試行と結果の確認

読み取りは、一時的な通信障害のとき最大3回まで自動で試行します（初回と合わせて最大3試行）。書き込みは自動で再送されません。

書き込みで結果が分からなくなった場合は、まず確認してから、必要な場合だけやり直してください。

- 記事の作成・更新：`cms article get <id>` で、意図した変更が保存されたかどうかを確認します。保存されていなければ、確認したうえで操作をやり直してください。
- 画像のアップロード：エラーに示される `--idempotency-key` を付けて同じ操作を再実行すると、二重に保存されません。詳しくは `cms docs show image` を参照してください。

自動で再送しないため、時間切れや通信失敗のあとでそのまま書き込みを繰り返すと、意図しない保存になることがあります。結果が不明なときは、必ず先に確認してください。
