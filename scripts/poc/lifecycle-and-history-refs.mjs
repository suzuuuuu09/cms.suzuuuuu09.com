#!/usr/bin/env node
// PoC: ADR-055 の下書きライフサイクルの識別と、履歴 ref の保持・一覧・復元（ADR-045）が
// GitHub 上で成り立つかを確かめる。結果は docs/research/github-graphql-update-refs.md に記録する。
//
// update-refs.mjs と同じく、PoC 専用のテストリポジトリにだけ書き込む。main は動かさない。
// 秘密鍵・トークン・リポジトリ名は出力しない（このリポジトリは Public）。
// 秘密鍵は 1Password の `op run` から環境変数で受け取り、ディスクに置かない。
//
// ref 名とライフサイクルの扱いは、API が使う本番コードをそのまま読み込む（Node の型除去で .ts を実行する）。
import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";
import {
  ZERO_OID,
  createLifecycleId,
  draftRefName,
  historyRefName,
  historyRefPrefix,
  lifecycleCommitMessage,
} from "../../apps/cms/src/server/github/ref-names.ts";

const API = "https://api.github.com";

// GitHub は書き込み系リクエストを 1 秒以上空けるよう求めている（二次レート制限）。
const WRITE_INTERVAL_MS = 1100;

// 履歴一覧：GraphQL の refs は 1 ページ最大 100 件。それを超える件数で全件の取得を確かめる。
const MANY_HISTORY_COUNT = 105;
const DELETE_BATCH = 25;

const env = readEnv();
const runId = new Date().toISOString().replace(/[-:.TZ]/g, "");
// この実行で作る記事IDの印。ほかの実行や実在の記事の ref と名前が重ならないようにする。
const marker = `poc-${runId}`;
const results = [];
// この実行で作成を送った ref の名前。後片付けではこれだけを消し、名前の形が似たほかの ref には触れない。
const createdRefNames = new Set();

function readEnv() {
  const names = ["POC_GITHUB_APP_ID", "POC_GITHUB_APP_KEY", "POC_GITHUB_OWNER", "POC_GITHUB_REPO"];
  const missing = names.filter((name) => !process.env[name]);

  if (missing.length > 0) {
    console.error(`環境変数が足りません: ${missing.join(", ")}`);
    process.exit(2);
  }

  return {
    appId: process.env.POC_GITHUB_APP_ID,
    privateKey: process.env.POC_GITHUB_APP_KEY,
    owner: process.env.POC_GITHUB_OWNER,
    repo: process.env.POC_GITHUB_REPO,
  };
}

function redact(text) {
  return String(text).replaceAll(env.owner, "<owner>").replaceAll(env.repo, "<repo>");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 認証（update-refs.mjs と同じ。ADR-038 の初期権限に絞ったトークンを使う） ----

async function createInstallationToken() {
  // GitHub が発行する鍵は PKCS#1 形式なので、jose の importPKCS8 ではなく node:crypto で読む。
  const key = createPrivateKey(env.privateKey);
  const now = Math.floor(Date.now() / 1000);
  const appJwt = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(key);
  const headers = { authorization: `Bearer ${appJwt}`, accept: "application/vnd.github+json" };

  const installation = await fetchJson(`${API}/repos/${env.owner}/${env.repo}/installation`, {
    headers,
  });
  const token = await fetchJson(`${API}/app/installations/${installation.id}/access_tokens`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      repositories: [env.repo],
      permissions: { contents: "write", metadata: "read" },
    }),
  });

  return token.token;
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `${init?.method ?? "GET"} ${redact(url)} -> ${response.status} ${redact(text)}`,
    );
  }

  return text ? JSON.parse(text) : null;
}

