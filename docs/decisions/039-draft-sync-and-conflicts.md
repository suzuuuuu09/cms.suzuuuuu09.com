# ADR-039: GitHub下書き・自動保存・競合解決

## Status

Accepted

## Date

2026-11-27

## Context

mainへのpushはデプロイを要求する。複数端末で下書きを編集しつつ公開版と分離する。

## Decision

- Markdownの正本はGitHub。記事単位に最新mainから下書きブランチを作る。命名は `draft/<種別>/<識別子>`（例：draft/blog/my-article、draft/product/my-product、draft/page/about）。ブログ・作品は原則作成時slug、固定ページは対応識別子。slug変更でブランチを改名しない。
- IndexedDBは入力停止500ms後、GitHubは入力停止30秒後・継続入力中も最大5分間隔を目標に保存。手動保存は即時同期開始。変更なしではコミットしない。自動保存でmainを変更しない。
- ローカル保存・リモート同期状態を区別し、未同期内容はIndexedDBに保持して再開時に復元する。
- 基点・ローカル・最新リモートで3-way merge。解消不能時はPC/スマホともに差分を比較し、競合箇所単位の選択・手動編集を可能にする。対象記事だけGitHub同期と公開を停止し、IndexedDB保存は継続する。解決後に最新リモートを再確認する。古い状態での上書き・force pushは禁止。

- CLI等によるリモート更新もWebエディターと記事一覧で自動検知・反映し、未同期変更がある場合は上記の競合解決を適用する。ポーリングの詳細は[ADR-047](047-cli-design.md)に従う。
- 新規ブログ・作品は作成時slugを必須とし、ファイル名を原則固定する詳細を[ADR-047](047-cli-design.md)で決定した。

## Alternatives Considered

main直接自動保存は不要なデプロイ、共通draft・DB正本は独立公開や二重管理の複雑化を招く。GitHubのみ・入力ごと・手動のみの保存は消失やAPI負荷が問題。最終書き込み優先・ファイル全体選択のみは変更消失、リアルタイム共同編集は過剰。

## Consequences

基点SHA、記事とブランチの対応、重複リクエスト、保存順序、認証切れ、再試行、ファイル名変更・削除・ブランチ消失の競合を検証する。既存記事でslugが欠落している場合の識別子・ref制約・衝突・再開方法・マージライブラリは未決定。継続入力中もローカル保存を無期限延期せず、非表示化時に可能な範囲で保存する（最大待機時間未決定）。オフライン・スリープ・タイマー制限・API障害時は同期間隔を保証しない。復帰時に未同期内容を確認する。IndexedDBは端末固有で消去・容量超過のリスクがあり認証解除時の扱いは要設計。履歴は[ADR-045](045-history-and-settings.md)、公開は[ADR-040](040-publication-and-references.md)。

## 統合元

[ADR-002](002-git-content-workflow.md)、[ADR-018](018-draft-branch-naming.md)、[ADR-019](019-autosave.md)、[ADR-028](028-conflict-resolution.md)。旧ADRは判断履歴として保持する。
