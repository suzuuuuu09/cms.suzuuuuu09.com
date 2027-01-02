import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createArticleStoreHandlers } from "@/server/article-store";
import type { DraftsDatabase, DraftsPreparedStatement } from "@/server/d1/database";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { createMainJobs } from "@/server/d1/jobs";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { GitHubError, type GitHubGateway } from "@/server/github/gateway";
import { readSweepArticles } from "@/server/github/sweep-articles";
import { PUBLIC_COPY_GRACE_MS, PUBLICATION_DEADLINE_MS } from "@/server/r2/public-copies";
import { sweepPublicCopies } from "@/server/r2/public-copy-sweep";
import { useTestD1 } from "./d1-database";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";
import { FakeGitHub } from "./fake-github";
import { createFakePublicCopies } from "./fake-public-copies";
import { sha256Hex } from "./test-utils";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const MAIN_REF = "refs/heads/main";
const ARTICLE_ID = "blog/hello.md";
const OTHER_ID = "blog/other.md";
const ASSET_KEY = "assets/post-1700000000000-0123abcd.webp";
const OLD_TIMESTAMP = "2000-01-01T00:00:00.000Z";
const MAX_STEPS = 40;

const PUBLISHED_FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "category: tech",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Hello body.",
  "",
].join("\n");

const OTHER_FILE = [
  "---",
  "title: Other",
  "slug: other",
  "category: tech",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Other body.",
  "",
].join("\n");

const d1 = useTestD1();

afterEach(() => {
  vi.restoreAllMocks();
});

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

type StepGate = (info: { label: string; before: boolean }) => Promise<void>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function wrapDb(db: DraftsDatabase, gate: StepGate): DraftsDatabase {
  const rawStatements = new WeakMap<DraftsPreparedStatement, DraftsPreparedStatement>();
  const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    await gate({ label, before: true });
    const result = await run();
    await gate({ label, before: false });
    return result;
  };
  const wrapStatement = (sql: string, stmt: DraftsPreparedStatement): DraftsPreparedStatement => {
    const label = sql.trim().split(/\s+/)[0] ?? "sql";
    const wrapped: DraftsPreparedStatement = {
      bind: (...values) => wrapStatement(sql, stmt.bind(...values)),
      first: () => step(`db.first:${label}`, () => stmt.first()),
      all: () => step(`db.all:${label}`, () => stmt.all()),
      run: () => step(`db.run:${label}`, () => stmt.run()),
    };
    rawStatements.set(wrapped, stmt);
    return wrapped;
  };
  return {
    prepare: (sql) => wrapStatement(sql, db.prepare(sql)),
    batch: (statements) =>
      step("db.batch", () => db.batch(statements.map((stmt) => rawStatements.get(stmt) ?? stmt))),
  };
}

function wrapGateway(gateway: GitHubGateway, gate: StepGate): GitHubGateway {
  const step = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    await gate({ label, before: true });
    const result = await run();
    await gate({ label, before: false });
    return result;
  };
  return {
    readRef: (name) => step("gh.readRef", () => gateway.readRef(name)),
    listRefs: (prefix) => step("gh.listRefs", () => gateway.listRefs(prefix)),
    readSyncState: () => step("gh.readSyncState", () => gateway.readSyncState()),
    readMainArticles: () => step("gh.readMainArticles", () => gateway.readMainArticles()),
    readFiles: (requests) => step("gh.readFiles", () => gateway.readFiles(requests)),
    readTextFile: (commitOid, path) =>
      step("gh.readTextFile", () => gateway.readTextFile(commitOid, path)),
    listCommits: (headOid, page) =>
      step("gh.listCommits", () => gateway.listCommits(headOid, page)),
    createCommit: (commit) => step("gh.createCommit", () => gateway.createCommit(commit)),
    updateRefs: (updates, beforeSend) =>
      step("gh.updateRefs", () => gateway.updateRefs(updates, beforeSend)),
    containsCommit: (headOid, commitOid) =>
      step("gh.containsCommit", () => gateway.containsCommit(headOid, commitOid)),
    listRunsForCommit: (commitSha) =>
      step("gh.listRunsForCommit", () => gateway.listRunsForCommit(commitSha)),
  };
}

function makeHandlers(
  github: GitHubGateway,
  db: DraftsDatabase = d1.db,
  options: { sleep?: (ms: number) => Promise<void>; now?: () => Date } = {},
) {
  return createArticleStoreHandlers(github, db, {
    sleep: options.sleep ?? (async () => {}),
    now: options.now ?? (() => new Date("2027-01-02T00:00:00.000Z")),
  });
}

async function ageJobs() {
  await d1.db.prepare("UPDATE jobs SET created_at = ?").bind(OLD_TIMESTAMP).run();
}

async function setJobAge(seconds: number) {
  await d1.db
    .prepare("UPDATE jobs SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)")
    .bind(`-${seconds} seconds`)
    .run();
}

