const COMMON = `共通オプション:
  --json             結果を JSON で stdout に、エラーを JSON で stderr に出す
  --timeout <秒>     通信全体の期限（既定 30）
  --debug            通信の記録を stderr に出す
  -h, --help         使い方を表示する`;

const BODY = `  --file <path>      本文の Markdown ファイル（Frontmatter は含めない）
  --stdin            本文を標準入力から読む
                     本文は日本語と英数字の間にスペースを入れて保存する（Web の保存と同じ）`;

export const HELP = {
  "": `使い方: cms <コマンド> [オプション]

詳細な使い方とエージェント向けの説明は cms docs list にあります。

  cms article list             記事を検索する
  cms article get <id>         記事を取得する
  cms article create           下書きを作る
  cms article update <id>      下書きを更新する
  cms article lint <id>        保存した記事をローカルで校正する
  cms image upload <file>      画像を変換してアップロードする
  cms auth login               ブラウザで承認してログインする
  cms auth status              ログインの状態を確認する
  cms auth logout              この端末のログイン情報を消す
  cms doctor                   必要なツール・ログイン・設定の対応を確認する
  cms docs list                同梱ドキュメントの一覧を表示する
  cms docs show <topic>        同梱ドキュメントを表示する

<id> は blog/<name>.md、product/<name>.md、about.md のような記事IDです。
公開・削除・改名・履歴の操作は Web で行います。
各コマンドの詳細: cms article update --help

${COMMON}
  -V, --version      バージョンを表示する

環境変数:
  CMS_API_URL        接続先（既定 https://cms-cli.suzuuuuu09.com）

終了コード: 0 成功、1 実行の失敗、2 使い方の誤り`,

  "article list": `使い方: cms article list [オプション]

  --query <文字>     タイトル・slug・記事ID・本文を検索する（本文だけの一致は後に並ぶ）
  --type <種別>      blog、product、page
  --tag <タグ>       このタグを持つ記事
  --status <状態>    draft、published、unpublished
  --has-draft        作業中の下書きがある記事（公開済みの記事を編集中のものも含む）
  --limit <件数>     1〜100（既定 20）
  --cursor <値>      前回の結果の続き（meta.nextCursor）

${COMMON}

詳細: cms docs show article`,

  "article get": `使い方: cms article get <id> [オプション]

下書きがあれば下書きを、なければ main の内容を取得します。

  --raw              本文だけをそのまま出す（--json とは併用できない）
  --meta-only        本文を省き、revision と Frontmatter などだけを出す
  --output <path>    本文だけを新しいファイルに書き出し、残りを出す（既にあるファイルは上書きしない）
                     --raw、--meta-only、--output は同時に指定できない
  --main             main の内容を取得する

${COMMON}

詳細: cms docs show article`,

  "article create": `使い方: cms article create --type <blog|product> --slug <slug> [オプション]

  --title <文字>
  --tag <タグ>       繰り返して複数指定できる
  --description <文字>
  --category <値>    blog のみ。tech、idea、private、work
  --emoji <絵文字>   blog のみ
${BODY}

${COMMON}

詳細: cms docs show article`,

  "article update": `使い方: cms article update <id> --revision <値> [オプション]

指定した項目だけを更新します。--revision には、編集前に cms article get で
取得した値を渡します。REVISION_CONFLICT になったら、最新の記事を取得し、
差分を確認してから編集し直してください。

  --title <文字>         --clear-title
  --tag <タグ>           --clear-tags         （--tag は全体を置き換える。繰り返し可）
  --description <文字>   --clear-description
  --category <値>        --clear-category     （blog のみ。tech、idea、private、work）
  --emoji <絵文字>       --clear-emoji        （blog のみ）
  --slug <slug>          公開したことがない記事だけ変更できる
${BODY}

${COMMON}

詳細: cms docs show article`,

  "article lint": `使い方: cms article lint <id> [オプション]
               cms article lint --file <path> [オプション]

記事をローカルで校正します。本文はサーバーへ送りません（設定だけ取得します）。
指摘があっても終了コードは 0 で、自動修正や保存はしません。

  --file <path>      未保存の Markdown ファイル（Frontmatter は含めない）。記事IDは不要
  --main             main の内容を校正する（記事IDを指定したときだけ）
  --formatted        保存時と同じ整形をしてから校正する（行と列は整形後の本文の位置）

${COMMON}

詳細: cms docs show article`,

  "image upload": `使い方: cms image upload <file> --article <id> [オプション]

画像を変換し、非公開の画像置き場に保存します。成功したら Markdown の参照を出力します。
変換には Bun が必要です。

  --article <id>            保存先の記事ID（blog/<name>.md など。必須）
  --idempotency-key <キー>  通信結果が分からないとき、同じキーを付けて再実行できます

${COMMON}

詳細: cms docs show image`,

  "auth login": `使い方: cms auth login

cloudflared でログインします。表示された URL を、利用者がブラウザで承認します。
ブラウザの承認待ちも --timeout の期限内です（既定 300 秒）。承認に時間がかかる場合は
--timeout 600 のように長く指定してください。期限を過ぎると cloudflared を終了し、
TIMEOUT が返ります。

${COMMON}

詳細: cms docs show authentication`,

  "auth status": `使い方: cms auth status

${COMMON}

詳細: cms docs show authentication`,

  "auth logout": `使い方: cms auth logout

この端末に cloudflared が保存したログイン情報を消します。Web のログインは続きます。
同じ Access チームのほかのアプリに cloudflared でログインしている場合、次にログインし直す必要があります。

${COMMON}

詳細: cms docs show authentication`,

  doctor: `使い方: cms doctor

Node.js・Bun・cloudflared・校正用のファイル・ログイン・サーバーの設定への対応をまとめて確認します。
問題が見つかっても終了コードは 0 です。--json では data.ok で判定できます。

${COMMON}

詳細: cms docs show error-handling`,

  "docs list": `使い方: cms docs list

同梱ドキュメントの topic 一覧を表示します。通信も認証もしません。

${COMMON}

詳細: cms docs show <topic>`,

  "docs show": `使い方: cms docs show <topic>

同梱ドキュメントを表示します。通信も認証もしません。

一覧: cms docs list

${COMMON}`,
} as const;

export type CommandName = Exclude<keyof typeof HELP, "">;
