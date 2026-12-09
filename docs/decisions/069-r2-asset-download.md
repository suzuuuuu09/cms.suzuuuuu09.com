# ADR-069: 非公開R2のアセットを認証付きで取得するAPI

## Status

Accepted

## Date

2026-12-09

## Context

Phase 4の2つ目のPRとして、非公開R2（`DRAFT_ASSETS`）に保存した画像を取り出すAPIを作る。範囲は取得APIだけであり、Web UIでの表示、一覧・索引、公開コピーは後続のPRとする（[ADR-041](041-media-storage-and-conversion.md)、[要件](../requirements.md)のR-13参照）。

前提と制約は次のとおりである。

- [ADR-041](041-media-storage-and-conversion.md)は、新規アップロードを非公開下書きR2に保存し、認証済みCMS経由で取得すると決めた。未公開画像の取得は認証済みCMSに限定する。
- [ADR-047](047-cli-design.md)は、CLI用資格情報に下書き操作と必要な読み取りを許可し、公開済み・未公開画像の一覧・検索・再利用をCLIの機能に置いた。取得もCLIから使える必要がある。
- [ADR-056](056-zero-cost-configuration.md)は、アカウント内のすべてのWorkerで1リクエストあたりのR2の読み取り（`get`・`head`）を2回までと決めた。
- [ADR-068](068-r2-image-upload.md)で実装したアップロード（`POST /api/assets`）は、本体を `assets/<slug>-<Unixミリ秒>.webp` というキーで、保存時の `httpMetadata.contentType` が `image/webp` になる形で書く。同じバケットには冪等記録（`idempotency/assets/<SHA-256>.json`）も置くため、記録を外に出してはならない。本体キーは条件付き書き込みで作るため、上書きされない。
- 既存APIはすべて、認証・Origin保護・APIバージョン検査のミドルウェアを通す境界の内側にある。アップロードもWebとCLIの両権限でこの境界を通る（[ADR-068](068-r2-image-upload.md)）。
- R2のWorkersバインディング仕様を公式資料で確かめた（2026-12-09確認）。
  - `get` は、キーが存在すればメタデータと本文の `ReadableStream` を持つオブジェクト（`R2ObjectBody`）を返し、存在しなければ `null` を返す。
  - `R2ObjectBody` には保存時の `httpMetadata`（`contentType` を含む）と、引用符付きでヘッダーにそのまま使える `httpEtag` が含まれる。
  - 根拠：[Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
  - 実バケットでの `get` の挙動は、このPRでは未検証である（実バケットはまだ作らない。ADR-068と同じ）。ローカル `workerd` のバインディングでは確認する。

## Decision

### APIと権限

- `GET /api/assets?key=<キー>` を追加する。読み取りのみであり、WebとCLIの両権限で使える（[ADR-047](047-cli-design.md)のCLI画像の一覧・再利用に必要である）。
- 既存の認証・Origin保護・APIバージョン検査を例外なくそのまま通す。他のAPIと同じミドルウェアの列に置き、検査の例外は作らない。認証境界を1つに保つためであり、取得のためだけに別の経路を作ると、検査の有無が経路ごとに食い違って将来の見落としを生む。
- 例外がなくても、同一オリジンの `<img src>` からはそのまま読める。Origin保護は変更系メソッドにしか掛からず、認証はAccessのCookieを受け付けるため、GETは既存の検査を通ったままWeb UIの画像参照として成立する。fetchで取得してBlob URLで表示する必要はない。逆に、他オリジンからの埋め込みは応答の `Cross-Origin-Resource-Policy: same-origin` で止める（下の応答節）。Web UIが `<img src>` とfetchのどちらで表示するかは、UIのPRで決める。

### キーの検証と見つからない場合

- `key` はADR-068のアップロードが作る形だけを受け付ける。正規表現は `^assets/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+\.webp$` とする。それ以外は400を返し、R2を読まない。冪等記録（`idempotency/...`）、`..` を含むキー、既存の公開アセット形式、大文字、拡張子違い、前置きなしはすべて400になる。
- 形が正しくてもオブジェクトがなければ404を返す。

### R2の読み取りとバインディング

- R2の読み取りは1リクエスト1回とし、`get` だけを使う。`head` は併用しない。`get` はメタデータと本文を一緒に返すため、存在確認のための `head` は不要であり、これで[ADR-056](056-zero-cost-configuration.md)の「1リクエストあたり2回まで」に収める。
- 本文はオブジェクトのストリームをそのまま返す。Workerで全体を読み込むことはしない。
- バインディングはアップロードと同じ判定（`assetBucketFromEnv`、`DRAFT_ASSETS`）を再利用する。バインディングがなければ503を返し（エラーコードはアップロードと同じ `ASSET_STORAGE_UNAVAILABLE`）、どこか別の場所から読むことはしない。

### 応答

- 成功時は200を返し、次のヘッダーを付ける。
  - `Content-Type`：保存時の `httpMetadata.contentType`。保存時に無ければ `application/octet-stream` とする。
  - `ETag`：オブジェクトの `httpEtag`。
  - `Cache-Control: private, max-age=31536000, immutable`。キーは上書きされないので内容は変わらず、共有キャッシュには載せない。
  - `X-Content-Type-Options: nosniff`
  - `Content-Security-Policy: default-src 'none'; sandbox`。応答を直接開かれても何も実行させない。
  - `Cross-Origin-Resource-Policy: same-origin`。Cookie認証は同一オリジンの `<img src>` を通すため、他オリジンが非公開アセットを埋め込めないようにする。
- 条件付きGET（`If-None-Match` への304）は実装しない。`immutable` のためブラウザは再検証せず、304を返す処理は役に立たない（Alternatives参照）。

### 範囲外

- 公開バケットや既存アセット（`content.suzuuuuu09.com`）の取得は範囲外である。公開配信は[ADR-056](056-zero-cost-configuration.md)で別途Worker経由にすると決めており、本番接続（Phase 6）で改めて扱う。

## Alternatives Considered

- **`<img src>` 用に検査の例外や別経路を作る**：同一オリジンの `<img src>` は、Cookie認証と「Origin保護は変更系メソッドのみ」という既存の検査のままで読めるため、例外は不要である。別経路を作れば認証境界が2つに分かれ、例外の側だけ検査が弱くなりうるため採用しない。他オリジンからの埋め込みは、例外ではなく `Cross-Origin-Resource-Policy: same-origin` で止める。
- **`head` で存在とメタデータを確認してから `get` する**：読み取りが1リクエスト2回になり、Class Bの使用量も増える。`get` だけで存在確認（`null` は404）とメタデータ取得ができるため採用しない。
- **条件付きGET（304）を実装する**：`Cache-Control: private, ..., immutable` を付ける以上、ブラウザは有効期間内は再検証しない。304のためにETagの比較を足しても使う場面がなく、処理だけが増えるため採用しない。
- **バケット内の任意のキーを取得できるようにする**：汎用的だが、冪等記録まで外に出せるようになり、存在しないキーの列挙にも使われうる。ADR-068が作る本体キーの形に絞るため採用しない。
- **公開バケットや既存アセットの取得も同じAPIで扱う**：公開配信の経路（[ADR-056](056-zero-cost-configuration.md)）とは認証の有無が異なり、混ぜると境界が曖昧になる。既存の公開URLも変えないため採用しない。

## Consequences

- **未検証のまま残ること**：実R2バケットでの `get` の挙動（本文ストリーム、`httpMetadata.contentType` と `httpEtag` の返り方）は、公式資料と偽のR2、ローカル `workerd` での確認にとどまる。実バケットの作成、 `void.config.ts` への設定追加、デプロイ、本番での疎通確認は、実機確認の段階で利用者の承認を得てから行う（[ADR-068](068-r2-image-upload.md)と同じ）。
- **表示方法は未決定**：同一オリジンの `<img src>` は既存の検査のまま読めるため、Web UIはfetchとBlob URLを使わなくてよい。`<img src>` とfetchのどちらで表示するか（object URLの破棄などの表示側の処理を含む）は、後続のUIのPRで決める。他オリジンからの埋め込みは `Cross-Origin-Resource-Policy: same-origin` で止める。
- **読み取りの数え方**：キャッシュされなかった取得は1回につきClass Bの読み取りを1回使う。ブラウザ側は `immutable` で再検証しないため、同じ画像の再表示はR2を読まない。CLIからの取得は実行のたびに読むが、1リクエスト1回の上限は[ADR-056](056-zero-cost-configuration.md)の枠内に収まる。
- **`immutable` の前提**：キーが上書きされないことは、アップロードが条件付き書き込みで本体を作る（[ADR-068](068-r2-image-upload.md)）ことに依る。将来、上書きや差し替えを導入する場合は、このキャッシュ方針を見直すこと。
- **ETagは返すが304は返さない**：有効期間（1年）を過ぎたブラウザは再検証ではなく全体を取り直す。ETagは将来の条件付き取得のために付けている。
- **後続のPR**：Web UIでの画像表示（`<img src>` かfetchかはそこで決める）、索引と一覧・検索、CLIの画像コマンド、公開時の公開R2へのコピー、実バケットの作成は、このPRの範囲外である。