async function countRows(table: "drafts" | "versions" | "jobs", articleId?: string) {
  const row = articleId
    ? await d1.db
        .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE article_id = ?`)
        .bind(articleId)
        .first<{ count: number }>()
    : await d1.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function countMainCommits(github: FakeGitHub): Promise<number> {
  let count = 0;
  for (let oid: string | null = github.refs.get(MAIN_REF) ?? null; oid !== null;) {
    count += 1;
    oid = github.parentOf(oid);
  }
  return count;
}

async function insertJobRow(articleId: string, commitOid: string, parentOid: string) {
  await d1.db
    .prepare(
      `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, NULL, NULL, NULL, 'web', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    )
    .bind(articleId, commitOid, parentOid)
    .run();
}

async function prepareScenario(kind: "publish" | "delete", withDraft: boolean) {
  await d1.reset();
  const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE, [OTHER_ID]: OTHER_FILE });
  const plain = makeHandlers(github);
  let target = await plain.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
  if (withDraft) {
    target = await plain.updateArticle(web, {
      id: ARTICLE_ID,
      revision: target.revision,
      body: "Draft body.\n",
    });
  }
  const initialMainOid = github.refs.get(MAIN_REF) ?? "";
  const initialMainCommits = await countMainCommits(github);
  const initialDraftRow = await d1.db
    .prepare("SELECT revision, text FROM drafts WHERE article_id = ?")
    .bind(ARTICLE_ID)
    .first<{ revision: string; text: string }>();

  const runOp = (handlers: ReturnType<typeof makeHandlers>, revision: string) =>
    kind === "publish"
      ? handlers.publishArticle(web, { id: ARTICLE_ID, revision })
      : handlers.deleteArticle(web, { id: ARTICLE_ID, revision });

  return {
    github,
    plain,
    target,
    initialMainOid,
    initialMainCommits,
    initialDraftRow,
    runOp,
  };
}

function allTextsInCommits(github: FakeGitHub, articleId: string): Set<string> {
  const texts = new Set<string>();
  for (const commit of github.commits.values()) {
    const text = commit.files.get(articleId);
    if (text !== undefined) {
      texts.add(text);
    }
  }
  return texts;
}

