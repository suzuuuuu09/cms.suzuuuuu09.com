# ADR-084: 公開アセットの配信用 Worker

## Status

Accepted

## Date

2026-12-11

## Context

[ADR-056](056-zero-cost-configuration.md) は、既存サイトの公開アセット（`content.suzuuuuu09.com`）を、公開バケットからの直接配信から Workers Free の Worker 経由の配信に切り替えると決めた。R2 の読み取りを Worker 経由に限り、Class B の無料枠を超えないようにするためである。

2026-12-11 に、次のことを読み取りだけで確かめた。

- `portfolio-content` の `assets/` にある 231 件は、すべて `https://content.suzuuuuu09.com/assets/<ファイル名>` で `200` を返す。応答は `server: cloudflare`・`cf-cache-status: DYNAMIC` で、`etag` が付いている。
- ファイル名には、日本語や `~` を含むもの、動画（`.webm`・`.mp4`）がある。
- 記事 32 件が参照するアセット 213 件は、すべて `assets/` にある。

利用者は 2026-12-11 に、切り替えの前に、Worker のコードとテストまでを作っておくと決めた。デプロイと、公開バケットのカスタムドメイン・`r2.dev` の無効化は、あらためて承認を得てから行う。

## Decision

### 置き場所

- このリポジトリに、ワークスペース `apps/public-assets` を作る。CMS とは別の Worker とし、CMS のコードと設定を共有しない。
- 公開バケットは、バインディング `PUBLIC_ASSETS` で受け取る。バケット名とデプロイの方法（Void か Wrangler か）は、切り替えのときに決める。この段階では、デプロイ用の設定を置かない。

### 振る舞い

- 受け付けるのは、`GET` と `HEAD` で、パスが `/assets/<ファイル名>` のリクエストだけとする。それ以外は、R2 を読まずに `404`（メソッドが違えば `405`）を返す。
- キーは、パスの先頭の `/` を除き、パーセントエンコードを戻したものとする。`/` を含むファイル名、`..`、空のファイル名、デコードできないパスは、R2 を読まずに `404` にする。
- 1 リクエストにつき、R2 の読み取りは `get` を 1 回までとする（ADR-056）。`head` は使わない。`HEAD` でも `get` を使い、本文は返さない。
- 先に Cache API を調べ、当たれば R2 を読まない。外れたら `get` し、`200` の応答を Cache API に入れてから返す。
- R2 にないキーは `404` を返し、短い時間（60 秒）だけキャッシュする。存在しないキーへの繰り返しで R2 を読み続けないためである。
- 応答には、R2 の `httpMetadata` の `Content-Type` と `etag` を付ける。キーは上書きしない決まり（[ADR-041](041-media-storage-and-conversion.md)）なので、`Cache-Control: public, max-age=31536000, immutable` を付ける。
- 動画の再生のため、`Range` のリクエストに `206` で応える。R2 の読み取りは、この場合も 1 回までとする。

### 切り替え（このADRでは行わない）

切り替えのときは、利用者の承認を得て、次の順に行う。

1. Worker を `PUBLIC_ASSETS` に既存の公開バケットをつないでデプロイする。
2. `content.suzuuuuu09.com` を Worker に割り当てる。ルートで割り当てる場合は fail closed にする（ADR-056）。
3. 公開バケットのカスタムドメインと `r2.dev` を無効にする。
4. 既存の 231 件が、Worker 経由で同じ URL のまま `200` を返すことを確かめる。

## Alternatives Considered

- **CMS の Worker に配信を入れる**：CMS は Access で保護しているため、公開の配信を同じ Worker に置くと、保護の範囲が分かりにくくなる。また、CMS のデプロイが公開サイトの画像に影響する。別の Worker にした。
- **`portfolio-content` か、別のリポジトリに置く**：CMS の偽 R2 と Miniflare のテスト基盤を使えない。このリポジトリに置いた。
- **`HEAD` に R2 の `head` を使う**：1 リクエストの読み取りは 1 回で変わらないが、`head` の結果はキャッシュに入れられず、`GET` のキャッシュも使えない。`get` に揃えた。

## Consequences

- Worker の 1 日の上限（10 万リクエスト）は、既存サイト・CMS と共有する。上限に達した日は、画像も表示されなくなる（ADR-056 で利用者が受け入れた）。
- 切り替えるまでは、公開バケットの直接配信が続き、課金の可能性も残る。
- `Range` と Cache API の組み合わせの実際の動作は、Miniflare でのテストまでで確かめる。Cloudflare 上の動作は切り替えのときに確かめる。
