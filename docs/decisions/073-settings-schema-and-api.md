# ADR-073: 設定スキーマと設定API（専用ブランチへの条件付き保存）

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-045](045-history-and-settings.md)はPCとスマートフォンでCMSの設定を同期すると決め、[ADR-066](066-settings-storage.md)は保存先を専用ブランチ `cms/settings` の1つのJSONファイルとし、同期する範囲を画像・動画の変換設定（[ADR-041](041-media-storage-and-conversion.md)）とtextlintの設定（[ADR-044](044-lint-and-link-title.md)）だけにし、設定画面は自動保存ではなく「保存」ボタンで保存し、保存時に画面を開いたときのリビジョンを検証し、ほかの端末で先に変わっていたら保存せず違う項目を表示して利用者に選んでもらうこと、設定を変えられるのはWeb UIだけでCLIは読み取りだけを行うこと、資格情報を設定に含めないことを決めた。

[ADR-066](066-settings-storage.md)は、JSONの形式、設定の許容値、設定を取得できないときのWeb UIの動作をPhase 4の実装で決めて検証するとし、専用ブランチへの保存は実際のGitHubで確かめていないと記録した。このADRはその未決事項を具体化し、PR 1（設定スキーマ、GitHub専用ブランチへの条件付き読み書きストア、モックストア、`GET /api/settings`と`PUT /api/settings`のAPI、単体・HTTP・認証境界テスト）の実装範囲と、PR 2（Web UIの設定画面と`convertImageFile`への反映）の範囲を分けて記録する。

前提と制約は次のとおりである。

- 記事の保存には、GitHubのrefを条件付きで更新する仕組みがある（[ADR-059](059-github-article-store.md)）。設定の保存にも同じ仕組みを使い、リビジョンはブランチ先頭のOIDとする。未作成のときは`null`とする。
- `main`へのpushはサイトの再ビルドを動かすため、設定は`main`に入れない（[ADR-066](066-settings-storage.md)）。
- 新規依存は追加せず、追加固定費0円を維持する（[ADR-056](056-zero-cost-configuration.md)）。
- 設定の初期値は[ADR-041](041-media-storage-and-conversion.md)の表に従う。画像の大きさの扱いは[ADR-070](070-browser-image-upload-ui.md)で置き換え、`allowLargerOutput`の初期値は`true`とする。

## Decision

### 設定スキーマ

- `packages/api-contract/src/settings.ts`に設定スキーマを置き、`schemas.ts`から再exportする。`SETTINGS_SCHEMA_VERSION = 1`、`SETTINGS_BRANCH_REF = "refs/heads/cms/settings"`、`SETTINGS_FILE_PATH = "settings.json"`とする。
- `cmsSettingsSchema`（Zod）は次の形とする。資格情報フィールドは含めない。
  - `schemaVersion`: `z.literal(1)`。未対応バージョンは互換性エラーとして拒否する（[ADR-047](047-cli-design.md) / [ADR-066](066-settings-storage.md)）。
  - `image`: `format`は`z.literal("webp")`（初期値`"webp"`）、`quality`は整数1〜100（初期値75）、`maxLongEdgePx`は整数100〜4096（初期値1200）、`allowLargerOutput`は`z.boolean()`（初期値`true`）。
  - `video`: `format`は`z.literal("mp4")`（初期値`"mp4"`）、`videoBitrateKbps`は整数200〜20000（初期値2000）、`audioBitrateKbps`は整数16〜320（初期値32）、`maxEdgePx`は整数160〜3840（初期値1200）、`maxFps`は整数1〜120（初期値60）。
  - `textlint`: `rules`は`z.record(z.string(), z.union([z.boolean(), z.record(z.string(), z.unknown())]))`（初期値`{}`）。
- `DEFAULT_CMS_SETTINGS`定数と`defaultCmsSettings()`（ディープコピーを返す）を提供する。
- `settingsDocumentSchema`と`updateSettingsInputSchema`は`{ revision: z.string().nullable(), settings: cmsSettingsSchema }`とする。

### 保存先と読み書き

