# ADR-120: CLIは必要な設定だけを読み、環境の問題を `cms doctor` で確かめる

## Status

Accepted

## Date

2026-12-30

## Context

CLI は手元に入れたものを手動で更新するため、サーバーより古くなり得る。[ADR-047](047-cli-design.md) は未知の設定を無視しないと決め、CLI は設定全体を厳密に検証していた。このため [ADR-119](119-allowed-phrases-in-settings.md) で校正の項目を1つ足しただけで、関係のない画像アップロードまで `SETTINGS_UNSUPPORTED` で止まった（[#173](https://github.com/suzuuuuu09/cms.suzuuuuu09.com/issues/173)）。依存するツールの不足や版のずれにも、使うまで気づけない。

## Decision

1. **校正は `textlint`、画像アップロードは `image` だけを検証し、未知の項目は無視する。** ADR-047 の「未知の設定を無視しない」を、この範囲で置き換える。バンドルにないルール名もワーカーが読み飛ばすので、名前は検証しない。既知の項目の値が不正なときは、これまでどおり止める。
2. **古い CLI が無視すると困る変更では `schemaVersion` を上げる。** 版が違えば CLI は止まる。サーバーの保存・取得と画面の検証は厳密なままにする。
3. **`cms doctor` を足す。** Node.js・Bun・`cloudflared`・校正用のファイル・ログインと API・設定をまとめて確かめる。設定は全体を厳密に検証し、1で無視した項目があることを伝える。指摘があっても終了コードは0とし、`--json` の `data.ok` で判定する（校正と同じ扱い）。
4. **`article list --has-draft` は API 側で絞る。** 件数と続きの位置を正しく返すため、一覧の API に `hasDraft` を足す。
5. **`article get --output` は本文だけを書き出す。** 書き出したファイルをそのまま `article update --file` に渡せる。編集中のファイルを失わないよう上書きせず、下書きは非公開なので所有者だけが読める権限にする。

## Alternatives Considered

- **無視した項目を校正のたびに警告する**：stderr はエラー用で、`--json` を読むエージェントが失敗と取り違え得る。
- **Nix で配布する**：版のずれは減るが、別の配布経路の保守が増える。まず `doctor` で気づけるようにする。
- **`article update --dry-run` で整形後の本文を確かめる**：校正との差を埋めるには2つのコマンドが要る。`article lint --formatted` なら1回で済む。

## Consequences

- 古い CLI は、新しく足した設定を反映しないまま校正・変換することがある。`cms doctor` で確かめられる。
- `--has-draft` は、対応したサーバーより先に CLI を更新すると無視され、すべての記事が返る。
- この変更より前の CLI は厳密な検証のままなので、一度は更新が要る。
