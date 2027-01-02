# ADR-098: Ctrl+S / Cmd+S は整形と端末への保存だけにする

## Status

Accepted（自動保存と保存ボタンの送り先は [ADR-124](124-drafts-in-d1.md) でGitHubからD1に変更）

## Date

2026-12-12

## Context

[ADR-060](060-autosync-polling-and-conflict-resolution.md) は、保存ボタンと `Cmd/Ctrl+S` で GitHub への同期をすぐ始めると決めた。[ADR-075](075-cjk-spacing-on-manual-save.md) は、その手動保存のときだけ CJK の空白を整形すると決めた。

利用者は文章を書きながら、癖で Cmd+S を何度も押す。押すたびに GitHub へコミットされ、コミットが細かく増える。入力が止まれば 30 秒後に自動保存されるので、ショートカットのたびにコミットする必要はない。

## Decision

- Ctrl+S / Cmd+S は、ADR-075 の整形をしたうえで、端末（IndexedDB）への保存だけをすぐに行う。GitHub へは送らない。GitHub へは ADR-060 の自動保存（入力停止 30 秒後、継続入力中も最大 5 分ごと）で送る。
- 保存ボタン（PC）と、スマートフォンの保存の状態のボタン（[ADR-090](090-phone-editor-single-bar.md) Decision 2）は、これまでどおり整形してすぐ GitHub へ保存する。
- ブラウザの「ページを保存」ダイアログは、これまでどおり出さない。

## Alternatives Considered

- **何もしない（ブラウザのダイアログだけ止める）**：コミットは増えないが、Obsidian の「保存時に整形」と同じ感覚で整形できなくなる。
- **今のまま**：押すたびにコミットが増える。

## Consequences

- ADR-060 Decision 3 の「`Cmd/Ctrl+S` で即時同期を開始する」と、ADR-075 の「Ctrl+S / Cmd+S ショートカットでも同じ経路」のうち GitHub への送信の部分は、この ADR で置き換える。整形はショートカットでも続ける。
- Ctrl+S の後に整形で本文が変わると、それも未同期の変更になり、自動保存の対象になる。
- すぐコミットしたいときは、保存ボタンか保存の状態のボタンを押す。
