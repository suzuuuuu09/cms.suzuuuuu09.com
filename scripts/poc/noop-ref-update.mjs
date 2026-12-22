#!/usr/bin/env node
// PoC: 値の変わらない ref 更新を `updateRefs` の条件として使えるか（ADR-101 の残る隙間）と、
// main のルールセット違反が拒否されるかを確かめる。
// 結果は docs/research/github-graphql-update-refs.md の4回目を参照。
//
// PoC 専用のテストリポジトリにだけ書き込む。途中で失敗しても、一時ブランチを消し、main を元の OID に戻す。
// トークン・秘密鍵・リポジトリ名は出力しない（このリポジトリは Public）。
// POC_GITHUB_TOKEN があればそれを、なければ GitHub App の環境変数（update-refs.mjs と同じ）を使う。
import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";

const API = "https://api.github.com";
const ZERO_OID = "0".repeat(40);
const MAIN = "refs/heads/main";
// GitHub は書き込み系リクエストを 1 秒以上空けるよう求めている（二次レート制限）。
const WRITE_INTERVAL_MS = 1100;
// push の workflow は、更新から数秒遅れて一覧に現れる。
const ACTIONS_WAIT_MS = 60_000;

const { POC_GITHUB_OWNER: owner, POC_GITHUB_REPO: repo } = process.env;
// 名前に poc を含まないリポジトリは、本番の取り違えとみなして止める。
if (!owner || !repo?.includes("poc")) {
  console.error("POC_GITHUB_OWNER と POC_GITHUB_REPO に、PoC 専用のリポジトリを指定する。");
  process.exit(2);
}

const token = process.env.POC_GITHUB_TOKEN ?? (await createInstallationToken());
console.log(`トークン: ${process.env.POC_GITHUB_TOKEN ? "利用者" : "GitHub App"}`);

const prefix = `refs/heads/poc-noop-${Date.now()}`;
let failed = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function createInstallationToken() {
  const { POC_GITHUB_APP_ID: appId, POC_GITHUB_APP_KEY: privateKey } = process.env;
  if (!appId || !privateKey) {
    console.error("POC_GITHUB_TOKEN か、POC_GITHUB_APP_ID と POC_GITHUB_APP_KEY が要る。");
    process.exit(2);
  }
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .sign(createPrivateKey(privateKey));

  const installation = await request("GET", `/repos/${owner}/${repo}/installation`, jwt);
  const issued = await request("POST", `/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: [repo],
  });
  return issued.token;
}

async function request(method, path, bearer, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${bearer}`,
      "user-agent": "updaterefs-poc",
    },
    body: body && JSON.stringify(body),
  });
  if (response.status === 404 && method === "GET") {
    return null;
  }
  if (!response.ok) {
    throw new Error(`${method} が HTTP ${response.status} を返した`);
  }
  return response.json();
}

const rest = (method, path, body) => request(method, `/repos/${owner}/${repo}${path}`, token, body);

async function readRef(name) {
  return (await rest("GET", `/git/ref/${name.replace("refs/", "")}`))?.object.sha ?? null;
}

async function updateRefs(refUpdates) {
  await sleep(WRITE_INTERVAL_MS);
  const { errors } = await request("POST", "/graphql", token, {
    query: "mutation ($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
    variables: { input: { repositoryId, refUpdates } },
  });
  const message = errors?.[0]?.message.replaceAll(owner, "<owner>").replaceAll(repo, "<repo>");
  return errors ? `拒否（type: ${errors[0].type ?? "なし"}、${message.slice(0, 90)}）` : "成功";
}

function check(name, passed, detail) {
  failed ||= !passed;
  console.log(`${passed ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

async function cleanUp() {
  const mainNow = await readRef(MAIN);
  if (mainNow === orphanOid) {
    const restored = await updateRefs([
      { name: MAIN, beforeOid: mainNow, afterOid: head, force: true },
    ]);
    check("main を元の OID に戻す", (await readRef(MAIN)) === head, restored);
  } else if (mainNow !== head) {
    // この PoC が作った値でなければ、戻すと他の人のコミットを捨ててしまう。
    check("main を元の OID に戻す", false, "他の更新で main が進んだため、触らずに残した");
  }

  for (const name of [current, stale]) {
    const oid = await readRef(name);
    if (oid) {
      console.log(`後始末: ${await updateRefs([{ name, beforeOid: oid, afterOid: ZERO_OID }])}`);
    }
  }
}

// 手元の時計がずれていても見落とさないよう、時刻ではなく最新の実行の ID で比べる。
async function readLatestRunId() {
  const { workflow_runs: runs } = await rest("GET", "/actions/runs?branch=main&per_page=1");
  return runs[0]?.id ?? null;
}

const repositoryId = (await rest("GET", "")).node_id;
const head = await readRef(MAIN);
const headCommit = await rest("GET", `/git/commits/${head}`);
const older = headCommit.parents[0].sha;
const latestRunId = await readLatestRunId();
let orphanOid;

const current = `${prefix}/current`;
const stale = `${prefix}/stale`;

try {
  const accepted = await updateRefs([
    { name: MAIN, beforeOid: head, afterOid: head },
    { name: current, beforeOid: ZERO_OID, afterOid: head },
  ]);
  check(
    "main が今の値なら、値の変わらない更新と一緒に下書きを作れる",
    accepted === "成功" && (await readRef(current)) === head && (await readRef(MAIN)) === head,
    accepted,
  );

  const refused = await updateRefs([
    { name: MAIN, beforeOid: older, afterOid: older },
    { name: stale, beforeOid: ZERO_OID, afterOid: older },
  ]);
  check(
    "main が進んでいれば全件が拒否され、下書きができない",
    refused !== "成功" && (await readRef(stale)) === null && (await readRef(MAIN)) === head,
    refused,
  );

  const orphan = await rest("POST", "/git/commits", {
    message: "PoC: ルールセット違反の確認用（main の祖先ではない）",
    tree: headCommit.tree.sha,
    parents: [],
  });
  orphanOid = orphan.sha;
  const forced = await updateRefs([
    { name: MAIN, beforeOid: head, afterOid: orphanOid, force: true },
  ]);
  check(
    "main の force push はルールセットで拒否される",
    forced !== "成功" && (await readRef(MAIN)) === head,
    forced,
  );

  await sleep(ACTIONS_WAIT_MS);
  const triggered = (await readLatestRunId()) !== latestRunId;
  check(
    "値の変わらない更新では Actions が動かない",
    !triggered,
    triggered ? "新しい実行がある" : "新しい実行はない",
  );
} finally {
  await cleanUp();
}
process.exit(failed ? 1 : 0);
