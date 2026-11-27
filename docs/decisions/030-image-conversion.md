# ADR-030: 既存WebP画像変換プリセットの継承

## Status

Superseded by [ADR-41](041-media-storage-and-conversion.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CMSへの移行にあたり、既存Obsidian Image Converterの設定を引き継ぐ方針としていた（ADR-004、O-06）。利用者が2026-11-27に提供した設定画面でwbpプリセットの値を確認した。

## Decision

新規画像の標準変換設定を以下とする。

| 設定 | 値 |
| --- | --- |
| Format | WEBP |
| Quality | 75 |
| Resize | LongestEdge |
| Longest Edge | 1200px |
| Enlarge/Reduce | Reduce |
| Allow Larger Files | No |

アスペクト比を維持し、長辺1200px以下の画像を拡大しない。元ファイルより大きい変換結果を保存しない。画像処理はブラウザ側で実行する。新規R2キーと下書きアセット管理はADR-015、ADR-016に従う。

設定画面に別途表示されたPNGQUANTプリセットは今回の標準設定には採用しない。

## Alternatives Considered

- 品質85・長辺1920pxの新規設定：以前提案したが、既存設定を継承する方針を優先する。
- 一律リサイズなし：元画像の解像度を保持するが、標準プリセットとの互換性がない。

## Consequences

- 既存の画像変換設定に合わせられる。ただしエンコーダの違いにより出力バイト列や画質・サイズが完全一致する保証はない。
- 変換結果が元ファイルより大きい場合のフォールバック（元形式の保持、再圧縮、変換中止等）は既存プラグインの挙動とWebP方針を照合して決定する。実際のMIME型と拡張子を一致させる。
- メタデータ処理、透過・アニメーション画像、リサイズ例外、変換失敗時の扱いは画面からは確定できないため別途検証する。
- 動画変換とtextlintの既存設定は未確認。
- 実装・試験は未実施。

## 追記：ZIPによる確認（2026-11-27）

`selectedConversionPreset` は `wbp` であり、品質75・長辺1200px・Reduce・allowLargerFiles falseを確認した。一方、`selectedGlobalPreset` の `WebP 75` はリサイズなしの別プリセットを参照しており、実際の優先順位は設定値のみでは確定できない。CMSは先に合意したwbpを初期値として維持する。既存リンク形式はWikilink（Shortest）。`revertToOriginalIfLarger` はfalse、`minimumCompressionSavingsInKB` は30であり、サイズ増加時の実挙動は検証する。
