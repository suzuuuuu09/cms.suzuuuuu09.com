# 調査：GitHub GraphQL `updateRefs` による条件付き・複数refの原子的更新

- 調査日：2026-12-06
- 目的：Phase 3 前の PoC（[ADR-039](../decisions/039-draft-sync-and-conflicts.md)）の設計材料。関連：[ADR-040](../decisions/040-publication-and-references.md)、[ADR-045](../decisions/045-history-and-settings.md)、[ADR-047](../decisions/047-cli-design.md)、[未決事項](../open-questions.md) V-03・V-04・V-10。
- 位置づけ：調査メモ。設計判断ではない。ここに書いた方式案は PoC で成立を確認するまで確定扱いにしない。
- 「確認済み（出典あり）」は公式資料の記述の確認である。実動作は 2026-12-06 に PoC で確かめ、末尾の「PoC 結果」に記録した。

## 出典

| 記号 | 資料 | URL |
| --- | --- | --- |
| S1 | GitHub GraphQL 公開スキーマ（github.com 版、2026-12-06 取得） | https://docs.github.com/public/fpt/schema.docs.graphql |
| S2 | GraphQL リファレンス：Git カテゴリ（S1 から生成されるページ） | https://docs.github.com/en/graphql/reference/git |
| S3 | Rate limits and query limits for the GraphQL API | https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api |
| S4 | Rate limits for the REST API | https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api |
| S5 | Choosing permissions for a GitHub App | https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app |
| S6 | Authenticating as a GitHub App installation | https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation |
| S7 | Permissions required for GitHub Apps（REST） | https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps |
| S8 | Available rules for rulesets | https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets |
| S9 | REST API endpoints for Git references | https://docs.github.com/en/rest/git/refs |
| S10 | REST API endpoints for Git commits | https://docs.github.com/en/rest/git/commits |

S1 は `updateRefs` 定義付近（取得時点で 30462–30497 行目、`UpdateRefsInput`・`RefUpdate`・`UpdateRefsPayload`）を参照した。スキーマは随時更新されるため、行番号は目安にとどめる。

## 確認済み（出典あり）

### 1. `updateRefs` の入力と意味

S1 の定義（要約ではなく原文の要点）：

```graphql
updateRefs(input: UpdateRefsInput!): UpdateRefsPayload

input UpdateRefsInput {
  clientMutationId: String
  refUpdates: [RefUpdate!]!
  repositoryId: ID!          # Repository の Node ID
}

input RefUpdate {
  afterOid: GitObjectID!     # 更新後の値
  beforeOid: GitObjectID     # 更新前に指していなければならない値（任意）
  force: Boolean = false     # non fast-forward 更新を許可するか
  name: GitRefname!          # 完全修飾名。例 `refs/heads/branch-name`
}

type UpdateRefsPayload {
  clientMutationId: String   # 更新後の ref 値は返らない
}
```

mutation の説明文（S1・S2）に記載されている事項：

- 1 リポジトリ内で複数の ref を作成・更新・削除する（"Creates, updates and/or deletes multiple refs in a repository"）。
- `beforeOid` は「更新を行う前に ref がその値を指していること」を要求する。
- `beforeOid` に `0000000000000000000000000000000000000000`（以下 zero OID）を指定すると「ref が存在しないこと」を検証できる。
- `afterOid` に zero OID を指定すると ref を削除できる。
- `force: true` で、その ref の non fast-forward 更新が許可される。

ここから読み取れる ref 操作の表し方（PoC で実動作を確認する）：

| 操作 | `beforeOid` | `afterOid` |
| --- | --- | --- |
| 作成（未存在を条件） | zero OID | 新しいコミット SHA |
| 条件付き更新 | 現在の SHA | 新しいコミット SHA |
| 条件付き削除 | 現在の SHA | zero OID |
| 無条件更新 | 省略 | 新しいコミット SHA |

`beforeOid` は省略可能で、省略時は事前条件がない（S1 の型で `GitObjectID` が非必須）。本 CMS の用途では常に指定する必要がある。

補足：取得時点の github.com 版スキーマでは `updateRefs` に `@preview` ディレクティブは付いていない（S1）。

### 2. 原子性の保証範囲

S1・S2 の説明文：「All updates are performed atomically, meaning that if one of them is rejected, no other ref will be modified.」

確認できた範囲：

- 1 回の `updateRefs` に含めた ref 更新のうち 1 件でも拒否されれば、他の ref は変更されない。
- 対象は単一リポジトリ（入力が `repositoryId` 1 つ）。

公式資料に記載がなく、確認できなかった事項は後述の「PoC で確かめること」に回す（エラー応答の形式、どの ref が拒否されたかの識別方法、ルールセット違反も「拒否」に含まれるか、など）。