- 設定は`refs/heads/cms/settings`の`settings.json`に保存する。コミットメッセージは`Update CMS settings\n\nCMS-Actor: web`とする。
- 初回作成時はorphanコミットとして作る。親コミットはなく、ツリーは`main`の記事ファイルを混ぜず`settings.json`だけを持つ。そのため`NewCommit.parentOid`を`string | null`に拡張し、`null`のときはGitHub APIのツリー作成で`base_tree`なし、コミット作成で`parents: []`とする。既存の偽GitHubテストダブルも`parentOid: null`をサポートする。
- 2回目以降は前コミットを親とし、履歴が残る。
- `getSettings()`は次の順で処理する。`gateway.readRef("refs/heads/cms/settings")`を呼び、`null`（ブランチ未作成）なら`{ revision: null, settings: defaultCmsSettings() }`を返す。OIDがあれば`gateway.readFiles`で`settings.json`を読み、JSONパースと`cmsSettingsSchema`で検証する。JSON破損または`schemaVersion`不一致／スキーマ不正なら`422`（エラーコード`INVALID_SETTINGS`）で拒否し、黙って初期値で上書きさせない。正常なら`{ revision: oid, settings }`を返す。
- `updateSettings({ revision, settings })`は次の順で処理する。`cmsSettingsSchema`で入力を検証する（API層でも検証する）。`beforeOid`は`revision ?? ZERO_OID`（40文字の`"0"`）とする。`createCommit`で新コミットを作り、`gateway.updateRefs`で`beforeOid`条件付きに`refs/heads/cms/settings`を更新する。`GitHubError("rejected")`の場合は`getSettings()`で最新を読み直し、`409 Conflict`（エラーコード`REVISION_CONFLICT`、`details: { latest: { revision, settings } }`）を返す。最新が壊れている等で読めない場合も409を返す。成功時は`{ revision: afterOid, settings }`を返す。
- モックストアも同じ契約をインメモリで実装する。`revision`の不⼀致は409とし、`details.latest`に最新の`revision`と`settings`を入れる。

### API契約と認証境界

- `GET /api/settings`は`authenticate`・`enforceOrigin`・`requireActor(["web", "cli"])`を通し、`200 { data: { revision, settings } }`を返す。CLIは読み取り可能である（[ADR-066](066-settings-storage.md)）。
- `PUT /api/settings`は`authenticate`・`enforceOrigin`・`requireActor(["web"])`を通し、`zValidator("json", updateSettingsInputSchema)`で検証してから`200 { data: { revision, settings } }`を返す。変更はWeb限定とし、CLIは403である。
- エラーコード`INVALID_SETTINGS`を`errors.ts`に追加する。

### 取得失敗時のWeb UI方針

- PR 1ではAPI層までを実装する。PR 2のWeb UIは、`getSettings`が`422 INVALID_SETTINGS`などを取得できないときに、初期値で黙って上書きせず、理由を表示して保存を止める方針とする。競合時（409で`details.latest`が返る場合）は、[ADR-066](066-settings-storage.md)のとおり違う項目を表示し、「最新の設定を使う」か「自分の設定で上書きする」を利用者に選んでもらう。上書きするときも表示した最新のリビジョンを検証する。詳細な画面動作はPR 2で実装し、DOMテストと実ブラウザ確認で検証する。

### 範囲

- PR 1は設定スキーマ、GitHubストア、モックストア、設定API、単体・HTTP・認証境界テストとこのADRまでとし、Web UI（設定画面）と`convertImageFile`への反映は作らない。
- PR 2では設定画面のUIと`convertImageFile`への設定反映を実装する。

## Alternatives Considered

- **`main`にコミットする**：設定を変えるたびにサイトの再ビルドが動く。専用ブランチに分けることで避ける（[ADR-066](066-settings-storage.md)）。
- **親を`main`にして`settings.json`を足す**：ツリーに記事ファイルが混ざり、設定ブランチの履歴が`main`の履歴と混ざる。orphanコミットなら`settings.json`だけを持ち、履歴も独立する。
- **壊れた設定を読んだら初期値を返して上書き可能にする**：壊れた理由に気付かないまま保存し、設定を失うおそれがある。`422 INVALID_SETTINGS`で拒否し、直すかブランチを消して初期値に戻す判断を利用者に残す。
- **競合時に黙って後から保存した設定で上書きする**：ほかの端末での変更が消える。409で`details.latest`を返し、利用者に選んでもらう（[ADR-066](066-settings-storage.md)）。
- **CLIにも変更を許可する**：[ADR-047](047-cli-design.md)のCLIの最小機能の範囲を超える。読み取りだけを許可する。

## Consequences

- **PR 1の実装と検証の範囲**：設定スキーマ（`settings.json`形式・許容値・初期値）、GitHub専用ブランチへの条件付き読み書き、モックストア、`GET /api/settings`（Web・CLI）と`PUT /api/settings`（Web限定・リビジョン検証・409時最新設定返却）、単体・HTTP・認証境界テストを実装した。ブランチ未作成時の`revision: null`＋初期値、初回PUTでのorphanコミット作成と`main`への影響なし、2回目以降の親コミット継承、古いリビジョンや並行初回作成での409と`details.latest`、壊れたJSONや未知`schemaVersion`での422を確認した。
- **未検証のまま残ること**：実GitHubでのorphanコミット作成・条件付きref更新の通し確認、orphanツリー作成時の`base_tree`なし・`parents: []`の実APIでの確認は未検証である。PR 2のWeb UI設定画面、`convertImageFile`への反映、取得失敗時の画面動作と実ブラウザでの保存・競合選択も未検証であり、後続のPRで扱う。
- **設定の変更履歴がGitに残る**：保存にはGitHubへの書き込みが要り、数秒かかる見込みである（[ADR-066](066-settings-storage.md)）。
- **保存先を本番に切り替えるときの設定**：本番の`portfolio-content`に切り替えると、テスト用リポジトリの設定は引き継がれない。必要なら設定し直す（[ADR-066](066-settings-storage.md)）。
