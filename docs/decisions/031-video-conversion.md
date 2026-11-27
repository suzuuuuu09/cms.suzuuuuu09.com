# ADR-031: 既存動画変換設定の継承

## Status

Superseded by [ADR-41](041-media-storage-and-conversion.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CMSへの移行に際し、動画はブラウザ側で変換・圧縮する方針（ADR-004）とし、既存Obsidian FFmpeg Converterの設定を引き継ぐことを合意していた。利用者が提供した2026-11-27の設定画面から、出力形式と各数値を確認した。

## Decision

新規動画の標準変換設定を以下とする。

| 設定画面の項目 | 値 |
| --- | --- |
| Output video format | mp4 |
| Video bitrate of a video | 2000 kbit/s |
| Audio bitrate of a video | 32 kbit/s |
| Output max size | 1200px（幅または高さの上限） |
| Frames per second | 60（最大fps） |

解像度とフレームレートは上限として扱い、一律1200px・60fpsへの変換を要求しない。新規アセットのキーと公開範囲はADR-015・016に従う。

## Alternatives Considered

- WebM：容量効率を期待できるが、既存のMP4出力設定の継承を優先する。
- 高音質・高ビットレートの新規プリセット：設定を変更する根拠がないため、既存値を優先する。
- サーバー側変換：追加費用と実行環境の負荷を避ける方針（ADR-004・010）に反するため、標準方式としない。

## Consequences

- 既存設定と同じ目標値を使用する。ただし、エンコーダ・入力内容・ビットレート制御方式によって品質や出力サイズは異なる。
- 音声32kbit/sは低めの設定であるため、必要に応じて音質を検証する。無断で設定値を変更しない。
- MP4はコンテナ形式であり、映像・音声コーデック、ビットレート制御方式は設定画面だけでは特定できない。
- 入力形式の有効・無効のトグルは写真から確実に判別できないため未確定。対応形式は実装前に確認する。
- アスペクト比、拡大・フレーム補間の扱い、音声なしの動画、端末メモリ、長時間動画、変換失敗・キャンセル、依存ライセンスを検証する。
- 実装・実機試験は未実施。textlintの設定は引き続き未確認。

## 追記：ZIPによる設定値の訂正（2026-11-27）

利用者提供の `.obsidian.zip` 内 `plugins/ffmpeg-converter/data.json` では `audioBitrateForVideo: 32` であった。先行するスクリーンショットの読み取り値30から32kbit/sへ訂正した。`includeVideoMp4`、`includeVideoMkv`、`includeVideoMov`、`includeVideoOgv` はtrue、`includeVideoWebm` はfalse。これらは既存の変換対象トグルであり、CMSの実際のデコード対応を保証するものではない。既存プラグインのoverwrite設定はtrueだが、CMSのR2既存アセットを上書きしない方針は維持する。