### 3. GitHub App の権限と installation token

- installation access token は GraphQL API でも使える（S6：「The access token will work with both the GraphQL API and the REST API.」）。有効期限は 1 時間（S6）。
- GraphQL の mutation ごとの必要権限は公式に一覧化されていない。S5・S6 は「GraphQL では必要な権限を持つかアプリで試験すること」とし、権限不足時は `401` を返すと記載している（S5）。
- 参考として REST の対応エンドポイントの必要権限（S7）：
  - `POST /repos/{owner}/{repo}/git/refs`・`PATCH .../git/refs/{ref}`：Contents write。加えて "Workflows" 権限の表にも同じエンドポイントが「Additional permissions ✓」付きで載っている。
  - `DELETE .../git/refs/{ref}`：Contents write。
  - `POST .../git/blobs`・`git/trees`・`git/commits`：Contents write。
- S5：Git アクセスでは "Contents"、`.github/workflows` を変更する場合は "Workflows" を要求する、と記載されている。

ADR-038・ADR-017 の初期権限（Contents 読み書き＋Metadata 読み取り、Workflows なし）で `updateRefs` が通るかは、公式資料からは断定できない。

### 4. force 更新の禁止と non fast-forward の扱い

- `RefUpdate.force` の既定値は `false`。説明文は「`force: true` で non fast-forward 更新が許可される」と書いている（S1）。したがって `force` を省略または `false` にすれば non fast-forward 更新は許可されない、と読める。ただし拒否時の挙動（エラー形式・原子性による全件ロールバック）は資料に記載がない。
- リポジトリ側の防御として、ルールセットに次のルールがある（S8）：
  - Block force pushes：対象ブランチ・タグへの force push を防ぐ。既定で有効。
  - Restrict deletions：バイパス権限を持つ者だけが対象ブランチ・タグを削除できる。既定で有効。
  - Restrict creations / Restrict updates：パターンに一致する ref の作成・更新をバイパス権限保持者に限定する。
  - バイパス対象に GitHub App を指定できる（S8 冒頭）。
- ルールセットが `updateRefs` による ref 更新にも適用されるかは S8 に明記されていない。

### 5. レート制限（GraphQL のポイント計算）

S3 の記載：

- 一次制限：GitHub App installation（Enterprise Cloud 以外）は 1 時間あたり 5,000 ポイント。リポジトリ 20 超・ユーザー 20 超で加算、上限 12,500。
- ポイントの見積もり：各コネクションを満たすのに必要なリクエスト数の合計を 100 で割って丸める。1 回の呼び出しの最小値は 1 ポイント。
- 実際のコストは `rateLimit { cost }` か、レスポンスヘッダー `x-ratelimit-*` で確認できる。ヘッダーの利用が推奨されている。
- 二次制限：
  - 同時リクエスト 100 まで（REST と共有）。
  - GraphQL エンドポイントは 1 分あたり 2,000 ポイントまで。二次制限用の点数は、mutation なしのリクエストが 1、mutation を含むリクエストが 5。
  - CPU 時間：実時間 60 秒あたり 90 秒まで、うち GraphQL は 60 秒まで。
  - コンテンツ生成リクエストは原則 1 分 80 件・1 時間 500 件まで。Web UI・REST・GraphQL の操作を合算する。
- 「mutative なリクエストの間は 1 秒以上空け、同時実行を避ける」ことが推奨されている。
- 処理が 10 秒を超えるとタイムアウト（502/504）になり、次の 1 時間の一次制限から追加でポイントが差し引かれる。

REST の一次制限は別枠で、installation は 1 時間 5,000 リクエスト（S4）。

### 6. 関連 API（公開・自動保存で併用する候補）

- `updateRefs` は ref を既存オブジェクトに向けるだけで、コミットは作らない（入力が OID のみ、S1）。
- REST `POST /repos/{owner}/{repo}/git/commits` は `tree` と `parents` を指定してコミットオブジェクトを作る。ref は更新しない（S10）。単一親を指定すれば「最新 main を単一親とする」コミットを作れる。
- GraphQL `createCommitOnBranch`（S1）は `expectedHeadOid!`（必須）を条件にブランチへコミットを 1 件追加する。対象は単一のブランチで、他の ref と同時には更新できない。コミットは GitHub により署名される場合がある（S1 の説明文）。
- REST `POST .../git/refs` は「`refs` で始まり、スラッシュを 2 つ以上含む」名前でなければ拒否する（S9）。`updateRefs` の `name` に同じ制約があるかは記載がない。

## ADR との対応づけ（方式案）

