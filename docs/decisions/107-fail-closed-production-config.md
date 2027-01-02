# ADR-107: 本番ビルドで GitHub・ホスト変数が欠けたら 500 で止める

## Status

Accepted（D1の束縛がないときも500で止めることを [ADR-124](124-drafts-in-d1.md) で追加）

## Date

2026-12-21

## Context

[ADR-059](059-github-article-store.md) の「認証情報と切り替え」では、`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`・`GITHUB_CONTENT_OWNER`・`GITHUB_CONTENT_REPO` のどれも設定されていなければモックストアを使うことにしていた。また、`loadAccessAuthConfigFromEnv` は `WEB_ALLOWED_HOST` と `CLI_ALLOWED_HOST` の両方が未設定であることを環境に関係なく許していた。

その結果、本番ビルドを `vp preview` で変数なしのまま動かすと、`GET /api/articles` が 200 とモック記事（`revision` が `mockrev:`）を返し、ホスト境界の検査も無効になったまま動くことが分かった。本番で設定漏れや Secret の欠落が起きたとき、黙ってモックやホスト検査なしに落ちると、保存内容の取り違えや境界の緩みに気づけない。

## Decision

[ADR-059](059-github-article-store.md) の「認証情報と切り替え」のうち「どれも設定されていなければモックを使う」を、本番ビルドについてこの ADR で置き換える。

- 本番ビルドでは、`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`・`GITHUB_CONTENT_OWNER`・`GITHUB_CONTENT_REPO` の4つと、`WEB_ALLOWED_HOST`・`CLI_ALLOWED_HOST` の両方を必須とする。
- 本番ビルドで `GITHUB_*` が1つでも欠けていれば、モックへ落とさず 500（`UPSTREAM_MISCONFIGURED`）を返す。4つすべて未設定でも同じとする。
- 本番ビルドで `WEB_ALLOWED_HOST`・`CLI_ALLOWED_HOST` が1つでも欠けていれば、ホスト検査なしで進めず 500（`AUTH_CONFIG_INVALID`）を返す。両方未設定でも同じとする。
- ローカル開発かどうかの判定には `import.meta.env.DEV` を使う（`apps/cms/src/pages/edit.tsx` に前例あり）。`vp dev` と Vitest では `true`、`vp build` では静的に `false` になる。
- ローカル開発（`import.meta.env.DEV === true`）では従来どおり、4変数がすべて未設定ならモックストアを使い、両ホスト変数が未設定ならホスト検査を省略する。一部だけ設定されている場合は、ローカル開発でも 500 を返す。
- 新しい環境変数や設定フラグは追加しない。

## Alternatives Considered

- **環境変数などの明示フラグでモックやホスト変数省略を許す**：本番に誤ってフラグが設定されるリスクがあり、ローカル開発の設定も増えるため採用しない。

## Consequences

- `vp preview` も本番ビルドを使うため、変数がなければ記事 API と認証を要する API は 500 になる（`/edit` の表示と `/api/health` は影響しない）。
- `GITHUB_*` が一部だけ設定されている場合のエラー文言とヒントは、本番で「モックを使うにはすべて未設定にする」と案内しない内容にそろえる。
- 実際の本番環境に変数が設定されているかは、この変更では確認していない。
- `vp dev` によるローカル開発の手順は変わらない。
