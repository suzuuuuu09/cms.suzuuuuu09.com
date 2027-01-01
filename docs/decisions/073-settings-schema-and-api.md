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

### PR 2の設定画面と画像変換への反映

- 開き方：編集画面（`edit`）のヘッダーで、テーマ切り替え（`ThemeToggle`）の隣に歯車ボタン（lucide-reactの`Settings`アイコン、`aria-label="設定"`）を置く。RPCクライアントがあるときだけ表示し、押すと設定ダイアログ（`settings-dialog.tsx`、`<dialog>`）を開く。
- 編集範囲：画像だけとする。`quality`（整数1〜100）、`maxLongEdgePx`（整数100〜4096）、`allowLargerOutput`（チェックボックス「元より大きくなっても変換後を送る」）を編集する。`format`は`webp`固定で表示しない。動画とtextlintの設定は画面に出さず、保存時は読み込んだ値をそのまま送る（`{ ...loaded.settings, image: form }`）。
- `allowLargerOutput=false`の意味：元が`image/webp`で変換後のblobが元ファイルより大きいときだけ、元ファイルをそのまま送る（長辺上限を超えていてもよい）。元を送る場合もアップロードサイズの上限（10 MB）を検証する。WebP以外は従来どおり変換後を送る。`allowLargerOutput=true`（初期値）は[ADR-070](070-browser-image-upload-ui.md)の挙動と同一である。
- 取得失敗時の変換フォールバック：編集画面はクライアントが用意できたら`GET /api/settings`を1回取得し、状態を保持する。読み込み済み（ready）のときだけその画像設定をエディターへ渡し、読み込み中・取得失敗のときは渡さない。渡されないときは初期値（品質75・長辺1200px・`allowLargerOutput=true`）で変換する。設定ダイアログで保存・最新採用されたらこの状態を更新し、以後の変換に反映する。キュー処理はリファレンス経由で最新の画像設定を読むため、古い値を掴まない。
- ダイアログの取得・保存：開くたびに`GET /api/settings`を取り直し、取得結果は親（編集画面）へも通知する。取得失敗（`422 INVALID_SETTINGS`やネットワークエラー）のときは理由を`role="alert"`で表示し、「再読込」ボタンを出し、「保存」を無効化する。初期値で黙って上書きしない。「初期値に戻す」はフォームを`DEFAULT_CMS_SETTINGS.image`にするだけで保存しない。「保存」は`cmsSettingsSchema`で検証し（範囲外ならフィールド横にエラーを表示して送らない）、`PUT { revision: 読み込んだrevision, settings }`を送る。成功したら親へ通知し保存済みを表示する。保存中はボタンを無効化する。
- 競合時（`409 REVISION_CONFLICT`）：`details.latest`（`{ revision, settings }`）を使い、画像の各項目で値が違うものを「項目名: 最新 X / 自分 Y」で一覧表示し、「最新の設定を使う」と「自分の設定で上書きする」の2ボタンを出す。「最新の設定を使う」は最新をフォームと親の状態に採用するだけで保存しない。「自分の設定で上書きする」は最新の設定に自分の画像設定だけを重ねて`PUT { revision: latest.revision, settings }`を送り（画面に出ない動画・textlintはほかの端末の最新値を保ち、黙って戻さない）、これも409なら再び同じ競合表示をする。その他のエラーはメッセージを表示する。

## Alternatives Considered

- **`main`にコミットする**：設定を変えるたびにサイトの再ビルドが動く。専用ブランチに分けることで避ける（[ADR-066](066-settings-storage.md)）。
- **親を`main`にして`settings.json`を足す**：ツリーに記事ファイルが混ざり、設定ブランチの履歴が`main`の履歴と混ざる。orphanコミットなら`settings.json`だけを持ち、履歴も独立する。
- **壊れた設定を読んだら初期値を返して上書き可能にする**：壊れた理由に気付かないまま保存し、設定を失うおそれがある。`422 INVALID_SETTINGS`で拒否し、直すかブランチを消して初期値に戻す判断を利用者に残す。
- **競合時に黙って後から保存した設定で上書きする**：ほかの端末での変更が消える。409で`details.latest`を返し、利用者に選んでもらう（[ADR-066](066-settings-storage.md)）。
- **CLIにも変更を許可する**：[ADR-047](047-cli-design.md)のCLIの最小機能の範囲を超える。読み取りだけを許可する。

## Consequences