### 公開（ADR-040）と履歴 ref（ADR-045）を 1 回の `updateRefs` で表す案

前提：記事の下書きブランチ `refs/heads/draft/...` の先端が `D`、main の先端が `M0`。

1. 事前準備（ref を変更しない）：REST の Git Database API で、`M0` の tree に対象ファイルの変更だけを適用した tree を作り、親を `M0` のみとするコミット `C` を作成する（S10）。この時点では `C` はどの ref からも参照されない。
   - 手順 2 が拒否されても `C` はどの ref からも参照されないまま残る。`C` の親は準備時点の `M0` なので、main が進んでいれば再利用できない。拒否されたら `C` は捨て、最新の main と下書きを取り直してから作り直す。main と下書きが準備時点から変わっていない（タイムアウト等で結果が不明だった）場合に限り、ref を再取得して確かめたうえで `C` を再送してよい。
   - 参照されないオブジェクトが GitHub 上でいつ消えるか、SHA 指定で引き続き取得できるかは公式資料で確認できていない（項目 20）。中身は対象下書きの内容と `M0` の組み合わせで、非公開リポジトリ内にとどまる。
2. 1 回の `updateRefs` で次の 3 件を送る：

| ref | `beforeOid` | `afterOid` | 意味 |
| --- | --- | --- | --- |
| `refs/heads/main` | `M0` | `C` | Squash 相当の公開。`C` の親は `M0` なので fast-forward |
| 履歴用 ref（命名は V-10 で未決定） | zero OID | `D` | 既存の履歴 ref を上書きしない（ADR-045） |
| `refs/heads/draft/...` | `D` | zero OID | 公開確定前に下書きが更新されていれば全体を拒否 |

スキーマ上の記述どおりに動けば、この 1 回で次の条件を同時に満たせる。

- main が公開準備後に進んでいたら公開しない（ADR-040 手順 3「他の変更を上書きしない」）。
- 下書きが公開準備後に更新されていたら公開しない（ADR-040 手順 3「公開確定前に対象下書きの更新を検知した場合は公開を中止」）。
- 履歴 ref の確保と下書き削除を同時に行い、途中失敗で「履歴なしで下書きだけ消える」状態を作らない（ADR-040 手順 5、ADR-045）。

#### この案の制約：OID 一致は下書きの世代を区別しない

`beforeOid` が確かめるのは「ref がその OID を指していること」だけである（S1）。公開準備の後に下書きが削除され、同じ名前・同じ OID で作り直された場合も条件は一致する。たとえば編集前の下書きは最新 main を指して作られる（ADR-039）ため、「公開→削除→同じ main から再作成」の直後は新旧の下書きが同じ OID になり得る。この場合、上の 3 件は新しいライフサイクルの下書きを旧ライフサイクルとして公開・削除してしまう。

対策の候補（どれを採るかは未決定。V-03・V-10 の ref 命名と併せて決める）：

- 履歴用 ref の名前にライフサイクル識別子を含める。同じ識別子の履歴 ref は zero OID 条件で二重作成が拒否されるため、旧世代の公開処理を 1 回に限定できる。ただし下書き ref 側の世代は区別できない。
- 下書きブランチの作成時に、`D` とは別の世代固有のコミットを置く（例：ライフサイクル識別子をトレーラーに持つ空コミット）。新旧の下書きの OID が必ず異なるので、`beforeOid` で世代を区別できる。
- API 側で記事ごとに世代番号を保持し、公開時に照合する。ref の更新とは原子的にならないため、単独では不十分。

PoC では、この取り違えが実際に起こる手順を再現し、採る対策で拒否されることを確認する（項目 19）。

#### その他の制約

`updateRefs` が保護できるのはリモートの ref だけである。IndexedDB 上の未同期変更（ADR-040 手順 5）は検出できないため、クライアント側の確認が別に要る。下書き削除を公開と同じ呼び出しに含めるか、公開＋履歴確保と削除の 2 回に分けるかは PoC 結果を見て決める。「公開対象 SHA と公開コミットの対応を記録する」（ADR-040）方法も別途決める（例：コミットメッセージのトレーラー。未検討）。

### 自動保存（ADR-039）

- 下書きブランチの作成：`updateRefs` で `beforeOid` に zero OID、`afterOid` に最新 main を指定すれば「未存在なら作成」になる。
- 保存ごとのコミット：
  - 案 A：REST で blob/tree/commit を作り、`updateRefs` で `beforeOid` 付き更新。書き込み系リクエストが 1 回の保存あたり最大 4 件。
  - 案 B：`createCommitOnBranch` の `expectedHeadOid` で条件付きコミット。書き込みは 1 件で済むが、単一ブランチに限られる。自動保存は単一 ref の更新なので、この制約は問題にならない。
