# ADR-010: 追加固定費0円と課金の事前承認

## Status

Superseded by [ADR-37](037-platform-and-scope.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

個人専用CMSであり、追加の月額費用を避けることは重要な要件である。OSSの無償利用とクラウドの無料枠は区別する。既存Cloudflareアカウントのプラン・実使用量は未確認である。

## Decision

追加固定費0円を要件とし、従量課金を含めた追加費用も0円となる運用を目指す。開発ツール・ライブラリは無償利用可能なものを選ぶ。有料プランへの移行や従量課金が新たに発生し得る機能の導入には利用者の事前承認を必要とする。無料枠を超えそうな場合は、使用量削減・実行場所の変更・機能制限を優先して検討する。無料枠と利用条件は導入時に公式情報を再確認する。

## Alternatives Considered

- 有料プランを前提にする：個人用途では追加固定費を正当化する必要があるため採用しない。
- 無料枠超過を許容する：想定外の費用が発生する可能性があるため、無承認での導入はしない。

## Consequences

- Void・Vite+等のOSSを利用する。Voidの有料機能は必須としない。
- WorkersのCPU時間・リクエスト数等の無料枠を意識し、重い処理はブラウザへの分離を検討する。
- R2は無料枠を超えると従量課金が発生する。既存ポートフォリオとCMSの使用量を合算し、監視・上限対策を検討する。無料枠はハード上限とは限らない。
- npm Registryの公開パッケージは無償利用できるが、非公開パッケージの配布方法は費用と公開範囲を考慮して決定する。
- 既存ドメインを使用するため、CMS専用の新規ドメイン購入は不要。既存契約の費用をゼロにするという意味ではない。
- 現在のCloudflare契約・利用量は未確認であり、請求額0円を保証するものではない。課金設定・通知・超過対策は実装時に確認する。

## References

- [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [Cloudflare Zero Trust plans](https://www.cloudflare.com/plans/zero-trust-services/)
- [GitHub pricing](https://github.com/pricing)
- [npm pricing](https://www.npmjs.com/products)
