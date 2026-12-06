#!/usr/bin/env node
// PoC: GitHub GraphQL `updateRefs` を下書き同期・公開・履歴 ref の競合制御に使えるか確かめる。
// 調査と確認項目は docs/research/github-graphql-update-refs.md を参照。
//
// PoC 専用のテストリポジトリにだけ書き込む。本番の portfolio-content には向けない。
// 秘密鍵・トークン・リポジトリ名は出力しない（このリポジトリは Public）。
// 秘密鍵はファイルでなく環境変数で受け取る。1Password の `op run` から渡し、ディスクに置かないため。
import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";

const API = "https://api.github.com";
const ZERO_OID = "0".repeat(40);

// GitHub は書き込み系リクエストを 1 秒以上空けるよう求めている（二次レート制限）。
const WRITE_INTERVAL_MS = 1100;

const env = readEnv();
const runId = new Date().toISOString().replace(/[-:.TZ]/g, "");
const results = [];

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

// ---- 認証 ----

async function createAppJwt() {
  // GitHub が発行する鍵は PKCS#1 形式なので、jose の importPKCS8 ではなく node:crypto で読む。
  const key = createPrivateKey(env.privateKey);
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(key);
}

async function createInstallationToken() {
  const appJwt = await createAppJwt();
  const appHeaders = { authorization: `Bearer ${appJwt}`, accept: "application/vnd.github+json" };

  const installation = await fetchJson(`${API}/repos/${env.owner}/${env.repo}/installation`, {
    headers: appHeaders,
  });

  // ADR-038 の初期権限に絞ったトークンで試す。App 側の権限が広くても、ここで狭める。
  const token = await fetchJson(`${API}/app/installations/${installation.body.id}/access_tokens`, {
    method: "POST",
    headers: appHeaders,
    body: JSON.stringify({
      repositories: [env.repo],
      permissions: { contents: "write", metadata: "read" },
    }),
  });

  return token.body.token;
}