- どちらの案でも、条件不一致の応答を受けたら最新リモートを取得して 3-way merge に進む（ADR-039）。

## レート消費量の見積もり

前提：installation 1 つ、リポジトリ 1 つ（一次制限 5,000 ポイント/時、S3）。Web UI と CLI は共通 API を経由するので同じ installation の枠を共有する。

### ポーリング（ADR-047：10 秒間隔を暫定目安）

記事一覧とエディターで共通化した確認クエリの例：

```graphql
query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    main: ref(qualifiedName: "refs/heads/main") { target { oid } }
    drafts: refs(refPrefix: "refs/heads/draft/", first: 100) {
      nodes { name target { oid } }
    }
  }
}
```

S3 の計算では、コネクション `refs` 1 つで必要リクエスト数は 1、100 で割った値は最小値 1 に切り上げられる。したがって 1 回 1 ポイントの見込み（実コストは PoC で `rateLimit { cost }` を確認）。下書きが 100 件を超えるとページングで回数が増える。

| 条件 | 1 時間の消費 | 5,000 に対する割合 |
| --- | --- | --- |
| 表示中のタブ 1 つ、10 秒間隔 | 360 | 7.2% |
| PC とスマホで同時に表示、10 秒間隔 | 720 | 14.4% |
| 同上＋変更時の本文取得（仮に 1 時間 60 回、1 回 1 ポイント） | 780 | 15.6% |

非表示タブでは停止する（ADR-047）ので、通常の利用ではこれより少ない。二次制限（GraphQL 2,000 点/分、非 mutation は 1 点）に対しては、タブ 2 つで 1 分あたり 12 点にとどまる。

### 自動保存（ADR-039：入力停止 30 秒後、継続入力中は最大 5 分間隔）

| 想定 | 保存回数/時 | 案 A の書き込み件数/時 | 案 B の書き込み件数/時 |
| --- | --- | --- | --- |
| 継続入力（5 分間隔） | 12 | 48 | 12 |
| 入力と 30 秒の停止を繰り返す最悪ケース | 120 | 480 | 120 |

案 A の最悪ケースは「コンテンツ生成 1 時間 500 件」（S3）に近い。Git Database API の POST と `updateRefs` がコンテンツ生成に数えられるかは公式資料に記載がない。数えられる場合、案 A では 2 記事を並行編集すると上限を超え得る。一次制限への影響は小さい（REST は別枠 5,000、GraphQL mutation の一次ポイントは最小 1 と推定）。

## PoC で確かめること（公式資料で確認できなかった項目）

権限・認証
1. Contents write ＋ Metadata read だけの installation token で `updateRefs` が成功するか。不足時の応答（S5 は `401` と記載）。
2. 移動先コミットと現在の ref の差分に `.github/workflows` が含まれるとき、Workflows 権限が要るか（S7 で REST の refs 作成・更新が Workflows 表にも載っているため）。古い main から作った下書きを履歴 ref として保持する場合に起こり得る。

原子性・条件
3. `beforeOid` 不一致・non fast-forward・ref 名不正のそれぞれで、全件が変更されないこと。
4. エラー応答の形式（`errors[].type`・`message`）と、どの ref が拒否されたかを識別できるか。HTTP ステータス。
5. `beforeOid` に zero OID を指定して既存 ref があった場合に拒否されるか。
6. zero OID による削除に `force: true` が要るか。
7. `afterOid` に存在しないオブジェクトやコミット以外のオブジェクトを指定した場合の扱い。
8. 1 回で更新できる ref 数の上限と、処理時間（10 秒のタイムアウト、S3）。
9. 成功応答は `clientMutationId` しか返さないため、成功後に ref の値を再取得して確認する必要があるか。タイムアウトなど結果不明時の再試行で二重実行にならないか（`beforeOid` が冪等性の代わりになるか）。

ref 名
10. `refs/heads/` 以外の名前空間（例：履歴用の独自 `refs/...`）を作成できるか。REST と同じ「`refs` で始まりスラッシュ 2 つ以上」の制約があるか。長さ制限と使用可能文字（V-03・V-10）。

保護設定
11. ルールセット（Block force pushes / Restrict deletions / Restrict updates）が `updateRefs` に適用されるか。違反時に全件拒否になるか。GitHub App をバイパス対象にした場合の挙動。
12. 対象リポジトリのプランで非公開リポジトリにルールセットを使えるか。有料プランが前提になる場合は、AGENTS.md の追加固定費 0 円方針に照らして利用者の判断が要る。