- **PR 1の実装と検証の範囲**：設定スキーマ（`settings.json`形式・許容値・初期値）、GitHub専用ブランチへの条件付き読み書き、モックストア、`GET /api/settings`（Web・CLI）と`PUT /api/settings`（Web限定・リビジョン検証・409時最新設定返却）、単体・HTTP・認証境界テストを実装した。ブランチ未作成時の`revision: null`＋初期値、初回PUTでのorphanコミット作成と`main`への影響なし、2回目以降の親コミット継承、古いリビジョンや並行初回作成での409と`details.latest`、壊れたJSONや未知`schemaVersion`での422を確認した。
- **未検証のまま残ること**：`cms/settings`ブランチのツリーが`settings.json`だけであること（orphanであること）は、GitHub上で確認していない。取得失敗（`422 INVALID_SETTINGS`）時の画面動作、`allowLargerOutput=false`の実ブラウザでの挙動、CLIからの`GET /api/settings`も未確認である。
- **PR 2の実装と検証の範囲（追記）**：設定画面UI（編集画面ヘッダーの歯車ボタンから開くダイアログ。画像設定だけを編集し、取得失敗時は保存を止めて再読込でき、範囲外は送らず、初期値に戻す操作と409競合時の差分表示・「最新の設定を使う」・「自分の設定で上書きする」を備える）と、`convertImageFile`への設定反映（品質・長辺上限・`allowLargerOutput`）を実装し、DOMテスト済みである。本番 `https://cms.suzuuuuu09.com/edit` での設定の保存（実GitHubの`refs/heads/cms/settings`への保存）、保存した画像設定（画質・長辺）のアップロード時の画像変換への反映、2端末での競合（409）時の差分表示と「最新の設定を使う」「自分の設定で上書きする」の選択は確認済みである（2026-12-10、追記参照）。
- **設定の変更履歴がGitに残る**：保存にはGitHubへの書き込みが要り、数秒かかる見込みである（[ADR-066](066-settings-storage.md)）。
- **保存先を本番に切り替えるときの設定**：本番の`portfolio-content`に切り替えると、テスト用リポジトリの設定は引き継がれない。必要なら設定し直す（[ADR-066](066-settings-storage.md)）。

### 追記（2026-12-10）：本番での確認

本番 `https://cms.suzuuuuu09.com/edit` で、次を確認済みである。

- 設定ダイアログからの設定の保存（実GitHubの`refs/heads/cms/settings`への保存）が成功した。
- 保存した画像設定（画質・長辺）がアップロード時の画像変換に反映された。
- 2端末での競合（409）で違う項目が表示され、「最新の設定を使う」「自分の設定で上書きする」の選択が問題なく動いた。

### 追記（2026-12-10）：設定画面の編集範囲を画像と動画にした

設定画面の編集範囲を画像と動画にした。動画は`videoBitrateKbps`（整数200〜20000）、`audioBitrateKbps`（整数16〜320）、`maxEdgePx`（整数160〜3840）、`maxFps`（整数1〜120）を編集し、`format`は`mp4`固定で表示しない。保存時は`{ ...loaded.settings, image: imageForm, video: videoForm }`とし、画面に出ないtextlintは読み込んだ値をそのまま送る。競合時（409）の差分一覧には動画の各項目も含め（「項目名: 最新 X / 自分 Y」）、「自分の設定で上書きする」は最新の設定に自分の画像・動画の設定を重ねて送り、textlintはほかの端末の最新値を保つ。「初期値に戻す」は画像に加えて動画も`DEFAULT_CMS_SETTINGS.video`をフォームに反映するだけで、保存はしない。

動画の設定画面はDOMテストまで実装したが、実ブラウザでは未検証である。保存した動画設定を実際の動画変換に反映すること（動画変換）は後続のPRで扱い、この追記の範囲には含めない。

### 追記（2026-12-10）：設定画面でtextlintのルールを変えられるようにした（R-27）

設定画面にtextlintの欄を追加し、`settings.textlint.rules`（初期設定への上書き）をJSONのテキストエリアで編集できるようにした。初期設定（`apps/cms/textlint/textlintrc.json`の`rules`）は同じ欄の`<details>`に読み取り専用で表示し、空の`{}`は初期設定のままを表す。保存前に、JSONとして読めること、`z.record(z.string(), z.union([z.boolean(), z.record(z.string(), z.unknown())]))`に合うこと、トップレベルのキーが初期設定の`rules`のキー（プリセット名を含む）のどれかであることを確認し、違反はフィールドのエラーとして表示して保存しない。バンドルにない任意のルールは追加できない（[ADR-044](044-lint-and-link-title.md)）。

