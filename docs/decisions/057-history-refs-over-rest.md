# ADR-057: 履歴 ref の読み取りを REST で行う

## Status

Accepted

## Date

2026-12-06

## Context

[ADR-055](055-draft-and-history-refs.md) は、記事ごとの履歴一覧を「接頭辞 `refs/history/<変換した記事ID>/` で検索し、全ページを取得する」とし、GraphQL の `refs` が1ページ最大100件であることを前提にしていた。

2026-12-06 の2回目の PoC（[結果](../research/github-graphql-update-refs.md#poc-結果2026-12-062-回目ライフサイクルと履歴-ref)）で、次のことを確かめた。

- GraphQL の `repository.ref(qualifiedName:)` と `repository.refs(refPrefix:)` は、`refs/history/` の ref を返さない。`refs/heads/` の ref は返す。
- REST の `GET /repos/{owner}/{repo}/git/ref/{ref}` と `GET /repos/{owner}/{repo}/git/matching-refs/{ref}` は、`refs/history/` の ref を返す。`matching-refs` は105件を1回の応答で返し、`Link` ヘッダーはなく、名前の順に並んでいた。
- `updateRefs` による `refs/history/` の ref の作成・削除と、`beforeOid` による条件は、GraphQL のまま使える。
- GitHub は git より短い ref 名を拒否する。正確な上限は確かめていないが、名前全体が242バイトの ref は通った。

## Decision

- 履歴 ref の読み取りは REST で行う。1件は `GET /git/ref/history/<変換した記事ID>/<ライフサイクルID>`、記事ごとの一覧は `GET /git/matching-refs/history/<変換した記事ID>/` で取る。パスの要素ごとに URL エンコードする。一覧はライフサイクルIDの順にクライアントで並べ直し、応答の順序に頼らない。
- 履歴 ref の作成・削除と条件付きの更新は、ADR-055 のとおり GraphQL の `updateRefs` で行う。下書き ref の読み取りは GraphQL と REST のどちらでもよい。
- `updateRefs` のエラー後に ref を読み直すとき（ADR-055 の表）、対象に履歴 ref が含まれる場合は REST で読む。GraphQL で読むと、作成された履歴 ref も「ない」と判定し、成功を「更新されていない」と取り違えるため。
- 記事IDから作る ref 名は、PoC で通ることを確かめた242バイト以内に収める。既存の記事IDと新規の slug の上限（120文字）で収まることを単体テストで確かめる。上限を超える記事IDを作る経路はないので、API での検査は設けない。

ADR-055 のそれ以外の決定（ref 名、記事IDの変換、ライフサイクルの識別、改名時の扱い、エラー処理の分岐）は変えない。

## Alternatives Considered

- **履歴 ref を `refs/heads/` の下に置く（例：`refs/heads/history/...`）**：GraphQL で読めるようになるが、履歴がブランチとして GitHub の画面やブランチ一覧に表示され、無期限に保持すると一覧を埋める。ブランチの保護ルールやルールセットの対象にもなる。
- **`refs/tags/` の下に置く**：GraphQL で読めるが、タグはリリースとして扱われ、公開サイトのリポジトリの用途と混ざる。
- **履歴の一覧を API 側の別ストアに持つ**：Git だけを正本にする方針（ADR-039・045）から外れ、ストアと ref の食い違いが起こり得る。

## Consequences

- 履歴の一覧は1回の REST 呼び出しで取れる。`matching-refs` が何件まで1回で返すかは確かめていない（105件は返った）。件数が増えて途中で切れる兆候（`Link` ヘッダー）が出たら、ページングを加える。
- REST と GraphQL のレート制限は別枠で数えられる。履歴画面の表示は REST の消費になる。
- ref 名の長さの正確な上限と、上限が文字数とバイト数のどちらで決まるかは未確認として残す。