公開・デプロイ
13. `updateRefs` による main の更新で `push` イベントが発生し、既存の GitHub Actions → Workers Builds のデプロイが起動するか（ADR-040 手順 4 の前提）。
14. REST `git/commits` で作ったコミット `C` が「最新 main を単一親とする Squash 相当」として期待どおりの tree になるか。署名の有無。

レート
15. `updateRefs`・`createCommitOnBranch`・ポーリングクエリの一次ポイント実コスト（`x-ratelimit-used` の差分で測る）。
16. Git Database API の POST と GraphQL mutation がコンテンツ生成の二次制限（80/分・500/時）に数えられるか。公式には閾値以外の記載がないため、上限まで試すのではなく、消費の傾向を少数回で観察する方法にとどめる。

並行性
17. 2 つのクライアントが同じ `beforeOid` で同時に `updateRefs` を送ったとき、片方だけが成功するか（compare-and-swap として成立するか）。
18. 公開の `updateRefs` と自動保存の条件付き更新が競合したとき、どちらかが必ず拒否されるか。
19. 公開準備の後に下書きを削除し、同じ名前・同じ OID で作り直したとき、公開の `updateRefs` が通ってしまうこと（OID 一致だけでは世代を区別できないこと）を再現する。あわせて、採用候補の世代識別（前述）でこれが拒否されることを確認する。

オブジェクトの残留
20. `updateRefs` を拒否された後、参照されないコミット `C`（とその tree・blob）が GitHub 上でどう扱われるか。SHA 指定の REST 取得で読めるか、一定時間後に取得できなくなるか。公式に保持期間の記載がないため、取得可否を観察するだけにとどめる。

## PoC 手順の案

以下のうち【要承認】の手順は、外部サービスへの作成・書き込みや資格情報の発行を伴う。実施前に利用者の承認を得る。費用は発生しない想定だが、項目 12 の結果によってはプラン変更が論点になるため、その時点で改めて確認する。

1. 【要承認】PoC 専用の非公開テストリポジトリを作成する。`portfolio-content` は使わない。初期コミットとして main に数ファイルと `.github/workflows/` のダミー workflow を置く（項目 2・13 用）。
2. 【要承認】PoC 専用の GitHub App を登録し、テストリポジトリだけにインストールする。権限は ADR-038 と同じ Contents read/write ＋ Metadata read。Workflows は付けない。
3. 【要承認】App の秘密鍵を発行し、installation access token を取得する。鍵とトークンはリポジトリ・ログに含めない（AGENTS.md）。
4. 読み取り：`repository { id }` とポーリングクエリを実行し、`rateLimit { cost }` とヘッダーでコストを記録する（項目 15）。
5. 【要承認：書き込み】下書きブランチの作成（zero OID → main）、条件付き更新、`beforeOid` 不一致、non fast-forward（`force` 省略）、zero OID による削除を順に試す（項目 3–7、9）。
6. 【要承認：書き込み】公開シナリオ：REST で `C` を作成し、main 更新＋履歴 ref 作成＋下書き削除を 1 回で送る。成功ケースと、直前に下書きまたは main を進めた失敗ケースの両方を試し、全件が変更されないことを確認する。失敗ケースでは、残った `C` を SHA 指定で取得できるかを記録する。続けて、下書きを削除して同じ OID で作り直してから公開を送り、世代の取り違えが起こるか、世代識別の候補で拒否されるかを確かめる（項目 3、10、14、19、20）。
7. 【要承認：書き込み】同じ `beforeOid` で 2 つの `updateRefs` を並行送信する（項目 17・18）。
8. 【要承認：設定変更】ルールセットが利用可能なら、main に Block force pushes と Restrict deletions を設定し、手順 5–6 を再実行する（項目 11・12）。
9. 【要承認：書き込み】workflow ファイルを含む差分での ref 更新と、main 更新による Actions 起動を確認する（項目 2・13）。
10. 結果を記録し、方式が成立するかを判断する。成立する場合は ADR-039・040・045 に関わる新 ADR を起案し、成立しない場合は安全性を弱めずに代替方式を検討する（ADR-039）。
11. 【要承認】PoC 後、テスト用 App のアンインストールと鍵の失効、テストリポジトリの削除またはアーカイブを行う。

## PoC 結果（2026-12-06）

### 実施条件

