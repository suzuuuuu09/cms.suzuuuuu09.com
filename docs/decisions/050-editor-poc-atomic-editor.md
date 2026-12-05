# ADR-050: Atomic Editor採否のPoC基準と結果

## Status

Accepted

## Date

2026-12-05

## Context

[ADR-043](043-editor-and-responsive-ui.md) はAtomic Editorを互換性検証後に採用する第一候補とし、失敗時はCodeMirror 6単体へ切り替えるとした。Phase 2の画面構成はこの採否に依存するため、本文編集に限ったPoCで先に判断する。CMSリポジトリは公開のため、実記事（非公開の下書きを含む）はコミットできない。

## Decision

- `@atomic-editor/editor` 0.6.2（MIT）と、そのpeer依存である `@codemirror/*`・`@lezer/*`（いずれもMIT）を `apps/cms` に導入し、テスト用DOMとして `happy-dom`（MIT、開発依存のみ）を追加する。いずれも無償で追加固定費は発生しない。PoC画面 `/editor-poc` を置く。Frontmatterフォーム・IndexedDB・補完・テーマはPoC対象外とする。
- 原文保持の合格基準：未編集で開いた原文とバイト単位で一致し、マウント時に変更を発生させないこと。部分編集時は編集範囲外がバイト単位で一致すること。`apps/cms/tests/editor-round-trip.test.ts` で自動検証する。部分編集はCodeMirrorの入力ハンドラー（括弧補完・リスト/強調補助）を経由して1文字ずつ入力し、入力位置の前後が原文と一致することを確かめる。IME変換・タッチ操作は対象外。
- テストデータ：コミットするのは自作の特殊記法サンプル（`apps/cms/fixtures/editor-poc/`）のみ。実記事は `CMS_EDITOR_POC_CONTENT_DIR` で指定したローカルディレクトリから読み込むだけにする。
- 不採用基準：Android Chrome + Gboard日本語入力で、文字の消失・二重入力、確定後のカーソル移動、原文改変のいずれかが1件でもあれば不採用とし、ADR-043の代替（CodeMirror 6単体＋最小限の独自拡張）へ切り替える。表示ずれ等の軽微な問題は記録して継続する。
- スマートフォンの検証対象はAndroid Chromeのみとする。利用者はiOSを使わないため、iOS Safariは検証・対応の対象外とする（ADR-043の「Android/iOSキーボード」の検証項目のうちiOSを除外）。
- 改行はLFのみを対象とする。CodeMirrorは読み込み時にCRLFをLFへ正規化するため、CRLFの原文は保持されない。

## Alternatives Considered

- 使い捨てPoCを別ディレクトリに作る案は、成功時に `apps/cms` へ作り直す二重作業になるため不採用。
- 全行CRLFの記事に限り `EditorState.lineSeparator` で保持する案は、既存記事にCRLFが0件のため見送り。CRLFの記事が対象に入った時点で再検討する。
- 実記事をフィクスチャとしてコミットする案は、公開リポジトリへの非公開記事混入になるため不採用。

## Consequences

自動検証の結果（2026-12-05）：

- 自作サンプル（WikiLink・埋め込み・ハイライト・コメント・コールアウト・KaTeX・Mermaid・コードブロックのメタ情報・ファイルツリー・リンクカード・キャプション・表・タスク・タブインデント・未知Frontmatter）は未編集・部分編集とも合格。
- `portfolio-content` の実Markdown 38件（76テスト）は全件合格。実記事にCRLFは0件。
- パッケージは拡張子なしの相対ESM importを含み、Node.jsから直接importできない。バンドラー経由では動作するため、Vitestでは `server.deps.inline` で変換させる。

Android実機確認の手順：PCで `pnpm dev` を起動し、USB接続したAndroid端末へPC版Chromeの `chrome://inspect` のポート転送で `5173` を渡し、Android Chromeで `http://localhost:5173/editor-poc` を開く。Gboardの日本語入力で、画面上部の手動確認項目5件（入力・変換・確定時の文字の消失／二重入力、確定後のカーソル位置、キーボード表示中の入力行の可視性、選択・Undo・貼り付け、編集を戻したときの「原文と一致」表示）を順に操作して確認する。端末機種とAndroid・Chrome・Gboardのバージョンは記録していないため、再検証時に記録する。

Android実機確認の結果（2026-12-05、上記手順）：文字の消失・二重入力、確定後のカーソル移動、キーボード表示中の入力行の隠れ、選択・Undo・貼り付けの異常、原文改変はいずれもなし。不採用基準に該当しないため、Atomic Editorを採用する。

軽微な問題：エディターの配色が見づらい。Atomic Editorは既定でダーク配色を使い、ライト配色にするには `data-theme="light"` の指定が必要なため、ライト配色のCMS画面と一致していない。Phase 2のライト・ダークモード実装でCMSのテーマと連動させる。

残る確認：アクセシビリティ、ビューポート・セーフエリア、ドロップ、計数・テンプレート、本文幅、ツールバー・画面遷移、補完・参照解析（ADR-043の検証項目）はPhase 2本体で扱う。

PoC画面の削除（2026-12-06）：`/editor-poc` は、未同期の変更の保存と再開を備えた編集画面 `/edit` に置き換えて削除した。原文保持の自動検証は画面に依存しないため変更しない。Android実機の再検証は、上記手順のURLを `http://localhost:5173/edit?id=<記事ID>` に読み替え、「リモートと一致」表示を「原文と一致」の代わりに使う。