function createClient(token) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };

  async function graphql(query, variables) {
    const response = await fetch(`${API}/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });

    // 拒否は HTTP 200 の errors で返る。それ以外の HTTP エラーを拒否と取り違えないよう止める。
    if (!response.ok) {
      throw new Error(`POST /graphql -> ${response.status} ${redact(await response.text())}`);
    }

    const body = await response.json();
    return {
      data: body.data,
      errors: body.errors?.map((error) => ({ type: error.type, message: redact(error.message) })),
    };
  }

  async function rest(method, path, body) {
    return fetchJson(`${API}/repos/${env.owner}/${env.repo}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  return { graphql, rest, headers };
}

// ---- 検証の記録 ----

function record(item, title, expected, actual, detail = {}) {
  const passed = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ item, title, passed, expected, actual, ...detail });
  console.log(`${passed ? "PASS" : "FAIL"} [${item}] ${title}`);
  if (!passed) {
    console.log(`     expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  }
  if (detail.errors) console.log(`     errors=${JSON.stringify(detail.errors)}`);
}

// 期待値を決めずに GitHub の挙動を記録するだけの項目（名前の長さの上限など）。
function observe(item, title, actual) {
  results.push({ item, title, observed: actual });
  console.log(`OBSERVE [${item}] ${title}: ${JSON.stringify(actual)}`);
}

// ---- シナリオ ----

async function main() {
  const github = createClient(await createInstallationToken());

  const repoInfo = await github.graphql(
    `query ($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        id
        ref(qualifiedName: "refs/heads/main") { target { oid ... on Commit { tree { oid } } } }
      }
    }`,
    { owner: env.owner, name: env.repo },
  );
  if (repoInfo.errors) throw new Error(JSON.stringify(repoInfo.errors));

  const repositoryId = repoInfo.data.repository.id;
  const mainOid = repoInfo.data.repository.ref.target.oid;
  const mainTree = repoInfo.data.repository.ref.target.tree.oid;
  console.log(`run=${runId} main=${mainOid.slice(0, 7)}`);

  async function updateRefs(refUpdates) {
    for (const update of refUpdates) {
      if (update.beforeOid === ZERO_OID) createdRefNames.add(update.name);
    }

    const result = await github.graphql(
      `mutation ($repositoryId: ID!, $refUpdates: [RefUpdate!]!) {
        updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) { clientMutationId }
      }`,
      { repositoryId, refUpdates },
    );
    await sleep(WRITE_INTERVAL_MS);
    return result;
  }

  // GraphQL の ref(qualifiedName:) は refs/history/ の ref を見つけられなかった（1 回目の実行）ため、
  // REST で読む。名前の日本語や %XX はパスの要素ごとに URL エンコードする。
  async function readRef(name) {
    const path = name
      .replace(/^refs\//, "")
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const response = await fetch(`${API}/repos/${env.owner}/${env.repo}/git/ref/${path}`, {
      headers: github.headers,
    });
    if (response.status === 404) return null;

    // 404 以外の失敗を「ref がない」と扱うと、拒否や削除の検証が誤って通るため止める。
    if (!response.ok) {
      throw new Error(`read ${name} -> ${response.status} ${redact(await response.text())}`);
    }

    const body = await response.json();
    // 前方一致で別の ref が返ることがあるため、名前が一致するときだけ採用する。
    return !Array.isArray(body) && body.ref === name ? body.object.sha : null;
  }

  async function readRefByGraphql(name) {
    const result = await github.graphql(
      `query ($owner: String!, $repo: String!, $name: String!) {
        repository(owner: $owner, name: $repo) { ref(qualifiedName: $name) { target { oid } } }
      }`,
      { owner: env.owner, repo: env.repo, name },
    );
    // 読み取りの失敗を「ref がない」と扱うと、拒否や削除の検証が誤って通るため止める。
    if (result.errors) throw new Error(`read ${name}: ${JSON.stringify(result.errors)}`);
    return result.data.repository.ref?.target.oid ?? null;
  }

  // 接頭辞で一覧を取る。GraphQL の refs(refPrefix:) は refs/history/ の ref を返さなかった（2 回目の実行）
  // ため REST の matching-refs を使う。名前は GraphQL と揃えて接頭辞を除いた部分にする。
  async function listRefs(refPrefix) {
    const path = refPrefix
      .replace(/^refs\//, "")
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const response = await fetch(
      `${API}/repos/${env.owner}/${env.repo}/git/matching-refs/${path}`,
      {
        headers: github.headers,
      },
    );
    if (!response.ok) {
      throw new Error(`list ${refPrefix} -> ${response.status} ${redact(await response.text())}`);
    }

    const body = await response.json();
    return {
      refs: body.map((ref) => ({ name: ref.ref.slice(refPrefix.length), oid: ref.object.sha })),
      hasLinkHeader: response.headers.has("link"),
    };
  }

  async function listRefsByGraphql(refPrefix) {
    const names = [];
    let after = null;
    let pages = 0;

    do {
      const result = await github.graphql(
        `query ($owner: String!, $repo: String!, $prefix: String!, $after: String) {
          repository(owner: $owner, name: $repo) {
            refs(refPrefix: $prefix, first: 100, after: $after,
                 orderBy: { field: ALPHABETICAL, direction: ASC }) {
              pageInfo { hasNextPage endCursor }
              nodes { name target { oid } }
            }
          }
        }`,
        { owner: env.owner, repo: env.repo, prefix: refPrefix, after },
      );
      if (result.errors) throw new Error(`list ${refPrefix}: ${JSON.stringify(result.errors)}`);

      const refs = result.data.repository.refs;
      names.push(...refs.nodes.map((node) => ({ name: node.name, oid: node.target.oid })));
      after = refs.pageInfo.hasNextPage ? refs.pageInfo.endCursor : null;
      pages += 1;
    } while (after);

    return { refs: names, pages };
  }

  async function createCommit(message, tree, parent) {
    const commit = await github.rest("POST", "/git/commits", { message, tree, parents: [parent] });
    await sleep(WRITE_INTERVAL_MS);
    return commit.sha;
  }

  async function treeWithFiles(baseTree, files) {
    const tree = await github.rest("POST", "/git/trees", {
      base_tree: baseTree,
      tree: files.map(({ path, content, sha }) =>
        sha === undefined
          ? { path, mode: "100644", type: "blob", content }
          : { path, mode: "100644", type: "blob", sha },
      ),
    });
    await sleep(WRITE_INTERVAL_MS);
    return tree.sha;
  }

  async function readObject(expression) {
    const result = await github.graphql(
      `query ($owner: String!, $repo: String!, $expression: String!) {
        repository(owner: $owner, name: $repo) {
          object(expression: $expression) { oid ... on Commit { tree { oid } } }
        }
      }`,
      { owner: env.owner, repo: env.repo, expression },
    );
    if (result.errors) throw new Error(`object ${expression}: ${JSON.stringify(result.errors)}`);
    return result.data.repository.object;
  }

  // ライフサイクルを開く空のコミット。ADR-055 の決定どおり、最新の main を親にし、木は変えない。
  async function openLifecycle(articleId, lifecycleId) {
    return createCommit(lifecycleCommitMessage(articleId, lifecycleId), mainTree, mainOid);
  }

  try {
    await lifecycleScenarios();
    await restoreScenario();
    await manyHistoryScenario();
    await refNameScenarios();
  } finally {
    // 後片付けの失敗は終了コードに反映する。検証が通っていても、テスト用の ref が残った実行は失敗とする。
    // シナリオ側の例外を上書きしないよう、ここでは投げずに記録する。
    await cleanUp().catch((error) => {
      console.error(`後片付けに失敗: ${redact(error.message ?? error)}`);
      process.exitCode = 1;
    });
  }

  const checked = results.filter((r) => r.passed !== undefined);
  const failed = checked.filter((r) => !r.passed).length;
  console.log(`\n${checked.length - failed}/${checked.length} passed`);
  console.log(JSON.stringify({ runId, results }, null, 2));
  if (failed > 0) process.exitCode = 1;

  // 項目19 の対策（下書きライフサイクルの識別）と、ライフサイクルを閉じる操作の原子性。
  async function lifecycleScenarios() {
    const article = `blog/${marker} 取り違え.md`;
    const draft = draftRefName(article);

    const id1 = createLifecycleId();
    const l1 = await openLifecycle(article, id1);
    let res = await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: l1 }]);
    record("ライフサイクル", "空のコミットを先頭に下書きを作成できる", l1, await readRef(draft), {
      errors: res.errors,
    });
    // 下書きを閉じる前に読む。閉じた後では REST も GraphQL も null を返し、比べても意味がない。
    const draftReadableByGraphql = (await readRefByGraphql(draft)) === l1;

    // 公開・破棄に当たる「履歴 ref の作成＋下書きの削除」を 1 回で送る。
    const history1 = historyRefName(article, id1);
    res = await updateRefs([
      { name: history1, beforeOid: ZERO_OID, afterOid: l1 },
      { name: draft, beforeOid: l1, afterOid: ZERO_OID },
    ]);
    record(
      "閉じる操作",
      "履歴 ref の作成と下書きの削除を 1 回で行える",
      { history: l1, draft: null },
      { history: await readRef(history1), draft: await readRef(draft) },
      { errors: res.errors },
    );
    observe(
      "読み取り",
      "GraphQL の ref(qualifiedName:) で refs/history/ と refs/heads/ の ref を読めるか",
      {
        history: (await readRefByGraphql(history1)) === l1,
        draft: draftReadableByGraphql,
      },
    );

    // 前回の PoC の項目19 と同じ状況：同じ名前・同じ main から、すぐに下書きを作り直す。
    const id2 = createLifecycleId();
    const l2 = await openLifecycle(article, id2);
    record(
      "項目19",
      "同じ main から作り直しても、先頭のコミットの OID は前と異なる",
      true,
      l1 !== l2,
    );
    await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: l2 }]);

    // 旧ライフサイクル向けの自動保存（旧端末から遅れて届いたもの）。
    const staleSave = await createCommit("stale save", mainTree, l1);
    res = await updateRefs([{ name: draft, beforeOid: l1, afterOid: staleSave }]);
    record(
      "項目19",
      "旧ライフサイクル向けの自動保存は拒否され、新しい下書きが残る",
      { draft: l2, rejected: true },
      { draft: await readRef(draft), rejected: Boolean(res.errors) },
      { errors: res.errors },
    );

    // 旧ライフサイクル向けの閉じる操作。前回の PoC ではこれが通り、新しい下書きが消えた。
    // 履歴 ref は未使用の名前にして、下書き側の条件だけで拒否されることを確かめる。
    const staleHistory = historyRefName(article, createLifecycleId());
    res = await updateRefs([
      { name: staleHistory, beforeOid: ZERO_OID, afterOid: l1 },
      { name: draft, beforeOid: l1, afterOid: ZERO_OID },
    ]);
    record(
      "項目19",
      "旧ライフサイクル向けの閉じる操作は拒否され、新しい下書きも履歴 ref も変わらない",
      { draft: l2, staleHistory: null, rejected: true },
      {
        draft: await readRef(draft),
        staleHistory: await readRef(staleHistory),
        rejected: Boolean(res.errors),
      },
      { errors: res.errors },
    );

    // 既存の履歴 ref を上書きする閉じる操作は、下書きの削除ごと拒否される。
    res = await updateRefs([
      { name: history1, beforeOid: ZERO_OID, afterOid: l2 },
      { name: draft, beforeOid: l2, afterOid: ZERO_OID },
    ]);
    record(
      "閉じる操作",
      "既存の履歴 ref は上書きされず、同じ呼び出しの下書きの削除も行われない",
      { history: l1, draft: l2, rejected: true },
      {
        history: await readRef(history1),
        draft: await readRef(draft),
        rejected: Boolean(res.errors),
      },
      { errors: res.errors },
    );
  }

  // 復元：履歴にある記事ファイルだけを今の下書きへ戻し、ほかのファイルは今のまま残す（ADR-045）。
  async function restoreScenario() {
    const article = `blog/${marker}-restore.md`;
    const other = `blog/${marker}-other.md`;
    const draft = draftRefName(article);

    // 閉じたライフサイクル：記事は v1。
    const oldId = createLifecycleId();
    const oldStart = await openLifecycle(article, oldId);
    const v1 = await createCommit(
      "save v1",
      await treeWithFiles(mainTree, [{ path: article, content: "v1\n" }]),
      oldStart,
    );
    const history = historyRefName(article, oldId);
    await updateRefs([{ name: history, beforeOid: ZERO_OID, afterOid: v1 }]);

    // 今のライフサイクル：記事は v2、ほかのファイルも変わっている。
    const currentStart = await openLifecycle(article, createLifecycleId());
    const current = await createCommit(
      "save v2",
      await treeWithFiles(mainTree, [
        { path: article, content: "v2\n" },
        { path: other, content: "current\n" },
      ]),
      currentStart,
    );
    await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: current }]);

    // 履歴 ref のコミットから記事の blob を取り、今の下書きの木にだけ差し込む。
    const historyHead = await readRef(history);
    const oldBlob = await readObject(`${historyHead}:${article}`);
    const currentCommit = await readObject(current);
    const restoredTree = await treeWithFiles(currentCommit.tree.oid, [
      { path: article, sha: oldBlob.oid },
    ]);
    const restored = await createCommit(`restore from ${oldId}`, restoredTree, current);
    const res = await updateRefs([{ name: draft, beforeOid: current, afterOid: restored }]);

    const head = await readRef(draft);
    record(
      "復元",
      "履歴の記事ファイルを今の下書きへ戻し、ほかのファイルは今のまま残せる",
      {
        draft: restored,
        article: oldBlob.oid,
        other: (await readObject(`${current}:${other}`)).oid,
        history: v1,
      },
      {
        draft: head,
        article: (await readObject(`${head}:${article}`)).oid,
        other: (await readObject(`${head}:${other}`)).oid,
        history: await readRef(history),
      },
      { errors: res.errors },
    );
  }

  // 履歴一覧：1 記事の履歴が 100 件を超えても、接頭辞の検索で全件を時刻順に取得できるか。
  async function manyHistoryScenario() {
    const article = `blog/${marker}-many.md`;
    const start = Date.now();
    const lifecycleIds = Array.from({ length: MANY_HISTORY_COUNT }, (_, i) =>
      createLifecycleId(new Date(start + i * 1000)),
    );
    const updates = lifecycleIds.map((id) => ({
      name: historyRefName(article, id),
      beforeOid: ZERO_OID,
      afterOid: mainOid,
    }));
    // 接頭辞を延ばした名前の記事。履歴一覧に混ざらないことを確かめる。
    const decoy = historyRefName(`${article}2`, lifecycleIds[0]);

    // 1 回で送れる ref 数の上限（前回の項目8）を見るため、まず全件を 1 回で送る。
    let res = await updateRefs([
      ...updates,
      { name: decoy, beforeOid: ZERO_OID, afterOid: mainOid },
    ]);
    observe("項目8", `${updates.length + 1} 件の ref を 1 回の updateRefs で作成できるか`, {
      accepted: !res.errors,
      errors: res.errors,
    });

    if (res.errors) {
      const created = await listRefs(historyRefPrefix(article));
      record("項目8", "拒否されたときは 1 件も作成されない", 0, created.refs.length);

      for (let i = 0; i < updates.length; i += DELETE_BATCH) {
        res = await updateRefs(updates.slice(i, i + DELETE_BATCH));
        if (res.errors) throw new Error(`履歴 ref の作成に失敗: ${JSON.stringify(res.errors)}`);
      }
      await updateRefs([{ name: decoy, beforeOid: ZERO_OID, afterOid: mainOid }]);
    }

    const listed = await listRefs(historyRefPrefix(article));
    const names = listed.refs.map((ref) => ref.name);
    record(
      "履歴一覧",
      `${MANY_HISTORY_COUNT} 件の履歴を 1 回の REST で全件取得でき、名前で並べるとライフサイクルの開始順になる`,
      lifecycleIds,
      names.toSorted(),
    );
    observe("履歴一覧", "REST matching-refs の応答の形", {
      count: names.length,
      alreadySorted: JSON.stringify(names) === JSON.stringify(names.toSorted()),
      hasLinkHeader: listed.hasLinkHeader,
    });
    observe("読み取り", "GraphQL の refs(refPrefix:) で同じ履歴を一覧できるか", {
      count: (await listRefsByGraphql(historyRefPrefix(article))).refs.length,
    });
  }

  // 項目10 の残り：記事IDを変換した ref 名が GitHub で使えるか。名前の長さと Unicode の正規化形。
  async function refNameScenarios() {
    const ids = {
      日本語と空白: `blog/${marker} 日本語の記事 タイトル と 空白.md`,
      "git が拒否する記号と %": `blog/${marker} a:b?c*[d]^~\\100%.md`,
      "先頭のドットと @{": `blog/.${marker}@{1}.md`,
    };

    for (const [label, id] of Object.entries(ids)) {
      const draft = draftRefName(id);
      const res = await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: mainOid }]);
      const listed = await listRefs("refs/heads/draft/blog/");
      record(
        "項目10",
        `${label}を含む記事IDの下書き ref を作成し、同じ名前で読み直せる`,
        { oid: mainOid, listedByExactName: true },
        {
          oid: await readRef(draft),
          listedByExactName: listed.refs.some(
            (ref) => `refs/heads/draft/blog/${ref.name}` === draft,
          ),
        },
        { errors: res.errors },
      );
    }

    // 正規化形だけが違う同じ見た目のファイル名。別の ref として扱われるか、同じ ref に寄せられるか。
    const nfc = `blog/${marker}-が.md`.normalize("NFC");
    const nfd = nfc.normalize("NFD");
    const nfdTarget = await openLifecycle(nfd, createLifecycleId());
    const nfcRes = await updateRefs([
      { name: draftRefName(nfc), beforeOid: ZERO_OID, afterOid: mainOid },
    ]);
    const nfdRes = await updateRefs([
      { name: draftRefName(nfd), beforeOid: ZERO_OID, afterOid: nfdTarget },
    ]);
    observe("項目10", "NFC と NFD の同じ見た目の記事IDは別の ref になるか", {
      nfcCreated: !nfcRes.errors,
      nfdCreated: !nfdRes.errors,
      nfc:
        (await readRef(draftRefName(nfc))) === mainOid ? "main" : await readRef(draftRefName(nfc)),
      nfd:
        (await readRef(draftRefName(nfd))) === nfdTarget ? "own" : await readRef(draftRefName(nfd)),
      errors: [...(nfcRes.errors ?? []), ...(nfdRes.errors ?? [])],
    });

    // 名前の長さの上限。1 回目の実行で、ファイル名の部分（ref 名の 1 要素）が 199 バイトなら通り、
    // 254 バイトなら拒否された。その間を詰める。履歴 ref ではこの要素がディレクトリになるので別に試す。
    const byteTargets = [220, 240, 245, 250, 251, 253];
    const probes = [
      ...byteTargets.map((bytes) => ["下書き ref", "x".repeat(bytes - marker.length - 3)]),
      // marker は 21 バイトなので、残り 225 バイトを 3 バイトの文字で埋めて 249 バイトにする。
      ["下書き ref", "あ".repeat(75)],
      ...[240, 250, 251].map((bytes) => ["履歴 ref", "x".repeat(bytes - marker.length - 3)]),
    ];

    for (const [kind, stem] of probes) {
      const id = `blog/${marker}${stem}.md`;
      const fileBytes = Buffer.byteLength(id.split("/")[1]);
      const name =
        kind === "下書き ref" ? draftRefName(id) : historyRefName(id, createLifecycleId());
      const res = await updateRefs([{ name, beforeOid: ZERO_OID, afterOid: mainOid }]);
      observe(
        "項目10",
        `ファイル名の要素が ${fileBytes} バイトの${kind}${stem.startsWith("あ") ? "（日本語）" : ""}`,
        {
          created: (await readRef(name)) === mainOid,
          refNameBytes: Buffer.byteLength(name),
          errors: res.errors?.map((error) => error.type ?? "汎用エラー"),
        },
      );
    }
  }

  // この実行で作成を送った ref のうち、残っているものを消す。main は触らない。
  async function cleanUp() {
    const targets = [];
    for (const prefix of ["refs/heads/draft/", "refs/history/"]) {
      const { refs } = await listRefs(prefix);
      targets.push(
        ...refs
          .map((ref) => ({ name: `${prefix}${ref.name}`, beforeOid: ref.oid, afterOid: ZERO_OID }))
          .filter((ref) => createdRefNames.has(ref.name)),
      );
    }

    const failures = [];
    for (let i = 0; i < targets.length; i += DELETE_BATCH) {
      const res = await updateRefs(targets.slice(i, i + DELETE_BATCH));
      if (res.errors) failures.push(...res.errors);
    }

    let left = 0;
    for (const prefix of ["refs/heads/draft/", "refs/history/"]) {
      const { refs } = await listRefs(prefix);
      left += refs.filter((ref) => createdRefNames.has(`${prefix}${ref.name}`)).length;
    }
    console.log(`後片付け：${targets.length} 件を削除、残り ${left} 件`);

    if (failures.length > 0 || left > 0) {
      throw new Error(`テスト用の ref が ${left} 件残った: ${JSON.stringify(failures)}`);
    }
  }
}

main().catch((error) => {
  console.error(redact(error.stack ?? error));
  process.exit(1);
});