- PoC 専用の非公開テストリポジトリと PoC 専用の GitHub App を使った。`portfolio-content` には触れていない。
- App の権限は Repository permissions の Contents: Read and write だけ（Metadata: Read-only は自動付与）。installation token の発行時にも `permissions: { contents: "write", metadata: "read" }` に絞った。
- スクリプトは `scripts/poc/update-refs.mjs`。秘密鍵は 1Password から `op run` で環境変数として渡した。ref の値は `updateRefs` の応答ではなく REST `GET /git/ref/...` で読み直して判定した。
- 同じスクリプトを 2 回実行し、2 回とも 11 件すべて期待どおりだった。レビューを受けて判定を厳しくした（拒否のケースでエラーが返ったことも確かめる、同時更新で成功した側の値が残ったことを確かめる、項目19 の前提を確かめる、ref の読み取り失敗を「ref がない」と扱わない）後の 3 回目も、12 件すべて期待どおりだった。作成した ref は実行の最後に削除した（テストリポジトリの main だけは進んだまま）。

### 合格基準の判定

| 基準 | 結果 | 確かめた操作 |
| --- | --- | --- |
| 1. 原子性 | 成立 | 2 件のうち 1 件の `beforeOid` 不一致で、もう 1 件も変わらない。main 更新・履歴 ref 作成・下書き削除の 3 件を 1 回で送り、直前に下書きを進めておくと 3 件とも変わらない |
| 2. 同じ呼び出しでの作成と削除 | 成立 | zero OID 条件で `refs/heads/draft/...` を作成できる。公開の 3 件の中で、`force` なしで下書きを削除できる（項目6） |
| 3. 最小権限 | 成立 | Contents write ＋ Metadata read のトークンで上記すべてが通る（項目1） |
| 4. `refs/heads/` の外 | 成立 | `refs/history/poc/<run>/<n>` を作成・削除でき、REST で読める（項目10の一部） |

ADR-039 が競合制御の第一候補とした「`updateRefs` と `beforeOid` による条件付き・複数 ref の原子的更新」は、合格基準の範囲で成立した。

### ほかに分かったこと

- **条件不一致の拒否は、エラーの種類で区別できない（項目4）。** `beforeOid` 不一致と、zero OID 条件での既存 ref への作成（項目5）は、どちらも HTTP 200 で `errors[0]` に `type` がなく、`message` が「Something went wrong while executing your query ...」という汎用文言だった。GitHub 側の内部エラーと同じ形なので、応答だけでは「競合」と「障害」を見分けられない。どの ref が拒否されたかも分からない。non fast-forward だけは `type: "UNPROCESSABLE"`、`message: "rejecting non-fast forward update"` が返った。
  - 設計への影響：`updateRefs` がエラーを返したら、対象の ref を読み直して、期待した値かどうかで成否を判定する必要がある。エラー文言で分岐しない。
- **同時更新は compare-and-swap として働く（項目17）。** 同じ `beforeOid` で 2 件を同時に送ると、1 件だけが成功し、もう 1 件は上と同じ汎用エラーになった。
- **OID の一致では下書きの世代を区別できない（項目19）。** 下書きを削除し、同じ名前・同じ OID で作り直すと、旧世代向けの「履歴 ref 作成＋下書き削除」がそのまま通り、新しい下書きが消えた。調査時に挙げた制約が実際に起こることを確かめた。世代識別の方式は V-03・V-10 の ref 命名と併せて決める。
- **レート消費（項目15の一部）。** 1 回目の実行で `x-ratelimit-used` は、最初の `updateRefs`（下書きの作成）の直後に 1、公開の成功ケースの `updateRefs` の直後に 13 だった。この 2 点の間の GraphQL 呼び出しは 12 回で、すべて `updateRefs`。`updateRefs` は 1 回あたりおおむね 1 ポイントと見られる。
- REST `POST /git/commits` で、main と同じ tree・単一親のコミットを作り、それを `afterOid` に使えた。

### まだ確かめていない項目

項目2（workflow を含む差分と Workflows 権限）、項目3 の ref 名不正、項目9（結果不明時の再送で二重に実行されないか）、項目7（不正なオブジェクト）、項目8 の上限（106 件は 1 回で通った）、項目10 の残り（名前の長さの正確な上限。下記）、項目11・12（ルールセット）、項目13・14（main 更新による Actions 起動、Squash 相当の tree）、項目16（コンテンツ生成の二次制限）、項目18（公開と自動保存の競合）、項目20（参照されないコミットの残留）。このうち項目13・11・12 は、公開（Phase 5）の実装前に確かめる。項目19 の対策と項目10 の使用可能文字は、下の 2 回目の PoC で確かめた。項目11・12・13 は、下の 3 回目の PoC で利用者のトークンにより確かめた。GitHub App のトークンでのルールセットの適用と Actions の起動、既定でないブランチでの Restrict deletions の適用は、まだ確かめていない。


## PoC 結果（2026-12-06、2 回目：ライフサイクルと履歴 ref）

### 実施条件

