// Model checking of the real article store: every order in which the ref reads
// and ref updates of several devices can reach GitHub is executed.
//
// A state is the refs plus every answer each device has received. A device is a
// deterministic function of its answers, so a state seen before needs no second
// visit. Breadth first, so the first counterexample of each kind is a shortest one.
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import { FakeGitHub } from "../../../apps/cms/tests/fake-github";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import type { GitHubGateway, RefUpdate } from "@/server/github/gateway";
import {
  draftRefName,
  historyRefPrefix,
  lifecycleIdOf,
  parseHistoryRefName,
  ZERO_OID,
} from "@/server/github/ref-names";

export const ARTICLE_ID = "blog/a.md";
const MAIN_REF = "refs/heads/main";
const DRAFT_REF = draftRefName(ARTICLE_ID);
const MAIN_ARTICLES = "main の記事を読む";
const WEB: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const ARTICLE = [
  "---",
  "title: A",
  "slug: a",
  "category: tech",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "base",
  "",
].join("\n");

/** `open` reads the article again, as a device does after polling or a conflict. */
export type Operation = "open" | "save" | "publish" | "discard" | "delete";

export interface Scenario {
  name: string;
  /** Whether a draft already exists when the devices open the article. */
  startsWithDraft: boolean;
  /** What each device does after opening the article; it stops at its first error. */
  devices: Record<string, Operation[]>;
}

export interface Violation {
  /** Stable name of the broken rule and of how it broke; known findings are matched on it. */
  kind: string;
  steps: string[];
}

export interface Exploration {
  states: number;
  /** The shortest counterexample of each kind. */
  violations: Map<string, Violation>;
}

interface PendingCall {
  device: string;
  label: string;
  updates: RefUpdate[] | null;
  run(loseResponse: boolean): void;
}

/** Commit contents to a number that does not depend on the order commits were created in. */
const commitNumbers = new Map<string, number>();

function commitNumber(github: FakeGitHub, oid: string): number {
  const commit = github.commits.get(oid);
  if (!commit) {
    return 0;
  }
  const parent = commit.parentOid === null ? null : commitNumber(github, commit.parentOid);
  const content = JSON.stringify([parent, commit.message, [...commit.files]]);
  const known = commitNumbers.get(content) ?? commitNumbers.size + 1;
  commitNumbers.set(content, known);
  return known;
}

/** Every save appends a line no other save writes, so lines tell what its author had seen. */
function linesOf(file: string | undefined): string[] {
  return file === undefined ? [] : (file.split("\n---\n")[1] ?? "").split("\n").filter(Boolean);
}

function missingLines(before: string | undefined, after: string | undefined): string[] {
  const kept = new Set(linesOf(after));
  return linesOf(before).filter((line) => !kept.has(line));
}

/** Suspends every call that reads or writes a ref. The others only touch immutable Git objects. */
function gatewayOf(
  device: string,
  github: FakeGitHub,
  pending: PendingCall[],
  answers: Map<string, string>,
): GitHubGateway {
  let calls = 0;

  const suspend = <T>(label: string, updates: RefUpdate[] | null, call: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      calls += 1;
      const callId = `${device}${calls}`;
      const record = (answer: unknown) => {
        const text = JSON.stringify(answer) ?? "ok";
        answers.set(
          callId,
          text.replace(/"([0-9a-f]{40})"/g, (_, oid: string) => `${commitNumber(github, oid)}`),
        );
      };

      pending.push({
        device,
        label,
        updates,
        run(loseResponse) {
          if (loseResponse) {
            github.faults.push("lose-response");
          }
          call().then(
            (value) => {
              // `committedDate` is the wall clock; nothing the store decides depends on it.
              record(label === MAIN_ARTICLES ? github.refs.get(MAIN_REF) : value);
              resolve(value);
            },
            (error: { kind?: string }) => {
              record(`error:${error.kind}`);
              reject(error);
            },
          );
        },
      });
    });

  return {
    readRef: (name) => suspend(`${name} を読む`, null, () => github.readRef(name)),
    listRefs: (prefix) => suspend(`${prefix}* を読む`, null, () => github.listRefs(prefix)),
    readSyncState: () => suspend("main と下書きの一覧を読む", null, () => github.readSyncState()),
    readMainArticles: () => suspend(MAIN_ARTICLES, null, () => github.readMainArticles()),
    updateRefs: (updates) =>
      suspend(`ref を更新する（${updates.map(({ name }) => name).join("、")}）`, updates, () =>
        github.updateRefs(updates),
      ),
    readFiles: (requests) => github.readFiles(requests),
    listCommits: (headOid, page) => github.listCommits(headOid, page),
    createCommit: (commit) => github.createCommit(commit),
    listRunsForCommit: (commitSha) => github.listRunsForCommit(commitSha),
  };
}