describe("D1 publish and delete jobs", () => {
  const cases = [
    { kind: "publish" as const, withDraft: true },
    { kind: "publish" as const, withDraft: false },
    { kind: "delete" as const, withDraft: true },
    { kind: "delete" as const, withDraft: false },
  ];

  it.each(cases)(
    "settles cleanly when stopped at any step ($kind, withDraft=$withDraft)",
    async ({ kind, withDraft }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let stoppedCount = 0;

      for (let targetStep = 0; targetStep < MAX_STEPS; targetStep += 1) {
        const scenario = await prepareScenario(kind, withDraft);
        const {
          github,
          plain,
          target,
          initialMainOid,
          initialMainCommits,
          initialDraftRow,
          runOp,
        } = scenario;

        let step = 0;
        let stoppedInfo = "";
        const stopped = deferred<"stopped">();
        const gate: StepGate = async ({ label, before }) => {
          if (step++ === targetStep) {
            stoppedInfo = `${targetStep}:${before ? "before" : "after"}:${label}`;
            stopped.resolve("stopped");
            await new Promise<void>(() => {});
          }
        };

        const gated = makeHandlers(wrapGateway(github, gate), wrapDb(d1.db, gate));
        const outcome = await Promise.race([
          runOp(gated, target.revision).then(
            () => "done" as const,
            () => "done" as const,
          ),
          stopped.promise,
        ]);
        if (outcome === "stopped") {
          stoppedCount += 1;
        } else {
          break;
        }

        await ageJobs();
        await plain.getSyncState(web);

        expect(await countRows("jobs"), stoppedInfo).toBe(0);
        const mainOid = github.refs.get(MAIN_REF) ?? "";
        const draftCount = await countRows("drafts", ARTICLE_ID);

        if (mainOid === initialMainOid) {
          expect(draftCount, stoppedInfo).toBe(withDraft ? 1 : 0);
          if (initialDraftRow) {
            const draftNow = await d1.db
              .prepare("SELECT revision, text FROM drafts WHERE article_id = ?")
              .bind(ARTICLE_ID)
              .first<{ revision: string; text: string }>();
            expect(draftNow, stoppedInfo).toEqual(initialDraftRow);
          }

          await runOp(plain, target.revision);
          expect(await countMainCommits(github), stoppedInfo).toBe(initialMainCommits + 1);
          expect(await countRows("jobs"), stoppedInfo).toBe(0);
          expect(await countRows("drafts", ARTICLE_ID), stoppedInfo).toBe(0);
        } else {
          expect(draftCount, stoppedInfo).toBe(0);
          if (kind === "publish") {
            expect(github.fileAt(MAIN_REF, ARTICLE_ID), stoppedInfo).toContain(
              withDraft ? "Draft body.\n" : "Hello body.\n",
            );
          } else {
            expect(github.fileAt(MAIN_REF, ARTICLE_ID), stoppedInfo).toBeUndefined();
          }

          const versions = await d1.db
            .prepare("SELECT text FROM versions WHERE article_id = ?")
            .bind(ARTICLE_ID)
            .all<{ text: string }>();
          if (kind === "publish" && !withDraft) {
            expect(versions.results, stoppedInfo).toHaveLength(0);
          } else {
            const expectedText = withDraft ? (initialDraftRow?.text ?? "") : PUBLISHED_FILE;
            expect(
              versions.results.filter((row) => row.text === expectedText),
              stoppedInfo,
            ).toHaveLength(1);
          }
        }
      }

      expect(stoppedCount).toBeGreaterThanOrEqual(16);
    },
    30_000,
  );

  it.each(cases)(
    "never lands after reporting failure and never loses text ($kind, withDraft=$withDraft)",
    async ({ kind, withDraft }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let testedSteps = 0;

      for (let targetStep = 0; targetStep < MAX_STEPS; targetStep += 1) {
        let hitAny = false;
        for (const phase of ["before", "after"] as const) {
          const scenario = await prepareScenario(kind, withDraft);
          const { github, plain, target, runOp } = scenario;
          const expectedBody = withDraft ? "Draft body.\n" : "Hello body.\n";

          let step = 0;
          let injected = false;
          let injectedInfo = "";
          const gate: StepGate = async ({ label, before }) => {
            if (step++ === targetStep && before === (phase === "before")) {
              injected = true;
              injectedInfo = `${targetStep}:${before ? "before" : "after"}:${label}`;
              throw new Error(`injected-${phase}`);
            }
          };

          const gated = makeHandlers(wrapGateway(github, gate), wrapDb(d1.db, gate));
          let succeeded = false;
          try {
            await runOp(gated, target.revision);
            succeeded = true;
          } catch {}

          if (injected) {
            hitAny = true;
            testedSteps += 1;
          }
          const mainAfterCall = github.refs.get(MAIN_REF) ?? "";

          if (succeeded) {
            expect(mainAfterCall, injectedInfo).not.toBe(scenario.initialMainOid);
            await plain.getSyncState(web);
          } else {
            await ageJobs();
            await plain.getSyncState(web);
            expect(github.refs.get(MAIN_REF) ?? "", injectedInfo).toBe(mainAfterCall);
          }
          expect(await countRows("jobs"), injectedInfo).toBe(0);

          const mainText = github.fileAt(MAIN_REF, ARTICLE_ID) ?? "";
          const draftRow = await d1.db
            .prepare("SELECT text FROM drafts WHERE article_id = ?")
            .bind(ARTICLE_ID)
            .first<{ text: string }>();
          const versions = await d1.db
            .prepare("SELECT text FROM versions WHERE article_id = ?")
            .bind(ARTICLE_ID)
            .all<{ text: string }>();
          const preserved =
            mainText.includes(expectedBody) ||
            (draftRow?.text.includes(expectedBody) ?? false) ||
            versions.results.some((row) => row.text.includes(expectedBody));
          expect(preserved, injectedInfo).toBe(true);
        }
        if (!hitAny && targetStep > 0) {
          break;
        }
      }

      expect(testedSteps).toBeGreaterThanOrEqual(16);
    },
    30_000,
  );

  it.each(cases)(
    "cannot move main when resumed after settle canceled it, except the documented beforeSend gap ($kind, withDraft=$withDraft)",
    async ({ kind, withDraft }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const gapSteps: string[] = [];

      for (let targetStep = 0; targetStep < MAX_STEPS; targetStep += 1) {
        const scenario = await prepareScenario(kind, withDraft);
        const { github, plain, target, initialMainOid, runOp } = scenario;
        const expectedBody = withDraft ? "Draft body.\n" : "Hello body.\n";

        let step = 0;
        let pausedInfo = "";
        const paused = deferred<void>();
        const resume = deferred<void>();
        const gate: StepGate = async ({ label, before }) => {
          if (step++ === targetStep) {
            pausedInfo = `${targetStep}:${before ? "before" : "after"}:${label}`;
            paused.resolve();
            await resume.promise;
          }
        };

        const gated = makeHandlers(wrapGateway(github, gate), wrapDb(d1.db, gate));
        const running = runOp(gated, target.revision).then(
          () => "ok",
          () => "err",
        );
        const race = await Promise.race([paused.promise.then(() => "paused"), running]);
        if (race !== "paused") {
          break;
        }

        const hadJob = (await countRows("jobs")) > 0;
        await ageJobs();
        await plain.getSyncState(web);
        const jobAfterSettle = await countRows("jobs");
        const mainAfterSettle = github.refs.get(MAIN_REF) ?? "";
        const canceledBySettle =
          hadJob && jobAfterSettle === 0 && mainAfterSettle === initialMainOid;

        resume.resolve();
        await running;
        const mainAfterResume = github.refs.get(MAIN_REF) ?? "";

        if (canceledBySettle && mainAfterResume !== initialMainOid) {
          gapSteps.push(pausedInfo);
          const draftRow = await d1.db
            .prepare("SELECT text FROM drafts WHERE article_id = ?")
            .bind(ARTICLE_ID)
            .first<{ text: string }>();
          const versions = await d1.db
            .prepare("SELECT text FROM versions WHERE article_id = ?")
            .bind(ARTICLE_ID)
            .all<{ text: string }>();
          const kept =
            (github.fileAt(MAIN_REF, ARTICLE_ID)?.includes(expectedBody) ?? false) ||
            (draftRow?.text.includes(expectedBody) ?? false) ||
            versions.results.some((row) => row.text.includes(expectedBody)) ||
            (kind === "delete" &&
              !withDraft &&
              [...allTextsInCommits(github, ARTICLE_ID)].some((text) =>
                text.includes(expectedBody),
              ));
          expect(kept, pausedInfo).toBe(true);
        }
      }

      expect(gapSteps.length, gapSteps.join(", ")).toBeLessThanOrEqual(1);
    },
    30_000,
  );

  it("keeps a single version when two getSyncState calls settle the same job concurrently", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    const handlers = makeHandlers(github);
    const opened = await handlers.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: ARTICLE_ID,
      revision: opened.revision,
      body: "Concurrent settle.\n",
    });
    const commitOid = await github.createCommit({
      parentOid: github.refs.get(MAIN_REF) ?? null,
      message: "Publish",
      files: [
        { path: ARTICLE_ID, text: PUBLISHED_FILE.replace("Hello body.", "Concurrent settle.") },
      ],
    });
    github.refs.set(MAIN_REF, commitOid);
    await d1.db
      .prepare(
        `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, ?, NULL, NULL, 'web', ?)`,
      )
      .bind(ARTICLE_ID, commitOid, github.parentOf(commitOid), draft.revision, OLD_TIMESTAMP)
      .run();

    await Promise.all([handlers.getSyncState(web), handlers.getSyncState(web)]);

    expect(await countRows("jobs")).toBe(0);
    expect(await countRows("drafts", ARTICLE_ID)).toBe(0);
    const versions = await d1.db
      .prepare("SELECT text FROM versions WHERE article_id = ?")
      .bind(ARTICLE_ID)
      .all<{ text: string }>();
    expect(versions.results.filter((row) => row.text.includes("Concurrent settle."))).toHaveLength(
      1,
    );
  });

  it("blocks mutations on an article with an unsettled job without copying assets or creating commits, and allows other articles", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE, [OTHER_ID]: OTHER_FILE });
    const draftBucket = new FakeAssetBucket();
    const publicBucket = new FakeAssetBucket();
    const bytes = webpBytes("asset");
    const sha256 = await sha256Hex(bytes);
    draftBucket.seed(ASSET_KEY, bytes, { sha256 }, "image/webp");
    const tracker = createFakePublicCopies();
    const reserve = fakeReserve({ ok: true, reservationId: 1 });
    const handlers = createArticleStoreHandlers(github, d1.db, {
      sleep: async () => {},
      assetUpload: {
        bucket: draftBucket,
        publicStorage: { bucket: publicBucket, copies: tracker.store },
        reserveR2Write: reserve.reserveR2Write,
        assetIndex: tracker.assetIndex,
      },
    });

    const opened = await handlers.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: ARTICLE_ID,
      revision: opened.revision,
      body: `![[${ASSET_KEY}]]\n`,
    });
    const other = await handlers.getArticle(web, { id: OTHER_ID, ref: "draft" });
    const pendingCommit = "c".repeat(40);
    const parentOid = github.refs.get(MAIN_REF) ?? "";
    await insertJobRow(ARTICLE_ID, pendingCommit, parentOid);
    const commitsBefore = github.createdCommits;

    const ops = [
      () =>
        handlers.updateArticle(web, { id: ARTICLE_ID, revision: draft.revision, body: "Next.\n" }),
      () =>
        handlers.restoreVersion(web, {
          id: ARTICLE_ID,
          revision: draft.revision,
          commit: draft.revision.slice("v1:d:".length),
        }),
      () => handlers.discardDraft(web, { id: ARTICLE_ID, revision: draft.revision }),
      () => handlers.publishArticle(web, { id: ARTICLE_ID, revision: draft.revision }),
      () => handlers.deleteArticle(web, { id: ARTICLE_ID, revision: draft.revision }),
      () => handlers.unpublishArticle(web, { id: ARTICLE_ID, revision: draft.revision }),
    ];
    for (const op of ops) {
      const error = await rejectionOf(op());
      expect(error.status).toBe(503);
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    }
    expect(publicBucket.puts).toHaveLength(0);
    expect(github.createdCommits).toBe(commitsBefore);

    const otherSaved = await handlers.updateArticle(web, {
      id: OTHER_ID,
      revision: other.revision,
      body: "Other edit.\n",
    });
    expect(otherSaved.hasDraft).toBe(true);

    await ageJobs();
    const savedAfterCancel = await handlers.updateArticle(web, {
      id: ARTICLE_ID,
      revision: draft.revision,
      body: "Saved after cancel.\n",
    });
    expect(savedAfterCancel.body).toBe("Saved after cancel.\n");

    const landedOid = await github.createCommit({
      parentOid,
      message: "Landed externally",
      files: [{ path: ARTICLE_ID, text: PUBLISHED_FILE.replace("Hello body.", "Landed.") }],
    });
    github.refs.set(MAIN_REF, landedOid);
    await d1.db
      .prepare(
        `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, ?, NULL, NULL, 'web', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      )
      .bind(ARTICLE_ID, landedOid, parentOid, savedAfterCancel.revision)
      .run();

    const conflict = await rejectionOf(
      handlers.updateArticle(web, {
        id: ARTICLE_ID,
        revision: savedAfterCancel.revision,
        body: "Too late.\n",
      }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("REVISION_CONFLICT");
    const versions = await d1.db
      .prepare("SELECT text FROM versions WHERE article_id = ?")
      .bind(ARTICLE_ID)
      .all<{ text: string }>();
    expect(versions.results.some((row) => row.text.includes("Saved after cancel."))).toBe(true);
  });

  it("does not resend updateRefs after 60 seconds or when mode becomes frozen", async () => {
    for (const reason of ["expired", "frozen"] as const) {
      await d1.reset();
      const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
      const initialMainOid = github.refs.get(MAIN_REF) ?? "";
      github.faults.push("refuse");
      let sentAttempts = 0;
      const originalUpdateRefs = github.updateRefs.bind(github);
      github.updateRefs = (updates, beforeSend) =>
        originalUpdateRefs(updates, async () => {
          await beforeSend?.();
          sentAttempts += 1;
        });

      const handlers = makeHandlers(github, d1.db, {
        sleep: async () => {
          if (reason === "expired") {
            await ageJobs();
          } else {
            await d1.setMode("frozen");
          }
        },
      });
      const opened = await handlers.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
      const draft = await handlers.updateArticle(web, {
        id: ARTICLE_ID,
        revision: opened.revision,
        body: "Waiting.\n",
      });

      const error = await rejectionOf(
        handlers.publishArticle(web, { id: ARTICLE_ID, revision: draft.revision }),
      );
      expect(error.status).toBe(503);
      expect(sentAttempts).toBe(1);
      expect(github.refs.get(MAIN_REF)).toBe(initialMainOid);
    }
  });

  it.each([
    [50, true],
    [70, false],
  ])("%i seconds after recording the job, resending is allowed: %s", async (seconds, allowed) => {
    const { github, target, initialMainOid, runOp } = await prepareScenario("publish", true);
    github.faults.push("refuse");

    const handlers = makeHandlers(github, d1.db, { sleep: () => setJobAge(seconds) });
    await runOp(handlers, target.revision).catch(() => {});

    expect(github.refs.get(MAIN_REF) !== initialMainOid).toBe(allowed);
  });

  it.each([
    [100, 1],
    [130, 0],
  ])("%i seconds after recording an unsent job, %i jobs remain", async (seconds, remaining) => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    await insertJobRow(ARTICLE_ID, "c".repeat(40), github.refs.get(MAIN_REF) ?? "");
    await setJobAge(seconds);

    await makeHandlers(github).getSyncState(web);

    expect(await countRows("jobs")).toBe(remaining);
  });

  it("follows main head rules when settling pending jobs", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    const jobs = createMainJobs(github, d1.db);
    const parentOid = github.refs.get(MAIN_REF) ?? "";
    const commitOid = await github.createCommit({
      parentOid,
      message: "Pending publish",
      files: [{ path: ARTICLE_ID, text: PUBLISHED_FILE.replace("Hello body.", "Pending.") }],
    });

    await insertJobRow(ARTICLE_ID, commitOid, parentOid);
    await jobs.settle();
    expect(await countRows("jobs")).toBe(1);

    await ageJobs();
    const originalReadRef = github.readRef.bind(github);
    github.readRef = async () => {
      throw new GitHubError("unavailable", "down");
    };
    await jobs.settle();
    expect(await countRows("jobs")).toBe(1);

    github.readRef = originalReadRef;
    await jobs.settle();
    expect(await countRows("jobs")).toBe(0);

    const unrelatedOid = await github.createCommit({
      parentOid,
      message: "Unrelated",
      files: [{ path: OTHER_ID, text: OTHER_FILE }],
    });
    github.refs.set(MAIN_REF, unrelatedOid);
    await insertJobRow(ARTICLE_ID, commitOid, parentOid);
    const originalContains = github.containsCommit.bind(github);
    github.containsCommit = async () => {
      throw new GitHubError("unavailable", "compare down");
    };
    await jobs.settle();
    expect(await countRows("jobs")).toBe(1);

    github.containsCommit = originalContains;
    await jobs.settle();
    expect(await countRows("jobs")).toBe(0);

    const followUpOid = await github.createCommit({
      parentOid: commitOid,
      message: "Follow-up",
      files: [{ path: OTHER_ID, text: OTHER_FILE }],
    });
    github.refs.set(MAIN_REF, followUpOid);
    await d1.db
      .prepare(
        `INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by)
