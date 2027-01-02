---
name: draft-publication
description: 複数の端末で保存・公開・破棄・削除が重なったときに本文が失われないことを、実コードの全インターリーブを走査して確かめる。apps/cms/src/server/github/ の article-store.ts・draft-store.ts の保存・公開・破棄・削除・ref更新の再送や、ref-names.ts を変更したとき、409 REVISION_CONFLICT や下書き・履歴refの扱いを変えるときに使う。
---

# 下書きと公開の競合検証

`createGitHubArticleHandlers` の実コードを2台分動かし、GitHub の ref を読み書きする呼び出しが起こり得る順序をすべて試す。手書きのモデルは使わない。コードを変えれば、検査の対象もそのまま変わる。

## 実行

```bash
.claude/skills/draft-publication/check            # 全シナリオ。30秒ほど
.claude/skills/draft-publication/check -t 破棄     # 名前で絞る
```

終了コード0は、下の「既知の違反」以外に違反がないことを表す。違反が0件という意味ではない。

## 確かめている規則

| 規則 | 破れたときの害 | 違反名 |
| --- | --- | --- |
| 保存に成功した本文は、main・下書き・履歴のどれかから必ずたどれる | 書いた文章が消える | `accepted-save-lost` |
| 保存と公開は、書き手が見ていない本文を黙って置き換えない | 他の端末の変更が、競合の表示なしに巻き戻る | `unseen-text-replaced/*` |
| 公開されるのは、公開した端末の画面にあった本文だけ | 確認していない文章が世に出る | `unseen-text-published` |
| 断られた保存は、下書きを残さない | 失敗と言われた本文が下書きになる | `refused-save-left-draft` |
| 閉じた編集期間の下書きは生き返らない | 公開も破棄もできない下書きが残る | `closed-lifecycle-reopened/*` |

保存の違反は、成功の応答を返した時点で数える。途中で作った下書きを自分で消して409を返す動作は、違反にしない。

規則は `explore.ts` の `checkUpdate` と `checkState`、シナリオは `interleavings.test.ts` の `SCENARIOS` にある。

## 既知の違反

コードに残っている限界。`SCENARIOS` の `known` に登録してある。検査を通すために規則を緩めたのではない。

**取り消される前の古い下書きを、別の端末が使う（`unseen-text-replaced/publish`）**。シナリオ「公開後に開き直して再び公開」で起きる。

1. 端末Aの最初の保存が main を読む。その間に、端末Bが保存して公開する。
2. Aの保存が、古い main を元にした下書きを作る。`openDraft` は main を読み直して気づき、下書きを消そうとする。
3. 消す前に、Bがその下書きを開いて保存し終える。下書きの先頭が変わったので、Aは消せない。
4. Bが公開すると、手順1でBが公開した変更が main から消える。

理由と、なくすために必要な PoC は ADR-101 にある。

## 結果の読み方

- **「新しい違反」で失敗**：表示される手順は最短の反例。1行が GitHub への1回の呼び出しか、端末への応答にあたる。`→ 反映` は ref が変わったこと、`→ 拒否` は GitHub が断ったことを表す。
  1. 手順を実コードで追い、各段で起きることを確かめる。
  2. 追えたら本物の不具合。`apps/cms/tests/github-article-store.test.ts` に `FakeGitHub` の `faults` で同じ順序のテストを書き、コードを直す。
  3. 追えないなら検査器の誤り。疑う順は、`explore.ts` の規則、`apps/cms/tests/fake-github.ts` と本物の GitHub の差。
- **「既知の違反が起きなくなった」で失敗**：修正したのなら、`known` とこのファイルの該当節を消す。修正した覚えがないなら、検査が弱くなっていないかを先に調べる。
- **`The run is not deterministic`**：ストアの動きが、応答以外（実時刻や乱数）に左右されるようになった。`clockOf` と同じように固定する。

違反を `known` に足して通すのは、利用者が不具合として受け入れたときだけにする。

## 対象と同期

最後に、検証がコードと合っていることを確かめたコミット：`97ae0173607cc50ab5ff35de59b965f8ebe365d7` に ADR-101 の修正を加えた状態。修正がコミットされたら、そのコミットに書き換える。

| ファイル | 対象 |
| --- | --- |
| `apps/cms/src/server/github/article-store.ts` | `loadOne`・`loadAll`・`openDraft`・`currentMainRevision`・`saveDraft`、`updateArticle`・`publishArticle`・`discardDraft`・`deleteArticle`・`getArticle` |
| `apps/cms/src/server/github/draft-store.ts` | `startDraft`・`ensureLifecycle`・`applyRefUpdates`、`readAll`・`readWithMain`・`open`・`undoOpen`・`save`・`discard`・`publish`・`deleteFromMain`・`updateMain` |
| `apps/cms/src/server/github/ref-names.ts` | ref 名とライフサイクルID |
| `apps/cms/src/server/github/http-gateway.ts` | 実行はしない。各メソッドが ref に触れるのは1回、という前提の根拠 |
| `apps/cms/tests/fake-github.ts` | GitHub の代わり。`updateRefs` は全件が条件付きで、一括して反映される |

```bash
git log --oneline 97ae0173607cc50ab5ff35de59b965f8ebe365d7..HEAD -- apps/cms/src/server/github apps/cms/tests/fake-github.ts
```

何か出たら、次を確かめてから上のコミットを進める。検査が通っただけでは進めない。

- ref を読み書きする `GitHubGateway` のメソッドが増えたら、`explore.ts` の `gatewayOf` で `suspend` する。止めずに素通しすると、その順序は試されない。
- `http-gateway.ts` の1メソッドが ref を2回以上読むようになったら、1段として扱えない。偽物の側も分ける。
- 本文を変える操作が増えたら、`Operation` とシナリオに足す。

## 検査が失敗できることの確認

規則や検査器を変えたら、壊したコードで失敗することを確かめ直す。次の変更は、どれも「新しい違反」になる（ADR-101 の修正を加えた状態で確認済み）。

- `openDraft` で、main を読み直さない、古い下書きを消さない、または同じライフサイクルで再送する
- `updateArticle` または `publishArticle` のリビジョン照合を外す
- `saveDraft` または `publishArticle` の下書きの `beforeOid` を、更新直前に読み直した値にする
- `publishArticle` で、履歴 ref を作らない、または下書き ref を消さない
- `applyRefUpdates` で、競合を成功として返す

## 範囲

- 2台、1記事、操作は1台につき最大5つ、応答の喪失は1回まで。この範囲のすべての順序を試す。3台以上や、喪失が2回重なる場合は含まない。
- 競合した端末はそこで止まる。画面側の自動マージ（`article-merge.ts`）、タブ間の調整、IndexedDB は含まない。
- `createArticle`・`duplicateArticle`・`restoreVersion`・`unpublishArticle` は試していない。前の3つは、最初の保存と同じ `openDraft` を通る。
- 下書きを作ったあとに非公開化した記事を公開すると main を上書きするのは、ADR-082 が認めた動作。
- 下書きが101件以上あると `listRefs` が複数ページに分かれ、1段ではなくなる。R2 への画像のコピーは含まない。
- 本物の GitHub の動きは、ADR-055 の PoC の結果を前提にしている。