// ---- API 呼び出し ----

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;

  if (!response.ok) {
    throw new Error(
      `${init?.method ?? "GET"} ${redact(url)} -> ${response.status} ${redact(text)}`,
    );
  }

  return { status: response.status, headers: response.headers, body };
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

    // 拒否は HTTP 200 の errors で返ることを確かめた。それ以外の HTTP エラーを拒否と取り違えないよう止める。
    if (!response.ok) {
      throw new Error(`POST /graphql -> ${response.status} ${redact(await response.text())}`);
    }

    const body = await response.json();

    return {
      status: response.status,
      rateLimitUsed: Number(response.headers.get("x-ratelimit-used")),
      data: body.data,
      // 拒否の理由を区別できるかを記録するため、HTTP ステータスも残す（調査メモの項目4）。
      errors: body.errors?.map((error) => ({
        httpStatus: response.status,
        type: error.type,
        message: redact(error.message),
      })),
    };
  }

  async function rest(method, path, body) {
    return fetchJson(`${API}/repos/${env.owner}/${env.repo}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // ref の確認は GraphQL と独立した REST で行い、updateRefs の成否表示だけに頼らない。
  async function readRef(name) {
    const response = await fetch(
      `${API}/repos/${env.owner}/${env.repo}/git/ref/${name.replace(/^refs\//, "")}`,
      {
        headers,
      },
    );
    if (response.status === 404) return null;

    // 404 以外の失敗を「ref がない」と扱うと、削除を期待する検証が誤って通るため止める。
    if (!response.ok) {
      throw new Error(`GET ref ${name} -> ${response.status} ${redact(await response.text())}`);
    }

    const body = await response.json();
    // 前方一致で別の ref が返ることがあるため、名前が一致するときだけ採用する。
    return !Array.isArray(body) && body.ref === name ? body.object.sha : null;
  }

  return { graphql, rest, readRef };
}

const UPDATE_REFS = `
  mutation ($repositoryId: ID!, $refUpdates: [RefUpdate!]!) {
    updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) { clientMutationId }
  }
`;

// ---- 検証の記録 ----

function record(item, title, expected, actual, detail = {}) {
  const passed = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ item, title, passed, expected, actual, ...detail });
  console.log(`${passed ? "PASS" : "FAIL"} [${item}] ${title}`);
  if (!passed)
    console.log(`     expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (detail.errors) console.log(`     errors=${JSON.stringify(detail.errors)}`);
}

// ---- シナリオ ----

async function main() {
  const token = await createInstallationToken();
  const github = createClient(token);

  const repoInfo = await github.graphql(
    `query ($owner: String!, $name: String!) {
      rateLimit { cost }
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
  const treeOid = repoInfo.data.repository.ref.target.tree.oid;
  console.log(`run=${runId} main=${mainOid.slice(0, 7)} queryCost=${repoInfo.data.rateLimit.cost}`);

  async function updateRefs(refUpdates) {
    const result = await github.graphql(UPDATE_REFS, { repositoryId, refUpdates });
    await sleep(WRITE_INTERVAL_MS);
    return result;
  }

  // 下書きの保存に見立てた、木を変えないコミットを作る。updateRefs はコミットを作らないため。
  async function createCommit(parent, message) {
    const commit = await github.rest("POST", "/git/commits", {
      message: `poc ${runId}: ${message}`,
      tree: treeOid,
      parents: [parent],
    });
    await sleep(WRITE_INTERVAL_MS);
    return commit.body.sha;
  }

  const draft = `refs/heads/draft/poc/${runId}`;
  const other = `refs/heads/draft/poc/${runId}-other`;
  const history = `refs/history/poc/${runId}/1`;
  const historyPublish = `refs/history/poc/${runId}/2`;
  const historyStale = `refs/history/poc/${runId}/3`;

  try {
    await runScenarios();
  } finally {
    // 途中で失敗しても、この実行で作った main 以外の ref を消す。main はテストリポジトリなので進めたままにする。
    // 1 件の失敗で残りを諦めたり、シナリオ側の元の例外を上書きしたりしないよう、ref ごとに失敗を報告して続ける。
    for (const name of [draft, other, history, historyPublish, historyStale]) {
      await deleteRefIfPresent(name).catch((error) => {
        console.error(`後片付けに失敗: ${name}: ${redact(error.message ?? error)}`);
      });
    }
  }

  const failed = results.filter((r) => !r.passed).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  console.log(JSON.stringify({ runId, results }, null, 2));
  process.exitCode = failed > 0 ? 1 : 0;

  async function deleteRefIfPresent(name) {
    const oid = await github.readRef(name);
    if (!oid) return;

    const result = await updateRefs([{ name, beforeOid: oid, afterOid: ZERO_OID }]);
    if (result.errors) throw new Error(JSON.stringify(result.errors));
  }

  async function runScenarios() {
    // 基準3：Contents write + Metadata read のトークンで作成できるか。基準2：作成。
    let res = await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: mainOid }]);
    record(
      "基準2,3",
      "zero OID 条件で下書きブランチを作成できる",
      mainOid,
      await github.readRef(draft),
      {
        errors: res.errors,
        rateLimitUsed: res.rateLimitUsed,
      },
    );

    // 項目5：既存 ref に zero OID 条件で作成を送ると拒否される。
    const c1 = await createCommit(mainOid, "save 1");
    res = await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: c1 }]);
    record(
      "項目5",
      "既存 ref への zero OID 条件の作成は拒否される",
      { ref: mainOid, rejected: true },
      { ref: await github.readRef(draft), rejected: Boolean(res.errors) },
      {
        errors: res.errors,
      },
    );

    // 条件付き更新（自動保存）。
    res = await updateRefs([{ name: draft, beforeOid: mainOid, afterOid: c1 }]);
    record("項目3", "beforeOid 一致なら更新できる", c1, await github.readRef(draft), {
      errors: res.errors,
    });

    // 古い beforeOid では拒否される。
    const c2 = await createCommit(c1, "save 2");
    res = await updateRefs([{ name: draft, beforeOid: mainOid, afterOid: c2 }]);
    record(
      "項目3",
      "beforeOid 不一致なら拒否される",
      { ref: c1, rejected: true },
      { ref: await github.readRef(draft), rejected: Boolean(res.errors) },
      { errors: res.errors },
    );

    // 基準1：1 件でも条件が合わなければ、ほかの ref も変わらない。
    await updateRefs([{ name: other, beforeOid: ZERO_OID, afterOid: mainOid }]);
    res = await updateRefs([
      { name: draft, beforeOid: c1, afterOid: c2 },
      { name: other, beforeOid: c1, afterOid: c2 },
    ]);
    record(
      "基準1",
      "複数 ref の更新で 1 件が不一致なら全体が拒否される",
      { draft: c1, other: mainOid, rejected: true },
      {
        draft: await github.readRef(draft),
        other: await github.readRef(other),
        rejected: Boolean(res.errors),
      },
      { errors: res.errors },
    );

    // non fast-forward（force 省略）。
    res = await updateRefs([{ name: draft, beforeOid: c1, afterOid: mainOid }]);
    record(
      "項目3",
      "force なしの non fast-forward は拒否される",
      { ref: c1, rejected: true },
      { ref: await github.readRef(draft), rejected: Boolean(res.errors) },
      { errors: res.errors },
    );

    // 基準4：refs/heads/ の外に履歴用 ref を作成できるか。
    res = await updateRefs([{ name: history, beforeOid: ZERO_OID, afterOid: c1 }]);
    record(
      "基準4",
      "refs/heads/ の外（refs/history/...）に ref を作成できる",
      c1,
      await github.readRef(history),
      {
        errors: res.errors,
      },
    );

    // 項目17：同じ beforeOid の更新を同時に送ると、片方だけ成功する。
    const c3a = await createCommit(c1, "device A");
    const c3b = await createCommit(c1, "device B");
    const [resA, resB] = await Promise.all([
      github.graphql(UPDATE_REFS, {
        repositoryId,
        refUpdates: [{ name: draft, beforeOid: c1, afterOid: c3a }],
      }),
      github.graphql(UPDATE_REFS, {
        repositoryId,
        refUpdates: [{ name: draft, beforeOid: c1, afterOid: c3b }],
      }),
    ]);
    await sleep(WRITE_INTERVAL_MS);
    const afterRace = await github.readRef(draft);
    const winners = [
      { result: resA, oid: c3a },
      { result: resB, oid: c3b },
    ].filter(({ result }) => !result.errors);
    record(
      "項目17",
      "同時更新は 1 件だけ成功し、成功した側の値が残る",
      { successes: 1, refIsWinner: true },
      { successes: winners.length, refIsWinner: winners[0]?.oid === afterRace },
      { errors: [...(resA.errors ?? []), ...(resB.errors ?? [])] },
    );
    const draftHead = afterRace;

    // 公開：main を進め、履歴 ref を作り、下書きを消す 3 件を 1 回で送る（ADR-040, ADR-045）。
    // 失敗ケースを先に試す。直前に下書きが進んでいたら、3 件とも変わらない。
    const publishCommit = await createCommit(mainOid, "publish");
    const draftAdvanced = await createCommit(draftHead, "save after publish prepared");
    await updateRefs([{ name: draft, beforeOid: draftHead, afterOid: draftAdvanced }]);

    res = await updateRefs([
      { name: "refs/heads/main", beforeOid: mainOid, afterOid: publishCommit },
      { name: historyPublish, beforeOid: ZERO_OID, afterOid: draftHead },
      { name: draft, beforeOid: draftHead, afterOid: ZERO_OID },
    ]);
    record(
      "基準1",
      "公開準備後に下書きが進んでいたら、main・履歴・下書きのどれも変わらない",
      { main: mainOid, history: null, draft: draftAdvanced, rejected: true },
      {
        main: await github.readRef("refs/heads/main"),
        history: await github.readRef(historyPublish),
        draft: await github.readRef(draft),
        rejected: Boolean(res.errors),
      },
      { errors: res.errors },
    );

    // 成功ケース。基準2：同じ呼び出しで下書きを削除できる（項目6：force なし）。
    res = await updateRefs([
      { name: "refs/heads/main", beforeOid: mainOid, afterOid: publishCommit },
      { name: historyPublish, beforeOid: ZERO_OID, afterOid: draftAdvanced },
      { name: draft, beforeOid: draftAdvanced, afterOid: ZERO_OID },
    ]);
    record(
      "基準1,2",
      "main 更新・履歴 ref 作成・下書き削除を 1 回でまとめて行える",
      { main: publishCommit, history: draftAdvanced, draft: null },
      {
        main: await github.readRef("refs/heads/main"),
        history: await github.readRef(historyPublish),
        draft: await github.readRef(draft),
      },
      { errors: res.errors, rateLimitUsed: res.rateLimitUsed },
    );

    // 項目19：削除後に同じ名前・同じ OID で作り直すと、古い公開準備の条件が一致してしまう。
    // main は動かさず、旧世代向けの「履歴確保＋下書き削除」が新世代の下書きに通ってしまうかを見る。
    res = await updateRefs([{ name: draft, beforeOid: ZERO_OID, afterOid: draftAdvanced }]);
    record(
      "項目19",
      "前提：削除した下書きを同じ名前・同じ OID で作り直せる",
      draftAdvanced,
      await github.readRef(draft),
      { errors: res.errors },
    );
    res = await updateRefs([
      { name: historyStale, beforeOid: ZERO_OID, afterOid: draftAdvanced },
      { name: draft, beforeOid: draftAdvanced, afterOid: ZERO_OID },
    ]);
    record(
      "項目19",
      "作り直した下書きにも旧世代の条件が一致し、削除されてしまう（OID では世代を区別できない）",
      null,
      await github.readRef(draft),
      { errors: res.errors },
    );
  }
}

main().catch((error) => {
  console.error(redact(error.stack ?? error));
  process.exit(1);
});