- 1 回目と同じテストリポジトリ・GitHub App・権限で、`scripts/poc/lifecycle-and-history-refs.mjs` を実行した。main は動かしていない。
- ref 名とライフサイクルIDは、API が使う `apps/cms/src/server/github/ref-names.ts` をそのまま読み込んで作った。
- 4 回実行した。1 回目と 2 回目は、後述の GraphQL の制約でスクリプトの読み取りが失敗した。読み取りを REST に替えた 3 回目で、判定を置いた 11 件すべてが期待どおりだった。作成した ref は 3 回目の最後に、前の 2 回の残りも含めてすべて削除した。レビューを受けて、後片付けをその実行で作成を送った ref だけに絞り、後片付けの失敗を終了コードに反映し、GraphQL での下書き ref の読み取りを削除前に確かめるよう直した 4 回目も、11 件すべてが期待どおりで、作成した ref はすべて削除できた。

### 結果

| 確かめたこと | 結果 |
| --- | --- |
| 項目19 の対策（ADR-055） | 成立。同じ main から続けて下書きを作り直しても、ライフサイクルを開く空のコミットの OID は前と異なった。旧ライフサイクル向けの自動保存と、旧ライフサイクル向けの閉じる操作（履歴 ref の作成＋下書きの削除）は、どちらも拒否され、新しい下書きは残った |
| ライフサイクルを閉じる操作 | 成立。履歴 ref の作成と下書きの削除を 1 回の `updateRefs` で行えた。既存の履歴 ref と同じ名前で作成を送ると、同じ呼び出しの下書きの削除ごと拒否され、履歴 ref は上書きされなかった |
| 復元 | 成立。履歴 ref のコミットから記事ファイルの blob を取り、今の下書きの木のその 1 ファイルだけを差し替えたコミットで下書きを進められた。ほかのファイルは今の下書きのまま残った |
| 履歴の一覧（ADR-055 の一覧取得。上の項目3 とは別） | REST `GET /git/matching-refs/history/<変換した記事ID>/` が 105 件を 1 回の応答で返した。`Link` ヘッダーはなく、名前の順に並んでいた。名前はライフサイクルIDなので、秒単位で開始順になる（同じ秒に始まったものどうしの順序は保証されない）。件数の上限とページングの有無は確かめていない。接頭辞を延ばした別の記事（`…many.md2`）の ref は含まれなかった |
| 使用可能文字（項目10） | 日本語と空白（`%20`）、`%XX` に置き換えた記号、先頭のドットと `@{` を含む記事IDの ref を作成し、同じ名前で読み直せた。NFC と NFD で見た目が同じ記事IDは、別々の ref になった |
| 1 回で更新できる ref 数（項目8） | 106 件の作成を 1 回の `updateRefs` で送り、通った。上限は確かめていない |

### ほかに分かったこと

- **GraphQL では `refs/history/` の ref が見えない。** `repository.ref(qualifiedName:)` は `refs/history/...` に対して null を返し、`repository.refs(refPrefix: "refs/history/...")` は 0 件を返した。同じ ref は REST の `GET /git/ref/...` と `GET /git/matching-refs/...` で読めた。`refs/heads/` の ref は、削除前の下書きで確かめたところ GraphQL でも読めた。ADR-055 は、履歴一覧を GraphQL の `refs` で全ページ取得する前提だったので、REST で取得する方式に改める（[ADR-057](../decisions/057-history-refs-over-rest.md)）。
- **ref 名の長さには、git より厳しい上限がある。** ASCII だけの下書き ref は、名前全体が 242 バイトなら通り、262 バイト以上は `type: "UNPROCESSABLE"`（"Can not update references"）で拒否された。一方、日本語を含む下書き ref は名前全体が 271 バイト（ファイル名の要素は 249 バイト）でも通り、ファイル名の要素が 252 バイトのものは汎用エラーで拒否された。文字数とバイト数の両方に別々の上限があるように見えるが、正確な値は確かめていない。既存の記事IDで最長の履歴 ref 名は 131 バイト、新規の slug の上限（120 文字）でも 168 バイトで、通ることを確かめた 242 バイトに収まる。この範囲を単体テストで確かめる。

## PoC 結果（2026-12-10、3 回目：ルールセットと Actions の起動）

### 実施条件

