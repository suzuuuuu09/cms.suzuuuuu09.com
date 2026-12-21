# 公開コピーの掃除の設計案（#128）

[ADR-108](../decisions/108-sweep-unused-public-copies.md)の型・関数・モジュールを決めたときの記録。実装後の形はコードを正とする。

## 比べた2つの形

| | A：1日1回の掃除（採用案） | B：操作ごとの後始末 |
| --- | --- | --- |
| 消すきっかけ | main と追跡表の差 | 非公開化・削除・更新・公開失敗の各処理 |
| 状態の持ち主 | `public_copies` だけ | 公開ごとの予約と、画像ごとの参照 |
| Worker が落ちたとき | 翌日の掃除が拾う | 残る。別の掃除が要る |
| 変える公開 API | なし | なし |
| 消えるまで | 通常24〜48時間 | 数秒 |

B は速いが、取りこぼしを拾うために A も要る。そのため A だけにする。

## 状態

```ts
// apps/cms/src/server/r2/public-copies.ts（新規。SQLite の表と状態の遷移だけを持つ）
type PublicCopy =
  | { state: "in-use"; key: string }
  | { state: "unused"; key: string; since: number }
  | { state: "deleting"; key: string; since: number; until: number };
```

| 今の状態 | 出来事 | 次の状態 |
| --- | --- | --- |
| 行なし | コピーの直前 | in-use |
| in-use | 掃除が「使われていない」と判定 | unused |
| unused | 公開が保護、または掃除が「使用中」と判定 | in-use |
| unused（20時間以上） | 掃除が権利を取る | deleting |
| deleting（期限内） | 公開が保護を求める | 変えずに拒否 |
| deleting（期限切れ） | 公開が保護を求める | in-use |
| deleting | 削除できた | 行なし |
| deleting | 使用中だった | in-use |
| deleting | 消さずに残した | 期限まで deleting のまま。その後 unused（時刻は今） |

## 書き込み調整役に足す操作

```ts
interface PublicCopyStore {
  /** Nothing changes when any key is being deleted. */
  protect(keys: string[]): Promise<{ ok: true } | { ok: false; deleting: string[] }>;
  /** Called after `head` misses and before `put`. */
  track(key: string): Promise<void>;
  /** Claims at most `limit` keys unused for 20 hours, never-claimed keys first. */
  beginSweep(limit: number): Promise<{ tracked: string[]; claims: SweepClaim[] }>;
  /** A row whose claim is not the caller's is left alone. */
  finishSweep(results: SweepResult[]): Promise<void>;
}

interface SweepClaim {
  key: string;
  until: number;
}

type SweepResult =
  | { key: string; outcome: "unused" }
  | { key: string; outcome: "in-use"; claim?: SweepClaim }
  | { key: string; outcome: "deleted" | "not-ours" | "kept-last-copy" | "failed"; claim: SweepClaim };
```

どれも `await` を挟まない SQL で処理し、途中にほかの操作を割り込ませない。時刻は Durable Object の中で取る。

## 掃除

```ts
// apps/cms/src/server/r2/public-copy-sweep.ts（新規）
interface PublicCopySweepDeps {
  publicBucket: AssetBucket;
  draftBucket: AssetBucket;
  copies: PublicCopyStore;
  /** Main and drafts. Throws rather than returning a partial list. */
  readArticles: () => Promise<SweepArticle[]>;
  now?: () => number;
}

interface SweepArticle {
  /** False only for a draft, or main text whose frontmatter says `isPublish: false`. */
  isPublic: boolean;
  text: string;
}

function sweepPublicCopies(deps: PublicCopySweepDeps): Promise<SweepResult[]>;
```

順序は `beginSweep` → `readArticles` → 1件ずつ確認と削除 → `finishSweep` とする。`readArticles` を先に呼ぶと、使用中の画像を消す順序ができる。

1件の R2 の失敗は `failed` として記録し、次の画像へ進む。`deleted` と `not-ours` は、`public_copies` と `asset_index` の公開側の行を1つのトランザクションで消す。`asset_index` の行を残すと、次の起動で取り込み直してしまう。

## 公開側の変更

```ts
interface PublicStorage {
  bucket: AssetBucket;
  copies: PublicCopyStore;
}

function copyPublicationAssets(
  keys: readonly string[],
  deps: CopyPublicationAssetsDeps, // publicBucket を publicStorage に置き換える
): Promise<{ copied: string[]; assertStillProtected: () => void }>;
```

- `bucket` と `copies` を1つの型にまとめ、保護なしで公開用の R2 を使う構成を作れないようにする。
- `copyPublicationAssets` は、`protect` → `head` → `track` → `put` の順に呼ぶ。`track` と `put` の直前にも期限を確かめる。
- 記事ストアは、`applyRefUpdates` の直前に `assertStillProtected()` を呼ぶ。
- `unpublishArticle`・`deleteArticle`・`deleteAsset` は変えない。

## 変えるファイル

| ファイル | 変更 |
| --- | --- |
| `apps/cms/src/server/r2/public-copies.ts` | 新規。表と遷移、テスト用のメモリ実装 |
| `apps/cms/src/server/r2/public-copy-sweep.ts` | 新規。掃除 |
| `apps/cms/src/server/r2/write-coordinator.ts`、`apps/cms/durable-objects/write-coordinator.ts` | 4つの操作を足す |
| `apps/cms/src/server/r2/publication-assets.ts`、`asset-stack.ts` | 保護と追跡 |
| `apps/cms/src/server/github/article-store.ts`、`apps/cms/src/server/mock/article-store.ts` | main 更新前の期限の確認 |
| `apps/cms/src/server/api-app.ts` | 配線 |
| `apps/cms/src/crons/sweep-public-copies.ts` | 新規。毎日 19:00 UTC |
| `apps/public-assets/src/index.ts` | Cache API に入れる期限を1日にし、返すときに1年へ書き戻す |

## 実装の順序

1. 追跡・公開の保護・掃除を、1回のデプロイで入れる。取り込んだコピーが消えるのは、早くても最初の掃除の20時間後である。そのため、切り替え中に古い版の公開が残っていても、掃除とは重ならない。古い版と新しい版にトラフィックを分けたまま1日以上置かない。
2. 配信用 Worker のキャッシュの期限を変える。デプロイには利用者の承認が要る。

## テスト

偽の R2・偽の GitHub・メモリ実装で、次の振る舞いを確かめる。

- 非公開化・削除・409・503・画像を外した更新の後、2回目以降の掃除で公開コピーが消える。
- ほかの公開記事か固定ページが使う画像は消えない。Frontmatter を読めない記事が使う画像も消えない。
- 追跡表にない画像は、名前が CMS のキーの形でも消えない。
- 追跡表にあっても、実物に `sha256` がなければ消えない。
- 掃除と公開が重なっても、公開に成功した記事の画像は残る。`.claude/skills/draft-publication` と同じ方法で、実コードの処理順を総当たりする。
- GitHub か Durable Object が失敗したら、何も消えない。
- 1件の R2 が失敗し続けても、ほかの画像は消える。
- キャッシュから返す応答も、ブラウザには1年の `Cache-Control` を返す。
- 非公開にした記事を再公開すると、画像がもう一度コピーされる。