VALUES (?, ?, ?, '20270102T000000Z-abc123', '2027-01-02T00:00:00.000Z', 'web')`,
      )
      .bind(ARTICLE_ID, `v1:d:${"1".repeat(40)}`, PUBLISHED_FILE.replace("Hello body.", "Pending."))
      .run();
    await d1.db
      .prepare(
        `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, ?, NULL, NULL, 'web', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      )
      .bind(ARTICLE_ID, commitOid, parentOid, `v1:d:${"1".repeat(40)}`)
      .run();
    await jobs.settle();
    expect(await countRows("jobs")).toBe(0);
    expect(await countRows("drafts", ARTICLE_ID)).toBe(0);
    expect(await countRows("versions", ARTICLE_ID)).toBe(1);
  });

  it("refuses to publish when another device saves after the draft was read", async () => {
    const { github, plain, target, initialMainOid, runOp } = await prepareScenario("publish", true);
    const saveBeforeCommit: StepGate = async ({ label, before }) => {
      if (label === "gh.createCommit" && before) {
        await plain.updateArticle(web, {
          id: ARTICLE_ID,
          revision: target.revision,
          body: "Newer.\n",
        });
      }
    };

    const error = await rejectionOf(
      runOp(makeHandlers(wrapGateway(github, saveBeforeCommit)), target.revision),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get(MAIN_REF)).toBe(initialMainOid);
    expect(await countRows("jobs")).toBe(0);
    expect((await plain.getArticle(web, { id: ARTICLE_ID, ref: "draft" })).body).toBe("Newer.\n");
  });

  it("unlocks the article at once when the asset protection ran out before anything was sent", async () => {
    let currentTime = 1_700_000_000_000;
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    const initialMainOid = github.refs.get(MAIN_REF);
    const draftBucket = new FakeAssetBucket();
    const bytes = webpBytes("slow");
    draftBucket.seed(ASSET_KEY, bytes, { sha256: await sha256Hex(bytes) }, "image/webp");
    const tracker = createFakePublicCopies(() => currentTime);
    const stallBeforeCommit: StepGate = async ({ label, before }) => {
      if (label === "gh.createCommit" && before) {
        currentTime += PUBLICATION_DEADLINE_MS;
      }
    };
    const handlers = createArticleStoreHandlers(wrapGateway(github, stallBeforeCommit), d1.db, {
      now: () => new Date(currentTime),
      sleep: async () => {},
      assetUpload: {
        bucket: draftBucket,
        publicStorage: { bucket: new FakeAssetBucket(), copies: tracker.store },
        reserveR2Write: fakeReserve({ ok: true, reservationId: 1 }).reserveR2Write,
        assetIndex: tracker.assetIndex,
      },
    });
    const opened = await handlers.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: ARTICLE_ID,
      revision: opened.revision,
      body: `![[${ASSET_KEY}]]\n`,
    });

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: ARTICLE_ID, revision: draft.revision }),
    );

    expect(error.details).toMatchObject({ reason: "publication-timeout" });
    expect(github.refs.get(MAIN_REF)).toBe(initialMainOid);
    expect(await countRows("jobs")).toBe(0);
  });

  it("unlocks the article at once when the answer to recording the job is lost", async () => {
    const { github, plain, target, initialMainOid, runOp } = await prepareScenario("publish", true);
    const loseRecordAnswer: StepGate = async ({ label, before }) => {
      if (label === "db.run:INSERT" && !before) {
        throw new Error("lost response");
      }
    };

    const error = await rejectionOf(
      runOp(makeHandlers(github, wrapDb(d1.db, loseRecordAnswer)), target.revision),
    );

    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(github.refs.get(MAIN_REF)).toBe(initialMainOid);
    expect(await countRows("jobs")).toBe(0);
    await expect(runOp(plain, target.revision)).resolves.toBeDefined();
  });

  it("reports success when main was updated but D1 fails afterwards, and closes the draft later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { github, plain, target, runOp } = await prepareScenario("publish", true);
    const failCompletion: StepGate = async ({ label, before }) => {
      if (label === "db.batch" && before) {
        throw new Error("connection failed");
      }
    };

    const result = await runOp(
      makeHandlers(github, wrapDb(d1.db, failCompletion)),
      target.revision,
    );

    expect(result.commitSha).toBe(github.refs.get(MAIN_REF));
    expect(await countRows("jobs")).toBe(1);
    await plain.getSyncState(web);
    expect(await countRows("jobs")).toBe(0);
    expect(await countRows("drafts", ARTICLE_ID)).toBe(0);
  });

  function loseAnswerWhileMainMoves(github: FakeGitHub, landed: boolean) {
    const updateRefs = github.updateRefs.bind(github);
    github.updateRefs = async (updates, beforeSend) => {
      await beforeSend?.();
      if (landed) {
        await updateRefs(updates);
      }
      const next = await github.createCommit({
        parentOid: github.refs.get(MAIN_REF) ?? null,
        message: "Another article",
        files: [{ path: OTHER_ID, text: OTHER_FILE.replace("Other body.", "Moved.") }],
      });
      github.refs.set(MAIN_REF, next);
      throw new GitHubError("unavailable", "connection reset");
    };
  }

  it("reports success when the answer is lost and another commit already sits on top", async () => {
    const { github, target, runOp } = await prepareScenario("publish", true);
    loseAnswerWhileMainMoves(github, true);

    const result = await runOp(makeHandlers(github), target.revision);

    expect(github.parentOf(github.refs.get(MAIN_REF) ?? "")).toBe(result.commitSha);
    expect(await countRows("jobs")).toBe(0);
    expect(await countRows("drafts", ARTICLE_ID)).toBe(0);
  });

  it("answers 503, not a conflict, while it cannot tell whether the publish landed", async () => {
    const { github, target, runOp } = await prepareScenario("publish", true);
    loseAnswerWhileMainMoves(github, false);
    github.containsCommit = async () => {
      throw new GitHubError("unavailable", "compare down");
    };

    const error = await rejectionOf(runOp(makeHandlers(github), target.revision));

    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(await countRows("jobs")).toBe(1);
  });

  it("keeps the draft closed when an expired job lands just after it was read", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    const plain = makeHandlers(github);
    const opened = await plain.getArticle(web, { id: ARTICLE_ID, ref: "draft" });
    const draft = await plain.updateArticle(web, {
      id: ARTICLE_ID,
      revision: opened.revision,
      body: "Just landed.\n",
    });
    const parentOid = github.refs.get(MAIN_REF) ?? "";
    const commitOid = await github.createCommit({
      parentOid,
      message: "Publish",
      files: [{ path: ARTICLE_ID, text: PUBLISHED_FILE.replace("Hello body.", "Just landed.") }],
    });
    await d1.db
      .prepare(
        `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, ?, NULL, NULL, 'web', ?)`,
      )
      .bind(ARTICLE_ID, commitOid, parentOid, draft.revision, OLD_TIMESTAMP)
      .run();
    const landAfterJobsAreRead: StepGate = async ({ label, before }) => {
      if (label === "db.all:SELECT" && !before) {
        github.refs.set(MAIN_REF, commitOid);
      }
    };

    await createMainJobs(github, wrapDb(d1.db, landAfterJobsAreRead)).settle();

    expect(await countRows("jobs")).toBe(0);
    expect(await countRows("drafts", ARTICLE_ID)).toBe(0);
  });

  it("settles jobs before rejecting when frozen and never touches jobs in github mode", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: PUBLISHED_FILE });
    const handlers = makeHandlers(github);
    const parentOid = github.refs.get(MAIN_REF) ?? "";

    await insertJobRow(ARTICLE_ID, "d".repeat(40), parentOid);
    await ageJobs();
    await d1.setMode("frozen");

    const syncError = await rejectionOf(handlers.getSyncState(web));
    expect(syncError.status).toBe(503);
    expect(await countRows("jobs")).toBe(0);

    await insertJobRow(ARTICLE_ID, "e".repeat(40), parentOid);
    await ageJobs();
    const updateError = await rejectionOf(
      handlers.updateArticle(web, { id: ARTICLE_ID, revision: "v1:m:x", body: "Blocked.\n" }),
    );
    expect(updateError.status).toBe(503);
    expect(await countRows("jobs")).toBe(0);

    await insertJobRow(ARTICLE_ID, "f".repeat(40), parentOid);
    await ageJobs();
    await d1.setMode("github");
    await handlers.getSyncState(web);
    expect(await countRows("jobs")).toBe(1);
  });

  it("rejects publish over 500,000 bytes after adding frontmatter fields on D1, but allows it on GitHub", async () => {
    const baseFile = [
      "---",
      "title: Large",
      "slug: large",
      "category: tech",
      "isPublish: false",
      "---",
      "",
    ].join("\n");
    const encoder = new TextEncoder();
    const fillerLength = 500_000 - encoder.encode(baseFile).byteLength;
    const largeFile = `${baseFile}${"a".repeat(fillerLength)}`;
    expect(encoder.encode(largeFile).byteLength).toBe(500_000);

    const d1Github = new FakeGitHub({ "blog/large.md": largeFile });
    const draftBucket = new FakeAssetBucket();
    const publicBucket = new FakeAssetBucket();
    const tracker = createFakePublicCopies();
    const reserve = fakeReserve({ ok: true, reservationId: 1 });
    const d1Handlers = createArticleStoreHandlers(d1Github, d1.db, {
      sleep: async () => {},
      assetUpload: {
        bucket: draftBucket,
        publicStorage: { bucket: publicBucket, copies: tracker.store },
        reserveR2Write: reserve.reserveR2Write,
        assetIndex: tracker.assetIndex,
      },
    });
    const opened = await d1Handlers.getArticle(web, { id: "blog/large.md", ref: "draft" });
    const commitsBefore = d1Github.createdCommits;

    const error = await rejectionOf(
      d1Handlers.publishArticle(web, { id: "blog/large.md", revision: opened.revision }),
    );
    expect(error.status).toBe(422);
    expect(error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(publicBucket.puts).toHaveLength(0);
    expect(d1Github.createdCommits).toBe(commitsBefore);
    expect(await countRows("jobs")).toBe(0);

    const ghGithub = new FakeGitHub({ "blog/large.md": largeFile });
    const ghHandlers = createGitHubArticleHandlers(ghGithub, { sleep: async () => {} });
    const ghOpened = await ghHandlers.getArticle(web, { id: "blog/large.md", ref: "draft" });
    const published = await ghHandlers.publishArticle(web, {
      id: "blog/large.md",
      revision: ghOpened.revision,
    });
    expect(published.status).toBe("published");
  });

  it("copies assets again when republishing after a failed publish was swept", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;
    const github = new FakeGitHub({});
    const draftBucket = new FakeAssetBucket();
    const publicBucket = new FakeAssetBucket();
    const bytes = webpBytes("republish");
    const sha256 = await sha256Hex(bytes);
    draftBucket.seed(ASSET_KEY, bytes, { sha256 }, "image/webp");
    const tracker = createFakePublicCopies(now);
    const reserve = fakeReserve({ ok: true, reservationId: 1 });
    const handlers = createArticleStoreHandlers(github, d1.db, {
      now: () => new Date(currentTime),
      sleep: async () => {},
      assetUpload: {
        bucket: draftBucket,
        publicStorage: { bucket: publicBucket, copies: tracker.store },
        reserveR2Write: reserve.reserveR2Write,
        assetIndex: tracker.assetIndex,
      },
    });
    const drafts = createD1DraftStore(github, d1.db);

    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "post",
      title: "Post",
      category: "tech",
    });
    const updated = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: `![[${ASSET_KEY}]]\n`,
    });

    github.faults.push("refuse", "refuse", "refuse");
    const failed = await rejectionOf(
      handlers.publishArticle(web, { id: updated.id, revision: updated.revision }),
    );
    expect(failed.status).toBe(503);
    expect(publicBucket.puts).toHaveLength(1);

    await ageJobs();
    await handlers.getSyncState(web);

    await sweepPublicCopies({
      publicBucket,
      draftBucket,
      copies: tracker.store,
      readArticles: () => readSweepArticles(github, drafts),
      now,
    });
    currentTime += PUBLIC_COPY_GRACE_MS;
    await sweepPublicCopies({
      publicBucket,
      draftBucket,
      copies: tracker.store,
      readArticles: () => readSweepArticles(github, drafts),
      now,
    });
    expect(publicBucket.objects.has(ASSET_KEY)).toBe(false);

    const result = await handlers.publishArticle(web, {
      id: updated.id,
      revision: updated.revision,
    });
    expect(result.status).toBe("published");
    expect(publicBucket.puts).toHaveLength(2);
    expect(publicBucket.objects.has(ASSET_KEY)).toBe(true);
  });

  it("preserves exact text for CRLF, Japanese ID, and no trailing newline when deleting without a draft and restoring", async () => {
    const id = "blog/日本語記事.md";
    const exactFile = [
      "---",
      "title: 日本語",
      "slug: 日本語記事",
      "category: tech",
      "isPublish: true",
      "publishDate: 2026-01-02",
      "publishedOnce: true",
      "---",
      "末尾の改行なし",
    ].join("\r\n");
    const github = new FakeGitHub({ [id]: exactFile });
    const handlers = makeHandlers(github);
    const main = await handlers.getArticle(web, { id, ref: "draft" });

    await handlers.deleteArticle(web, { id, revision: main.revision });
    const [lifecycle] = await handlers.listHistory(web, { id });
    const [version] = await handlers.listVersions(web, {
      id,
      lifecycle: lifecycle?.lifecycleId ?? undefined,
    });
    const raw = await d1.db
      .prepare("SELECT text FROM versions WHERE article_id = ? AND id = ?")
      .bind(id, version?.commit ?? "")
      .first<{ text: string }>();
    expect(raw?.text).toBe(exactFile);

    const restored = await handlers.restoreVersion(web, {
      id,
      revision: null,
      commit: version?.commit ?? "",
    });
    expect(restored.body).toBe("末尾の改行なし");
    const restoredAgain = await handlers.getArticle(web, { id, ref: "draft" });
    expect(restoredAgain.body).toBe("末尾の改行なし");
  });
});