- 1 回目と同じ非公開のテストリポジトリで行った。`portfolio-content` には触れていない。
- 手元の `op` がサインインしていなかったため、PoC 用の GitHub App ではなく、利用者の `gh` のトークンで `updateRefs` と REST を呼んだ。App のトークンで起動するかは、下の公式資料で補った。
- main に、ルールセット（対象は既定のブランチ、ルールは Block force pushes と Restrict deletions、バイパスなし）を設定した。
- main に、`push` で `echo` だけを実行する workflow（`.github/workflows/poc-push.yml`）を置いた。
- ルールセットと workflow は、Phase 5 の結合テストで本番に近い条件を保つため、テストリポジトリに残した。テストリポジトリの main への push のたびに、Actions が数秒だけ動く。非公開リポジトリなので、Free の無料枠の分数を消費する。

### 結果

| 確かめたこと | 結果 |
| --- | --- |
| 非公開リポジトリでのルールセット（項目12） | 個人の Free プランで、非公開のテストリポジトリにルールセットを作成でき、下の操作で実際に適用された。有料プランは不要だった |
| ルールセットの `updateRefs` への適用（項目11） | 適用された。`force: true` で main を祖先にないコミットへ動かすと、`type: "UNPROCESSABLE"`、`message: "Branch 'refs/heads/main' is protected: Cannot force-push to this branch."` で拒否された。REST の `PATCH /git/refs`（`force: true`）も `422`「Repository rule violations found」で拒否された |
| 違反時の原子性（項目11） | 全件拒否された。履歴 ref の作成と、違反する main の強制更新を 1 回で送ると、履歴 ref も作成されなかった |
| main の削除 | `type: "UNPROCESSABLE"`、`message: "Cannot delete the default branch"` で拒否された（既定のブランチなので、ルールセットとは別の理由でも拒否される） |
| main の fast-forward 更新（ADR-040 手順3） | 通った。最新の main を単一の親とするコミットを REST `POST /git/commits` で作り、`beforeOid` を main にした `updateRefs` で main を進められた |
| main 更新による Actions の起動（項目13） | 起動した。`updateRefs` で進めた main のコミットに対して、`event: push` の workflow が実行され、成功した |

### ほかに分かったこと

- **ルールセット違反は、条件不一致と区別できる。** 違反の拒否は `type: "UNPROCESSABLE"` と具体的な `message` を返した。1 回目で確かめた条件不一致（`type` なし、汎用文言）とは形が違う。ただし、公開の処理は 1 回目の結論どおり、エラーの形で分岐せず、ref を読み直して成否を判定する。
- **App のトークンでの起動は、公式資料からの推論である。** GitHub は、`GITHUB_TOKEN` による push では workflow を起動しないとし、起動したい場合は「GitHub App installation access token または personal access token を `GITHUB_TOKEN` の代わりに使う」と案内している（[Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)、2026-12-10 確認）。CMS は App の installation token で main を更新するので、起動すると見込む。App のトークンでの実際の起動は、Phase 5 の結合テストで確かめる。2026-12-11 の公開の結合テストで、App のトークンによる公開・非公開化・削除の main 更新の 3 回とも、`push` の workflow が起動して成功したことを確かめた（実行者は App のボット）。
- `portfolio-content` は非公開で、2026-12-10 時点でルールセットはない。main への push で Workers Builds を呼ぶ workflow（`rebuild-portfolio.yml`）がある。本番にルールセットを設定するかは、Phase 6 で利用者が判断する。

## PoC 結果（2026-12-22、4 回目：値の変わらない ref 更新）

### 実施条件

- 1 回目と同じ非公開のテストリポジトリで、`scripts/poc/noop-ref-update.mjs` を実行した。`portfolio-content` には触れていない。
- PoC 用の GitHub App の秘密鍵を使えなかったため、利用者の `gh` のトークンで呼んだ。App のトークンでは確かめていない。
- main のルールセットは 3 回目に設定したもの。一時ブランチは終了後に消し、main が実行前と同じ OID であることを確かめた。

### 結果

| 確かめたこと | 結果 |
| --- | --- |
| main の値の変わらない更新（`beforeOid` = `afterOid` = 今の OID）と、下書き ref の作成を 1 回で送る | 成功した。main は変わらず、下書き ref ができた |
| main の `beforeOid` と `afterOid` に 1 つ前の OID を渡し、下書き ref の作成を 1 回で送る | 全件が拒否された。下書き ref はできず、main も変わらない。応答は条件不一致と同じ汎用エラー（`type` なし） |
| main の force push | `type: "UNPROCESSABLE"`、`Cannot force-push to this branch` で拒否された（3 回目と同じ） |
| 値の変わらない更新による Actions の起動 | 起動しなかった。約1分後の一覧にも、新しい実行はない |

main が動いていないことを、下書きの作成と同じ更新の条件にできる。採用するかは [ADR-117](../decisions/117-guard-first-save-with-main-condition.md) で決める。値の変わらない更新の扱いは公式資料に書かれていないので、この結果は 2026-12-22 時点の動作である。