上書きの重ね方は、生成ワーカーの`assignConfig`（`@textlint/script-compiler` 0.18.5の`lib/CodeGenerator/worker-codegen.js`の生成テンプレート、および`patches/@textlint__script-compiler@0.18.5.patch`）と`@textlint/config-partial-parser`の`parseRules`で確認した。指定したルール（プリセット内のサブルールは正規化された名前で言う）の`options`は初期値のオプションと深くマージされず、丸ごと置き換わる（`{ ...rule, ...override }`で`override.options`が前面に出る）。プリセットのオブジェクトで一部のサブルールだけを指定した場合は、指定しなかったサブルールは初期値のままである。プリセット名への`true`/`false`指定は配下の全サブルールに適用される（patchで照合を直した箇所。2027-01-01からは、送る前に展開する。[ADR-078](078-browser-textlint.md)の追記を参照）。欄の説明文にもこの事実を書く。

保存・409競合時の差分表示（「textlintのルール: 最新 … / 自分 …」の1行、JSONはコンパクトに表示）・「自分の設定で上書きする」・「初期値に戻す」にもtextlintを含めた。上書き時は自分の画像・動画・textlintを最新の上に重ねる。「初期値に戻す」はtextlintを`{}`にするだけで保存はしない。保存した設定は、編集画面の状態更新を通じて開いているエディターに反映される。中身が変わっていれば、本文を編集しなくても校正し直す（[ADR-078](078-browser-textlint.md)）。エディターは校正のたびに最新の同期ルールを読み、変わっていたらワーカーを作り直して重ね直す。既存のDOMテスト「recreates the worker when synced rules change, including back to empty」で確認済みである。

この追記の範囲はDOMテストまでで、実ブラウザでは未検証である。

### 追記（2026-12-10）：textlintの許可リストを共有スキーマで強制し、2階層目も検証するようにした（PR #64のレビュー指摘P2への対応）

初期設定の`textlintrc.json`を`apps/cms/textlint/`から`packages/api-contract/src/textlint/`へ移し、共有スキーマ（`cmsSettingsSchema`）、Webの設定画面、ワーカー生成（Viteプラグインの`--textlintrc`）が同じファイルを参照するようにした。設定画面だけが許可リストを検証していたときは、`PUT /api/settings`を直接呼べばバンドルにないルールを保存できていたためである。

`cmsSettingsSchema`の`textlint.rules`（`textlintRulesSchema`）に`superRefine`の検証を加えた。トップレベルのキーは初期設定の`rules`のキーだけとし、プリセットのオブジェクトの中のサブルール名はインストールされているプリセット（`textlint-rule-preset-*`の`rules`のキー）から生成した`packages/api-contract/src/textlint/textlint-presets.json`にあるものだけに限定し、サブルールの値は`true`/`false`またはオプションのオブジェクトだけを許す。初期設定にあるオプションについては、型が初期値と同じこと（数値なら数値、文字列なら文字列、真偽値なら真偽値、文字列の配列なら文字列の配列、オブジェクトならオブジェクト）だけを検証する。初期設定にないオプションの型は、ルールごとのスキーマがないため検証しない。これがこの検証の限界である。サブルール名の一覧は`scripts/generate-textlint-presets.mjs`（`pnpm generate:textlint-presets`）で生成し、`apps/cms`のテストでインストールされているプリセットと一致することを確かめる。プリセットの依存を更新してサブルールが変わったときは、このテストが失敗するので、スクリプトを再実行して一覧を更新する。

このため、バンドルにないルールを含む`PUT /api/settings`は400で拒否される。サーバーにすでに保存されている設定に未知のキーが含まれると`getSettings`の検証で422（`INVALID_SETTINGS`）になり、設定画面は既存の扱いどおり理由を表示して「再読込」を出し、保存を止める（初期値では上書きしない）。設定画面のフィールドエラーは、共有スキーマのissue（違反の種別を表す`params`）から組み立てる。

409の競合表示中に入力が不正（編集中のJSONや無効な上書き）な場合は、差分行を「textlintのルール: 入力が不正なため比較できません」の1行とし、「設定に違いはありません」とは表示しない。
