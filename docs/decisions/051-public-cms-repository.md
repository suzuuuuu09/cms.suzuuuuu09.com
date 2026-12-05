# ADR-051: CMSリポジトリの公開

## Status

Accepted

## Date

2026-12-06

## Context

[ADR-037](037-platform-and-scope.md) と [ADR-048](048-phase0-monorepo-and-api-boundary.md) は `suzuuuuu09/cms.suzuuuuu09.com` をPrivateリポジトリとして扱っていた。実際のリポジトリはPublicであり、利用者が意図して公開している。文書と実態が食い違っていた。

## Decision

- `suzuuuuu09/cms.suzuuuuu09.com` はPublicリポジトリとする。
- ライセンスは変えず、ルートと各パッケージの `"private": true`・`"license": "UNLICENSED"` を維持する。ソースは閲覧できるが利用許諾は与えず、npm等へは配布しない。
- 公開前提の制約：非公開記事・下書き・資格情報・デプロイフックURL・トークン・実記事由来のテスト結果をコミット・ログ・PRに含めない（AGENTS.md）。実記事を使う検証はローカルディレクトリの指定（例：`CMS_EDITOR_POC_CONTENT_DIR`、[ADR-050](050-editor-poc-atomic-editor.md)）で行う。

## Alternatives Considered

- Privateへ戻す案は、利用者が公開を意図しているため不採用。
- OSSライセンスを付与する案は、利用者の判断が必要で現時点で要望がないため見送り。

## Consequences

ADR-037のリポジトリ公開範囲とADR-048のライセンス方針の「非公開リポジトリとして」という前提は本ADRで置き換える（両ADRの他の判断は有効）。認証・認可はリポジトリの非公開性に依存しない設計（ADR-038・048）のため、変更は不要。