/** Lets every promise that can settle without another gateway call settle. */
function settle() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Every text reachable from any ref. Git keeps these; anything else is lost. */
function reachableBodies(github: FakeGitHub): Set<string> {
  const bodies = new Set<string>();
  for (const headOid of github.refs.values()) {
    for (let oid: string | null = headOid; oid !== null; oid = github.parentOf(oid)) {
      const file = github.commits.get(oid)?.files.get(ARTICLE_ID);
      bodies.add(linesOf(file).join("\n"));
    }
  }
  return bodies;
}

/** A clock of its own per device, so that lifecycle IDs repeat exactly when a run is replayed. */
function clockOf(deviceIndex: number) {
  let reads = 0;
  return () => {
    reads += 1;
    return new Date(Date.UTC(2026, 0, 2 + deviceIndex, 0, 0, reads));
  };
}

/** Replays `choices` from the start; returns the state they lead to and what can happen next. */
async function replay(scenario: Scenario, choices: number[]) {
  const github = new FakeGitHub({ [ARTICLE_ID]: ARTICLE });
  const setup = createGitHubArticleHandlers(github, { now: clockOf(0) });
  let opened = await setup.getArticle(WEB, { id: ARTICLE_ID, ref: "draft" });
  if (scenario.startsWithDraft) {
    opened = await setup.updateArticle(WEB, {
      id: ARTICLE_ID,
      revision: opened.revision,
      body: `${opened.body}draft\n`,
    });
  }

  const pending: PendingCall[] = [];
  const answers = new Map<string, string>();
  const steps: string[] = [];
  const violations: Violation[] = [];
  const acceptedBodies: string[] = [];
  const doing = new Map<string, Operation>();
  /** The text on each device's screen, which is what its publish button promises. */
  const onScreen = new Map<string, string>();
  /** Which device wrote each draft head, so that only its own draft may be taken back. */
  const draftWriters = new Map<string, string>();
  /** The draft head each device's current save wrote, if any. */
  const headsOfCurrentSave = new Map<string, string>();
  /** First saves that replaced unseen text and have not answered yet; a 409 takes them back. */
  const unansweredFirstSaves = new Set<string>();
  let responsesLost = 0;

  const report = (kind: string) => violations.push({ kind, steps: [...steps] });

  const runDevice = async (device: string, operations: Operation[], api: CmsApiHandlers) => {
    let { body, revision } = opened;
    for (const [index, operation] of operations.entries()) {
      doing.set(device, operation);
      onScreen.set(device, `\n---\n${body}`);
      const input = { id: ARTICLE_ID, revision };
      try {
        if (operation === "open") {
          ({ body, revision } = await api.getArticle(WEB, { id: ARTICLE_ID, ref: "draft" }));
        } else if (operation === "save") {
          unansweredFirstSaves.delete(device);
          headsOfCurrentSave.delete(device);
          const saved = await api.updateArticle(WEB, {
            ...input,
            body: `${body}${device}${index}\n`,
          });
          if (unansweredFirstSaves.has(device)) {
            report("unseen-text-replaced/first-save");
          }
          ({ body, revision } = saved);
          acceptedBodies.push(linesOf(`\n---\n${body}`).join("\n"));
        } else if (operation === "publish") {
          await api.publishArticle(WEB, input);
        } else if (operation === "discard") {
          await api.discardDraft(WEB, input);
        } else {
          await api.deleteArticle(WEB, input);
        }
        steps.push(`${device}: ${operation} に成功の応答`);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === undefined) {
          throw error;
        }
        steps.push(`${device}: ${operation} に ${code}`);
        const draftOid = github.refs.get(DRAFT_REF);
        if (
          operation === "save" &&
          draftOid !== undefined &&
          draftOid === headsOfCurrentSave.get(device)
        ) {
          report("refused-save-left-draft");
        }
        return;
      }
    }
  };

  // Anything but an API error is a bug in the checker and must not pass silently.
  const crashes: unknown[] = [];
  Object.entries(scenario.devices).forEach(([device, operations], index) => {
    const api = createGitHubArticleHandlers(gatewayOf(device, github, pending, answers), {
      now: clockOf(index + 1),
      sleep: async () => {},
    });
    runDevice(device, operations, api).catch((error: unknown) => crashes.push(error));
  });

  const checkUpdate = (call: PendingCall, before: Map<string, string>) => {
    const fileIn = (refs: Map<string, string>, name: string) => {
      const oid = refs.get(name);
      return oid === undefined ? undefined : github.commits.get(oid)?.files.get(ARTICLE_ID);
    };
    const operation = doing.get(call.device);

    const draftBefore = before.get(DRAFT_REF);
    const draftAfter = github.refs.get(DRAFT_REF);
    const takesOwnDraftBack =
      draftBefore !== undefined &&
      draftAfter === undefined &&
      draftWriters.get(draftBefore) === call.device;

    if (operation === "save" && draftAfter !== undefined) {
      draftWriters.set(draftAfter, call.device);
      headsOfCurrentSave.set(call.device, draftAfter);
    }
    if (operation === "save" && !takesOwnDraftBack) {
      const replaced = fileIn(before, draftBefore === undefined ? MAIN_REF : DRAFT_REF);
      if (missingLines(replaced, fileIn(github.refs, DRAFT_REF)).length > 0) {
        if (draftBefore === undefined) {
          unansweredFirstSaves.add(call.device);
        } else {
          report("unseen-text-replaced/save-on-draft");
        }
      }
    }

    if (operation === "publish") {
      const published = fileIn(github.refs, MAIN_REF);
      if (linesOf(published).join("\n") !== linesOf(onScreen.get(call.device)).join("\n")) {
        report("unseen-text-published");
      }

      const replaced = fileIn(before, MAIN_REF);
      if (missingLines(replaced, fileIn(github.refs, MAIN_REF)).length > 0) {
        report("unseen-text-replaced/publish");
      }
    }
  };

  const checkState = () => {
    const reachable = reachableBodies(github);
    if (acceptedBodies.some((body) => !reachable.has(body))) {
      report("accepted-save-lost");
    }

    const draftOid = github.refs.get(DRAFT_REF);
    const lifecycleId = draftOid === undefined ? null : lifecycleIdOf(github.messageAt(draftOid));
    const closed = [...github.refs.keys()]
      .filter((name) => name.startsWith(historyRefPrefix(ARTICLE_ID)))
      .map((name) => parseHistoryRefName(name)?.lifecycleId);
    if (lifecycleId !== null && closed.includes(lifecycleId)) {
      report(`closed-lifecycle-reopened/${responsesLost > 0 ? "after-lost-response" : "plain"}`);
    }
  };

  const optionsNow = () =>
    pending.flatMap((call) => [
      { call, loseResponse: false },
      ...(call.updates !== null && responsesLost === 0 ? [{ call, loseResponse: true }] : []),
    ]);

  await settle();
  for (const choice of choices) {
    const option = optionsNow()[choice];
    if (!option) {
      throw new Error("The run is not deterministic: a recorded choice no longer exists.");
    }

    const { call, loseResponse } = option;
    pending.splice(pending.indexOf(call), 1);
    const before = new Map(github.refs);
    const operation = doing.get(call.device);
    responsesLost += loseResponse ? 1 : 0;
    call.run(loseResponse);

    const applied = call.updates?.every(
      ({ name, afterOid }) => (github.refs.get(name) ?? ZERO_OID) === afterOid,
    );
    const result = call.updates === null ? "" : applied ? " → 反映" : " → 拒否";
    const lost = loseResponse ? "（応答は届かない）" : "";
    steps.push(`${call.device}: [${operation}] ${call.label}${result}${lost}`);

    if (applied) {
      checkUpdate(call, before);
    }
    await settle();
    checkState();
    if (crashes.length > 0) {
      throw crashes[0];
    }
  }

  const refs = [...github.refs].map(([name, oid]) => [name, commitNumber(github, oid)]).sort();
  return {
    key: JSON.stringify([refs, [...answers].sort(), responsesLost]),
    optionCount: optionsNow().length,
    violations,
  };
}

export async function explore(scenario: Scenario): Promise<Exploration> {
  const randomValues = crypto.getRandomValues;
  // Lifecycle IDs end in random characters; fixed ones make equal states compare equal.
  crypto.getRandomValues = (array) => array;

  try {
    const seen = new Set<string>();
    const violations = new Map<string, Violation>();
    const queue: number[][] = [[]];

    for (const choices of queue) {
      const state = await replay(scenario, choices);
      for (const violation of state.violations) {
        if (!violations.has(violation.kind)) {
          violations.set(violation.kind, violation);
        }
      }
      if (seen.has(state.key)) {
        continue;
      }
      seen.add(state.key);
      for (let option = 0; option < state.optionCount; option += 1) {
        queue.push([...choices, option]);
      }
    }
    return { states: seen.size, violations };
  } finally {
    crypto.getRandomValues = randomValues;
  }
}
