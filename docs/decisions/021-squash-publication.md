# ADR-021: 公開時のSquash相当コミット

## Status

Superseded by [ADR-40](040-publication-and-references.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

下書きブランチには自動保存のコミットが蓄積される（ADR-019）。公開はPRを経由せず行う（ADR-020）。mainの履歴を公開・更新単位で把握できるようにしたい。

## Decision

公開対象の記事の変更をSquash相当の1コミットにまとめる。最新のmainを単一の親とする新規コミットを作成し、検証済みの対象ファイルの変更だけを反映する。下書きブランチの自動保存履歴はmainに取り込まない。

コミットメッセージの例：

- `content(blog): publish my-article`
- `content(blog): update my-article`
- `content(product): publish my-product`

## Alternatives Considered

- 通常のマージコミット：下書きの履歴と作業経緯を維持できるが、自動保存の大量のコミットがmainの履歴に加わる。

## Consequences

- mainで公開・更新単位の履歴を追いやすくなる。
- GitHub Appで対象ファイルの差分を検証し、mainの最新状態を基にコミットを作成する。並行更新があれば再検証し、force pushは使用しない。
- 公開された内容と対象下書きのSHAの対応を記録する。Squash相当のため、下書きのコミットがmainの祖先であることだけでは公開済みか判断できない。
- 下書きの自動保存履歴はmainから参照できない。公開後のブランチ保持・削除条件は別途決定する。
- 公開コミット作成、競合検出、実際のデプロイ試験は未実施。
