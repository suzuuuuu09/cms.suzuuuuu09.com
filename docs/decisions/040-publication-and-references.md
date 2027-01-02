# ADR-040: 公開ライフサイクル・内部リンク整合性

## Status

Accepted（履歴用Git refで保持することと、下書きブランチの削除は [ADR-124](124-drafts-in-d1.md) で置き換えた。2027-01-02 に本番を切り替え済み）

## Date

2026-11-27

## Context

現行のisPublish・公開日規則とGitHub Actions→Workers Buildsを維持し、mainに自動保存履歴を混入させない。

## Decision

### 公開手順

1. 明示操作で対象ファイルを限定し、Frontmatter・slug重複・内部リンク・アセット参照・最新main/下書きSHAを検証する。競合時は中止。
2. 参照する新規アセットを公開R2へコピー・確認する（[ADR-041](041-media-storage-and-conversion.md)）。
3. PRなしで最新mainを単一親とするSquash相当の1コミットを作る。対象変更のみ反映し、他の変更を上書きしない。公開確定前に対象下書きの更新を検知した場合は公開を中止する。公開の確定と競合検証を原子的に行う方式をADR-039に従い検証し、公開確定後の変更は下書きに保持する。force push・保護ルール回避は禁止。公開対象SHAと公開コミットの対応を記録する。例：`content(blog): publish my-article`。
4. 既存main pushのデプロイを利用。main反映と配信成功を区別し、失敗時はmainから再試行する。
5. main反映成功後、履歴用Git refで対象コミットを保持したことを確認し（ADR-045）、未反映変更がなく安全な下書きだけを自動削除。履歴保持と下書き削除の競合・途中失敗を防ぐ。デプロイ成功は条件にしない。次回編集は最新mainから開始。SHA確認後の無条件削除は不可。並行保存・再作成・未同期IndexedDBを保護し、安全性が保証できなければ削除を保留する。

### 公開状態

| 操作 | 処理 |
| --- | --- |
| 初回公開 | isPublish=true、publishDate・publishedOnceを既存規則に従い設定 |
| 公開済み記事更新 | updateDateを既存規則に従い更新 |
| 非公開化 | isPublish=false、公開日・更新日保持 |
| 再公開 | isPublish=true、初回公開日保持（確認画面で選んだときだけ公開した日時に変える。[ADR-122](122-reset-publish-date-on-republish.md)） |
| 削除 | 参照影響を提示し明示確認後にMarkdownのみ削除 |
| 固定ページ | 自動保存では公開せず明示操作でmainへ反映。記事用フラグ・日付を強制しない |

既存mainの非公開記事も管理し、編集中の下書きと公開状態を区別する。日付形式・publishedOnce・更新条件は既存スクリプトに準拠。非公開化・削除で公開済みR2アセットを削除しない。

### 内部リンク

（ファイル名の変更は [ADR-065](065-no-file-rename.md) で初期リリースの対象から外した）

ファイル名変更時は実際の参照先に基づき内部リンクを自動更新し、関連ファイルの差分提示・競合確認を行う。曖昧な参照・コード内記述を無条件置換しない。ファイル名と公開slugは区別する。複数記事の変更を自動保存だけでmainに反映しない。削除前は公開版と下書きの参照を区別し影響を提示する。

## Alternatives Considered

PRマージは追加権限や操作、通常マージはmainへの大量履歴混入を招く。デプロイ待ち・7日保持・手動ブランチ削除は管理負担。独自日付モデル・記事と同時のアセット削除は互換性を壊し、手作業リンク更新は参照切れを招く。

## Consequences

2026-11-27確認ではmainはprotected=false、merge/squash許可、Ruleset詳細未確認。実権限と保護設定で検証する。Squash後の祖先関係だけでは公開済みと判断できない。安全なブランチ削除・履歴用refの作成と公開確定の原子性・公開中の並行編集は要検証。履歴保持方針は[ADR-045](045-history-and-settings.md)に従う。複数ファイルの下書き管理・同時公開は未設計。slug許容文字・リダイレクト、日付・固定ページスキーマ、削除復元・デプロイ状態取得と再試行権限を検証する。非公開化・削除は公開済みURL、Git履歴、キャッシュ、既存コピーの完全消去を保証しない。

## 統合元

[ADR-020](020-direct-publication.md)、[ADR-021](021-squash-publication.md)、[ADR-022](022-draft-cleanup.md)、[ADR-029](029-publication-lifecycle.md)、[ADR-035](035-additional-editor-features.md)、[ADR-036](036-cms-usability-and-recovery.md)。旧ADRは判断履歴として保持する。
