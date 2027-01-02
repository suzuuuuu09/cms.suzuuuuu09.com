import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import type { DraftsDatabase } from "@/server/d1/database";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { createArticleHandlers, createGitHubArticleHandlers } from "@/server/github/article-store";
import {
  GitHubError,
  type GitHubGateway,
  type NewCommit,
  type RefUpdate,
} from "@/server/github/gateway";
import { draftRefName, historyRefName } from "@/server/github/ref-names";
import {
  checkRefs,
  gitBlobOid,
  importDrafts,
  type ManifestStore,
  type MigrationDeps,
  MigrationError,
  type MigrationManifest,
  verifyMigration,
  writeBack,
} from "../scripts/d1-migration/migration";
import { useTestD1 } from "./d1-database";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const cli: CmsApiPrincipal = { actor: "cli", email: "owner@example.com", aud: "cli-aud" };

const PUBLISHED_ID = "blog/hello.md";
const PUBLISHED_FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Hello body.\n",
].join("\n");

const DB_ID = "db-test-1";
const REPO = "owner/portfolio-content";

const d1 = useTestD1();

function createMemoryManifest(): ManifestStore & {
  value: unknown | null;
  writes: MigrationManifest[];
} {
  const store = {
    value: null as unknown | null,
    writes: [] as MigrationManifest[],
    async read() {
      return store.value === null ? null : structuredClone(store.value);
    },
    async write(manifest: MigrationManifest) {
      const copy = structuredClone(manifest);
      store.value = copy;
      store.writes.push(copy);
    },
  };
  return store;
}

function makeClock(start = Date.UTC(2027, 0, 2, 1, 0, 0), stepMs = 60_000) {
  let current = start;
  return () => {
    const date = new Date(current);
    current += stepMs;
    return date;
  };
}

function setup(
  files: Record<string, string> = { [PUBLISHED_ID]: PUBLISHED_FILE },
  options: {
    github?: FakeGitHub;
    db?: DraftsDatabase;
    manifest?: ManifestStore;
    now?: () => Date;
  } = {},
) {
  const github = options.github ?? new FakeGitHub(files);
  const db = options.db ?? d1.db;
  const manifest = options.manifest ?? createMemoryManifest();
  const now = options.now ?? makeClock();
  const ghHandlers = createGitHubArticleHandlers(github, { now, sleep: async () => {} });
  const d1Store = createD1DraftStore(github, db, { now, sleep: async () => {} });
  const d1Handlers = createArticleHandlers(github, d1Store, { now, sleep: async () => {} });
  const deps: MigrationDeps = {
    github,
    db,
    manifest,
    databaseId: DB_ID,
    repository: REPO,
    now,
    sleep: async () => {},
  };
  return { github, db, manifest, ghHandlers, d1Store, d1Handlers, deps };
}

async function rejectionOf<T = Error>(promise: Promise<unknown>): Promise<T> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as T;
}

async function rawDraftText(articleId: string): Promise<string | null> {
  const row = await d1.db
    .prepare("SELECT text FROM drafts WHERE article_id = ?")
    .bind(articleId)
    .first<{ text: string }>();
  return row?.text ?? null;
}

async function rawVersionTexts(articleId: string): Promise<string[]> {
  const result = await d1.db
    .prepare("SELECT text FROM versions WHERE article_id = ? ORDER BY seq ASC")
    .bind(articleId)
    .all<{ text: string }>();
  return result.results.map((row) => row.text);
}

async function insertJob(articleId: string) {
  await d1.db
    .prepare(
      `INSERT INTO jobs (article_id, kind, commit_oid, parent_oid, draft_revision, text, lifecycle_id, actor, created_at)
VALUES (?, 'publish', ?, ?, NULL, NULL, NULL, 'web', '2027-01-02T00:00:00.000Z')`,
    )
    .bind(articleId, "a".repeat(40), "b".repeat(40))
    .run();
}

describe("d1 migration", () => {
  it("preserves Japanese IDs, CRLF, no trailing newline, broken frontmatter, BOM, and empty body across import and write-back", async () => {
    const cases: Array<{ id: string; text: string }> = [
      {
        id: "blog/日本語記事.md",
        text: "\uFEFF---\r\ntitle: 日本語\r\nslug: 日本語記事\r\n---\r\n本文1\r\n本文2",
      },
      { id: "blog/broken.md", text: "---\ntitle: [broken\n---\nbody without newline" },
      { id: "blog/empty.md", text: "" },
    ];
    const { github, deps, ghHandlers } = setup({});

    for (const item of cases) {
      const oid = await github.createCommit({
        parentOid: null,
        message: "Initial draft\n\nCMS-Actor: web\nCMS-Lifecycle: 20270101T000001Z-abc123\n",
        files: [{ path: item.id, text: item.text }],
        date: "2027-01-01T00:00:01Z",
      });
      github.refs.set(draftRefName(item.id), oid);
    }

    await d1.setMode("frozen");
    const imported = await importDrafts(deps);
    expect(imported.drafts).toBe(cases.length);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    for (const item of cases) {
      expect(await rawDraftText(item.id)).toBe(item.text);
      expect(await rawVersionTexts(item.id)).toEqual([item.text]);
    }

    const updatedCases = cases.map((item, idx) => ({
      ...item,
      nextText: idx === 2 ? "" : `${item.text}\r\n追記`,
    }));

    for (const item of updatedCases) {
      const draftRow = await d1.db
        .prepare("SELECT lifecycle_id FROM drafts WHERE article_id = ?")
        .bind(item.id)
        .first<{ lifecycle_id: string }>();
      const newVersionId = (cases.indexOf(item) + 1).toString(16).padStart(40, "c");
      const newRev = `v1:d:${newVersionId}`;
      await d1.db.batch([
        d1.db
          .prepare(
            "UPDATE drafts SET revision = ?, text = ?, updated_at = ?, updated_by = 'cli' WHERE article_id = ?",
          )
          .bind(newRev, item.nextText, "2027-01-02T00:00:05.000Z", item.id),
        d1.db
          .prepare(
            "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at) VALUES (?, ?, ?, ?, 'cli', NULL, ?)",
          )
          .bind(
            newVersionId,
            item.id,
            draftRow!.lifecycle_id,
            item.nextText,
            "2027-01-02T00:00:05.000Z",
          ),
      ]);
    }

    await writeBack(deps);
    const verified = await verifyMigration(deps, { after: "write-back" });
    expect(verified.matched).toBe(true);

    for (const item of updatedCases) {
      expect(github.fileAt(draftRefName(item.id), item.id)).toBe(item.nextText);
      const versions = await ghHandlers.listVersions(web, { id: item.id });
      expect(versions).toHaveLength(2);
      const [read] = await github.readFiles([{ commitOid: versions[0]!.commit, path: item.id }]);
      expect(read?.file?.text).toBe(item.nextText);
    }
  });

  it("matches GitHub listHistory, listVersions, readRemoved, and draft revision even when refs arrive out of lifecycle order", async () => {
    const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
    const { ghHandlers, d1Handlers, deps } = setup({}, { github });

    const c1 = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "removed",
      body: "V1.\n",
    });
    const c2 = await ghHandlers.updateArticle(cli, {
      id: c1.id,
      revision: c1.revision,
      body: "V2.\n",
    });
    const closed1 = await ghHandlers.discardDraft(web, { id: c1.id, revision: c2.revision });

    const c3 = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "removed",
      body: "V3.\n",
    });
    const closed2 = await ghHandlers.discardDraft(cli, { id: c3.id, revision: c3.revision });

    const pub = await ghHandlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const edited = await ghHandlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: pub.revision,
      body: "Draft.\n",
    });

    const originalListRefs = github.listRefs.bind(github);
    github.listRefs = async (prefix) => (await originalListRefs(prefix)).reverse();

    const ghHistoryRemoved = await ghHandlers.listHistory(web, { id: c1.id });
    const ghVersions1 = await ghHandlers.listVersions(web, {
      id: c1.id,
      lifecycle: closed1.lifecycleId,
    });
    const ghVersions2 = await ghHandlers.listVersions(web, {
      id: c1.id,
      lifecycle: closed2.lifecycleId,
    });
    const ghRemoved = await ghHandlers.listArticles(web, { removed: true, limit: 20 });
    const ghDraft = await ghHandlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    await d1.setMode("frozen");
    const summary = await importDrafts(deps);
    expect(summary.drafts).toBe(1);
    expect(summary.closed).toBe(2);

    const verified = await verifyMigration(deps, { after: "import" });
    expect(verified.matched).toBe(true);

    expect(await d1Handlers.listHistory(web, { id: c1.id })).toEqual(ghHistoryRemoved);
    expect(
      await d1Handlers.listVersions(web, { id: c1.id, lifecycle: closed1.lifecycleId }),
    ).toEqual(ghVersions1);
    expect(
      await d1Handlers.listVersions(web, { id: c1.id, lifecycle: closed2.lifecycleId }),
    ).toEqual(ghVersions2);

    const d1Removed = await d1Handlers.listArticles(web, { removed: true, limit: 20 });
    expect(d1Removed.items.map((item) => ({ id: item.id, title: item.title }))).toEqual(
      ghRemoved.items.map((item) => ({ id: item.id, title: item.title })),
    );
    expect(d1Removed.items[0]?.revision).toBe(ghRemoved.items[0]?.revision);
    expect((await d1Handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" })).revision).toBe(
      edited.revision,
    );
    expect((await d1Handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" })).revision).toBe(
      ghDraft.revision,
    );
  });

  it("imports a draft without lifecycleId, verifies, edits in D1, writes back, and verifies again", async () => {
    const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
    const id = "blog/legacy.md";
    const legacyText = "---\ntitle: Legacy\nslug: legacy\n---\nLegacy body.\n";
    const legacyOid = await github.createCommit({
      parentOid: null,
      message: "Legacy save\n\nCMS-Actor: web\n",
      files: [{ path: id, text: legacyText }],
      date: "2026-12-01T00:00:00Z",
    });
    github.refs.set(draftRefName(id), legacyOid);

    const { d1Handlers, ghHandlers, deps } = setup({}, { github });
    await d1.setMode("frozen");
    await importDrafts(deps);

    const verifyImport = await verifyMigration(deps, { after: "import" });
    expect(verifyImport.matched).toBe(true);

    await d1.setMode("d1");
    const draft = await d1Handlers.getArticle(web, { id, ref: "draft" });
    await d1Handlers.updateArticle(cli, { id, revision: draft.revision, body: "Edited in D1.\n" });

    await d1.setMode("frozen");
    const wb = await writeBack(deps);
    expect(wb.writtenVersions).toBe(2);
    expect(wb.updatedLifecycles).toBe(1);

    const verifyWb = await verifyMigration(deps, { after: "write-back" });
    expect(verifyWb.matched).toBe(true);

    const ghVersions = await ghHandlers.listVersions(web, { id });
    expect(ghVersions).toHaveLength(2);
    expect((await ghHandlers.getArticle(web, { id, ref: "draft" })).body).toBe("Edited in D1.\n");
    expect(github.parentOf(ghVersions.at(-1)!.commit)).toBe(legacyOid);
  });

  it("is idempotent on repeated import and removes rows for refs deleted on GitHub", async () => {
    const { github, ghHandlers, deps } = setup();
    const first = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "keep",
      body: "Keep.",
    });
    const second = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "drop",
      body: "Drop.",
    });

    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    await importDrafts(deps);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    github.refs.delete(draftRefName(second.id));
    await importDrafts(deps);

    const remaining = await d1.db
      .prepare("SELECT article_id FROM drafts ORDER BY article_id ASC")
      .all<{ article_id: string }>();
    expect(remaining.results.map((r) => r.article_id)).toEqual([first.id]);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);
  });

  it("refuses import without modifying D1 when mode is d1, jobs exist, manifest mismatches, or D1 was edited after import", async () => {
    const { github, ghHandlers, d1Handlers, manifest, deps } = setup();
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "one",
      body: "One.",
    });

    const onD1Mode = await rejectionOf<MigrationError>(importDrafts(deps));
    expect(onD1Mode).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toBeNull();

    await d1.setMode("frozen");
    await insertJob(created.id);
    const withJob = await rejectionOf<MigrationError>(importDrafts(deps));
    expect(withJob).toBeInstanceOf(MigrationError);
    await d1.db.prepare("DELETE FROM jobs").run();

    const wrongManifest = createMemoryManifest();
    wrongManifest.value = {
      databaseId: "other-db",
      repository: REPO,
      complete: true,
      refs: {},
      drafts: [],
      versions: [],
    };
    const wrongDb = await rejectionOf<MigrationError>(
      importDrafts({ ...deps, manifest: wrongManifest }),
    );
    expect(wrongDb).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toBeNull();

    await importDrafts(deps);
    const snapshot = await rawDraftText(created.id);
    expect(snapshot).not.toBeNull();

    const noManifest = createMemoryManifest();
    const missing = await rejectionOf<MigrationError>(
      importDrafts({ ...deps, manifest: noManifest }),
    );
    expect(missing).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toBe(snapshot);

    await d1.setMode("d1");
    const edited = await d1Handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "Edited after import.\n",
    });
    const afterSave = await rawDraftText(created.id);
    await d1.setMode("frozen");
    const refusedAfterSave = await rejectionOf<MigrationError>(importDrafts(deps));
    expect(refusedAfterSave).toBeInstanceOf(MigrationError);
    expect(refusedAfterSave.message).toContain("取り込み後の編集");
    expect(await rawDraftText(created.id)).toBe(afterSave);

    await d1.setMode("d1");
    await d1Handlers.discardDraft(web, { id: created.id, revision: edited.revision });
    await d1.setMode("frozen");
    const refusedAfterDiscard = await rejectionOf<MigrationError>(importDrafts(deps));
    expect(refusedAfterDiscard).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toBeNull();
    expect((await rawVersionTexts(created.id)).length).toBe(2);

    const savedManifest = (manifest as ReturnType<typeof createMemoryManifest>)
      .value as MigrationManifest;
    expect(savedManifest.complete).toBe(true);
    expect(github.refs.has(draftRefName(created.id))).toBe(true);

    const incompleteManifest = createMemoryManifest();
    incompleteManifest.value = {
      databaseId: DB_ID,
      repository: REPO,
      complete: false,
      refs: {},
      drafts: [],
      versions: savedManifest.versions.slice(0, 1),
    };
    const refusedIncomplete = await rejectionOf<MigrationError>(
      importDrafts({ ...deps, manifest: incompleteManifest }),
    );
    expect(refusedIncomplete).toBeInstanceOf(MigrationError);
    expect(refusedIncomplete.message).toContain("取り込み後の編集");
    expect((await rawVersionTexts(created.id)).length).toBe(2);
  });

  it("recovers from stopping import at every batch/run call (both before-apply and lost-response)", async () => {
    const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
    const { ghHandlers, deps } = setup({}, { github });

    let current = await ghHandlers.createArticle(web, { type: "blog", slug: "many", body: "V0" });
    for (let i = 1; i <= 55; i += 1) {
      current = await ghHandlers.updateArticle(web, {
        id: current.id,
        revision: current.revision,
        body: `V${i}`,
      });
    }

    await d1.setMode("frozen");
    let totalBatches = 0;
    const countingDb: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      async batch(statements) {
        totalBatches += 1;
        return d1.db.batch(statements);
      },
    };
    await importDrafts({ ...deps, db: countingDb });
    expect(totalBatches).toBeGreaterThanOrEqual(2);

    for (const mode of ["before-apply", "lost-response"] as const) {
      for (let failAt = 1; failAt <= totalBatches; failAt += 1) {
        await d1.reset();
        await d1.setMode("frozen");
        const manifest = createMemoryManifest();
        let calls = 0;
        const flakyDb: DraftsDatabase = {
          prepare: (query) => d1.db.prepare(query),
          async batch(statements) {
            calls += 1;
            if (calls === failAt) {
              if (mode === "lost-response") {
                await d1.db.batch(statements);
              }
              throw new Error("simulated failure");
            }
            return d1.db.batch(statements);
          },
        };

        await rejectionOf(importDrafts({ ...deps, db: flakyDb, manifest }));
        await importDrafts({ ...deps, manifest });
        expect((await verifyMigration({ ...deps, manifest }, { after: "import" })).matched).toBe(
          true,
        );
      }
    }
  });

  it("stops writing when mode turns d1 mid-import", async () => {
    const { ghHandlers, deps } = setup();
    let current = await ghHandlers.createArticle(web, { type: "blog", slug: "switch", body: "V0" });
    for (let i = 1; i <= 52; i += 1) {
      current = await ghHandlers.updateArticle(web, {
        id: current.id,
        revision: current.revision,
        body: `V${i}`,
      });
    }

    await d1.setMode("frozen");
    let batchCount = 0;
    const switchingDb: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      async batch(statements) {
        batchCount += 1;
        if (batchCount === 2) {
          await d1.setMode("d1");
        }
        return d1.db.batch(statements);
      },
    };

    const error = await rejectionOf<MigrationError>(importDrafts({ ...deps, db: switchingDb }));
    expect(error).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(current.id)).toBeNull();
  });

  it("stops writing when mode turns d1 before import on an empty GitHub repository", async () => {
    const { deps } = setup({});
    await d1.setMode("frozen");
    let switched = false;
    const switchingDb: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      async batch(statements) {
        if (!switched) {
          switched = true;
          await d1.setMode("d1");
        }
        return d1.db.batch(statements);
      },
    };

    const error = await rejectionOf<MigrationError>(importDrafts({ ...deps, db: switchingDb }));
    expect(error).toBeInstanceOf(MigrationError);
  });

  it("detects saves that started just before frozen via both verifyMigration and checkRefs", async () => {
    const { github, ghHandlers, deps } = setup();
    const d1Draft = await ghHandlers.createArticle(web, { type: "blog", slug: "adv", body: "V1" });
    const toClose = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "close",
      body: "C1",
    });

    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await checkRefs(deps)).matched).toBe(true);

    await ghHandlers.updateArticle(web, { id: d1Draft.id, revision: d1Draft.revision, body: "V2" });
    await ghHandlers.createArticle(web, { type: "blog", slug: "new-on-gh", body: "New" });
    await ghHandlers.discardDraft(web, { id: toClose.id, revision: toClose.revision });

    const refsResult = await checkRefs(deps);
    expect(refsResult.matched).toBe(false);
    expect(refsResult.mismatched).toBe(4);

    const verifyResult = await verifyMigration(deps, { after: "import" });
    expect(verifyResult.matched).toBe(false);
    expect(verifyResult.mismatched).toBeGreaterThanOrEqual(3);
    expect(github.refs.size).toBeGreaterThan(0);
  });

  it("reports mismatch when D1 body differs by 1 char, misses a version, or has a different revision", async () => {
    const { ghHandlers, deps } = setup();
    const a1 = await ghHandlers.createArticle(web, { type: "blog", slug: "mismatch", body: "V1" });
    await ghHandlers.updateArticle(web, { id: a1.id, revision: a1.revision, body: "V2" });

    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    await d1.db
      .prepare("UPDATE drafts SET text = ? WHERE article_id = ?")
      .bind((await rawDraftText(a1.id))!.replace("V2", "V3"), a1.id)
      .run();
    await d1.db
      .prepare(
        "UPDATE versions SET text = ? WHERE seq = (SELECT MAX(seq) FROM versions WHERE article_id = ?)",
      )
      .bind((await rawVersionTexts(a1.id)).at(-1)!.replace("V2", "V3"), a1.id)
      .run();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(false);

    await d1.reset();
    await d1.setMode("frozen");
    await importDrafts(deps);
    await d1.db
      .prepare(
        "DELETE FROM versions WHERE seq = (SELECT MIN(seq) FROM versions WHERE article_id = ?)",
      )
      .bind(a1.id)
      .run();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(false);

    await d1.reset();
    await d1.setMode("frozen");
    await importDrafts(deps);
    const fakeId = "f".repeat(40);
    await d1.db
      .prepare("UPDATE drafts SET revision = ? WHERE article_id = ?")
      .bind(`v1:d:${fakeId}`, a1.id)
      .run();
    await d1.db
      .prepare(
        "UPDATE versions SET id = ? WHERE seq = (SELECT MAX(seq) FROM versions WHERE article_id = ?)",
      )
      .bind(fakeId, a1.id)
      .run();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(false);
  });

  it("writes back publish, discard, delete (with/without draft), recreate, D1-only create, and restore without resurrecting old drafts or leaking main commits", async () => {
    const pubWithDraft = "blog/pub-with-draft.md";
    const pubNoDraft = "blog/pub-no-draft.md";
    const delWithDraft = "blog/del-with-draft.md";
    const delNoDraft = "blog/del-no-draft.md";
    const recreateId = "blog/recreate.md";
    const base = (slug: string, title: string, isPublish: boolean) =>
      [
        "---",
        `title: ${title}`,
        `slug: ${slug}`,
        `isPublish: ${isPublish}`,
        ...(isPublish ? ["publishDate: 2026-01-01", "publishedOnce: true"] : []),
        "---",
        `Body ${slug}.\n`,
      ].join("\n");

    const { github, ghHandlers, d1Handlers, deps } = setup({
      [pubWithDraft]: base("pub-with-draft", "PubWithDraft", true),
      [pubNoDraft]: base("pub-no-draft", "PubNoDraft", true),
      [delWithDraft]: base("del-with-draft", "DelWithDraft", true),
      [delNoDraft]: base("del-no-draft", "DelNoDraft", true),
      [recreateId]: base("recreate", "Recreate", false),
    });

    const beforePub = await ghHandlers.getArticle(web, { id: pubWithDraft, ref: "draft" });
    await ghHandlers.updateArticle(web, {
      id: pubWithDraft,
      revision: beforePub.revision,
      body: "Old pub draft.\n",
    });

    const beforeDel = await ghHandlers.getArticle(web, { id: delWithDraft, ref: "draft" });
    await ghHandlers.updateArticle(web, {
      id: delWithDraft,
      revision: beforeDel.revision,
      body: "Old del draft.\n",
    });

    const beforeRec = await ghHandlers.getArticle(web, { id: recreateId, ref: "draft" });
    await ghHandlers.updateArticle(web, {
      id: recreateId,
      revision: beforeRec.revision,
      body: "Old recreate.\n",
    });

    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    const pubDraft = await d1Handlers.getArticle(web, { id: pubWithDraft, ref: "draft" });
    const pubEdited = await d1Handlers.updateArticle(cli, {
      id: pubWithDraft,
      revision: pubDraft.revision,
      body: "Published from D1.\n",
    });
    await d1Handlers.publishArticle(cli, { id: pubWithDraft, revision: pubEdited.revision });

    const pubNoDraftDoc = await d1Handlers.getArticle(web, { id: pubNoDraft, ref: "draft" });
    await d1Handlers.publishArticle(web, { id: pubNoDraft, revision: pubNoDraftDoc.revision });

    const delDraftDoc = await d1Handlers.getArticle(web, { id: delWithDraft, ref: "draft" });
    await d1Handlers.deleteArticle(web, { id: delWithDraft, revision: delDraftDoc.revision });

    const delNoDraftDoc = await d1Handlers.getArticle(web, { id: delNoDraft, ref: "draft" });
    await d1Handlers.deleteArticle(web, { id: delNoDraft, revision: delNoDraftDoc.revision });

    const recDraft = await d1Handlers.getArticle(web, { id: recreateId, ref: "draft" });
    await d1Handlers.discardDraft(web, { id: recreateId, revision: recDraft.revision });
    const recFresh = await d1Handlers.getArticle(web, { id: recreateId, ref: "draft" });
    await d1Handlers.updateArticle(web, {
      id: recreateId,
      revision: recFresh.revision,
      body: "Recreated.\n",
    });

    const d1Only = await d1Handlers.createArticle(web, {
      type: "blog",
      slug: "d1-only",
      body: "D1 V1.\n",
    });
    const d1OnlyV2 = await d1Handlers.updateArticle(cli, {
      id: d1Only.id,
      revision: d1Only.revision,
      body: "D1 V2.\n",
    });
    const d1OnlyV1Id = d1Only.revision.slice("v1:d:".length);
    await d1Handlers.restoreVersion(web, {
      id: d1Only.id,
      revision: d1OnlyV2.revision,
      commit: d1OnlyV1Id,
    });

    const d1MainPubId = "blog/d1-pub.md";
    const d1MainPub = await d1Handlers.createArticle(web, {
      type: "blog",
      slug: "d1-pub",
      title: "D1Pub",
      category: "tech",
      body: "D1 pub body.\n",
    });
    await d1Handlers.publishArticle(web, { id: d1MainPub.id, revision: d1MainPub.revision });

    await d1.setMode("frozen");
    await writeBack(deps);
    const verified = await verifyMigration(deps, { after: "write-back" });
    expect(verified.matched).toBe(true);

    expect((await ghHandlers.getArticle(web, { id: pubWithDraft, ref: "draft" })).hasDraft).toBe(
      false,
    );
    expect((await ghHandlers.getArticle(web, { id: pubWithDraft, ref: "draft" })).body).toBe(
      "Published from D1.\n",
    );

    const d1PubHistory = await d1Handlers.listHistory(web, { id: pubWithDraft });
    const ghPubHistory = await ghHandlers.listHistory(web, { id: pubWithDraft });
    expect(ghPubHistory).toEqual(d1PubHistory);
    expect(
      (
        await ghHandlers.listVersions(web, {
          id: pubWithDraft,
          lifecycle: ghPubHistory[0]!.lifecycleId!,
        })
      ).length,
    ).toBe(
      (
        await d1Handlers.listVersions(web, {
          id: pubWithDraft,
          lifecycle: d1PubHistory[0]!.lifecycleId!,
        })
      ).length,
    );

    expect((await ghHandlers.listHistory(web, { id: d1MainPubId })).length).toBe(1);
    expect(
      (
        await ghHandlers.listVersions(web, {
          id: d1MainPubId,
          lifecycle: (await ghHandlers.listHistory(web, { id: d1MainPubId }))[0]!.lifecycleId!,
        })
      ).length,
    ).toBe(1);

    const d1Removed = await d1Handlers.listArticles(web, { removed: true, limit: 20 });
    const ghRemoved = await ghHandlers.listArticles(web, { removed: true, limit: 20 });
    expect(ghRemoved.items.map((item) => item.id).sort()).toEqual(
      d1Removed.items.map((item) => item.id).sort(),
    );

    expect((await ghHandlers.getArticle(web, { id: recreateId, ref: "draft" })).body).toBe(
      "Recreated.\n",
    );
    expect((await ghHandlers.listHistory(web, { id: recreateId })).map((h) => h.state)).toEqual([
      "editing",
      "discarded",
    ]);

    const d1OnlyVersions = await ghHandlers.listVersions(web, { id: d1Only.id });
    expect(d1OnlyVersions).toHaveLength(3);
    const restoredVersion = await ghHandlers.getVersion(web, {
      id: d1Only.id,
      commit: d1OnlyVersions[0]!.restoredFrom!,
    });
    expect(restoredVersion.body).toBe("D1 V1.\n");

    const ghOnlyCommit = await github.readFiles([
      { commitOid: d1OnlyVersions[0]!.commit, path: d1Only.id },
    ]);
    expect(ghOnlyCommit[0]?.committedDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("remaps restored_from to new GitHub OID, leaves unmapped OIDs as-is, and sets commit dates to created_at (seconds)", async () => {
    const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
    const mainOid = github.refs.get("refs/heads/main")!;
    const { ghHandlers, deps } = setup({}, { github });

    const externalOid = mainOid;
    const lifecycleId = "20270102T010000Z-abc123";
    const v1Id = "1".repeat(40);
    const v2Id = "2".repeat(40);
    const v3Id = "3".repeat(40);

    await d1.db.batch([
      d1.db
        .prepare(
          "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at) VALUES (?, ?, ?, ?, 'web', ?, ?)",
        )
        .bind(
          v1Id,
          PUBLISHED_ID,
          lifecycleId,
          "First body\n",
          externalOid,
          "2027-01-02T03:04:05.789Z",
        ),
      d1.db
        .prepare(
          "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at) VALUES (?, ?, ?, ?, 'cli', NULL, ?)",
        )
        .bind(v2Id, PUBLISHED_ID, lifecycleId, "Second body\n", "2027-01-02T03:05:06.456Z"),
      d1.db
        .prepare(
          "INSERT INTO versions (id, article_id, lifecycle_id, text, actor, restored_from, created_at) VALUES (?, ?, ?, ?, 'web', ?, ?)",
        )
        .bind(v3Id, PUBLISHED_ID, lifecycleId, "First body\n", v1Id, "2027-01-02T03:06:07.123Z"),
      d1.db
        .prepare(
          "INSERT INTO drafts (article_id, revision, text, lifecycle_id, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, 'web')",
        )
        .bind(
          PUBLISHED_ID,
          `v1:d:${v3Id}`,
          "First body\n",
          lifecycleId,
          "2027-01-02T03:06:07.123Z",
        ),
    ]);

    await d1.setMode("frozen");
    await writeBack(deps);

    const versions = await ghHandlers.listVersions(web, { id: PUBLISHED_ID });
    expect(versions).toHaveLength(3);
    expect(versions.map((v) => v.committedDate)).toEqual([
      "2027-01-02T03:06:07Z",
      "2027-01-02T03:05:06Z",
      "2027-01-02T03:04:05Z",
    ]);

    expect(versions[2]?.restoredFrom).toBe(externalOid);
    expect(versions[1]?.restoredFrom).toBeNull();
    expect(versions[0]?.restoredFrom).toBe(versions[2]?.commit);
    const restored = await ghHandlers.getVersion(web, {
      id: PUBLISHED_ID,
      commit: versions[0]!.restoredFrom!,
    });
    expect(restored.body).toBe("First body\n");
  });

  it("recovers when writeBack stops at every createCommit and updateRefs call (including lost updateRefs response)", async () => {
    const { github, ghHandlers, d1Handlers, deps } = setup();
    const a = await ghHandlers.createArticle(web, { type: "blog", slug: "wb", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    const a2 = await d1Handlers.updateArticle(web, { id: a.id, revision: a.revision, body: "V2" });
    await d1Handlers.discardDraft(web, { id: a.id, revision: a2.revision });
    const b = await d1Handlers.createArticle(cli, { type: "blog", slug: "wb-new", body: "New1" });
    await d1Handlers.updateArticle(cli, { id: b.id, revision: b.revision, body: "New2" });

    const initialRefs = new Map(github.refs);
    const wrapGitHub = (
      overrides: Partial<Pick<GitHubGateway, "createCommit" | "updateRefs">>,
    ): GitHubGateway => ({
      readRef: (n) => github.readRef(n),
      listRefs: (p) => github.listRefs(p),
      readSyncState: () => github.readSyncState(),
      readMainArticles: () => github.readMainArticles(),
      readFiles: (r) => github.readFiles(r),
      readTextFile: (o, p) => github.readTextFile(o, p),
      listCommits: (h, p) => github.listCommits(h, p),
      containsCommit: (h, c) => github.containsCommit(h, c),
      listRunsForCommit: (c) => github.listRunsForCommit(c),
      createCommit: overrides.createCommit ?? ((c: NewCommit) => github.createCommit(c)),
      updateRefs: overrides.updateRefs ?? ((u: RefUpdate[], b) => github.updateRefs(u, b)),
    });

    let totalCommits = 0;
    let totalRefs = 0;
    const counter = wrapGitHub({
      async createCommit(c: NewCommit) {
        totalCommits += 1;
        return github.createCommit(c);
      },
      async updateRefs(u: RefUpdate[], beforeSend) {
        totalRefs += 1;
        return github.updateRefs(u, beforeSend);
      },
    });

    const resetRefs = () => {
      github.refs.clear();
      for (const [k, v] of initialRefs) {
        github.refs.set(k, v);
      }
    };

    await d1.setMode("frozen");
    await writeBack({ ...deps, github: counter });
    expect(totalCommits).toBe(3);
    expect(totalRefs).toBe(2);

    for (let stopCommit = 1; stopCommit <= totalCommits; stopCommit += 1) {
      resetRefs();
      let seen = 0;
      const flaky = wrapGitHub({
        async createCommit(c) {
          seen += 1;
          if (seen === stopCommit) {
            throw new Error("commit failed");
          }
          return github.createCommit(c);
        },
      });
      await rejectionOf(writeBack({ ...deps, github: flaky }));
      await writeBack(deps);
      expect((await verifyMigration(deps, { after: "write-back" })).matched).toBe(true);
    }

    for (const mode of ["before-apply", "lost-response"] as const) {
      for (let stopRef = 1; stopRef <= totalRefs; stopRef += 1) {
        resetRefs();
        let seen = 0;
        const flaky = wrapGitHub({
          async updateRefs(u, beforeSend) {
            seen += 1;
            if (seen === stopRef) {
              if (mode === "lost-response") {
                await github.updateRefs(u, beforeSend);
                throw new GitHubError("unavailable", "lost");
              }
              throw new Error("update failed");
            }
            return github.updateRefs(u, beforeSend);
          },
        });
        if (mode === "lost-response") {
          const first = await writeBack({ ...deps, github: flaky });
          expect(first.updatedLifecycles).toBe(totalRefs);
          const second = await writeBack(deps);
          expect(second.updatedLifecycles).toBe(0);
        } else {
          await rejectionOf(writeBack({ ...deps, github: flaky }));
          await writeBack(deps);
        }
        expect((await verifyMigration(deps, { after: "write-back" })).matched).toBe(true);
      }
    }
  });

  it("stops writeBack before writing anything to GitHub when drafts disagree, GitHub has an extra draft, or GitHub advanced", async () => {
    const { github, ghHandlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "guard",
      body: "V1",
    });
    await d1.setMode("frozen");
    await importDrafts(deps);
    const commitsBefore = github.createdCommits;
    const refsBefore = new Map(github.refs);

    await d1.db
      .prepare("UPDATE drafts SET text = ? WHERE article_id = ?")
      .bind("corrupted", created.id)
      .run();
    await rejectionOf<MigrationError>(writeBack(deps));
    expect(github.createdCommits).toBe(commitsBefore);
    expect(github.refs).toEqual(refsBefore);

    await d1.reset();
    await d1.setMode("frozen");
    await importDrafts(deps);
    await ghHandlers.createArticle(web, { type: "blog", slug: "gh-only", body: "Only GH" });
    const commitsWithExtra = github.createdCommits;
    const refsWithExtra = new Map(github.refs);
    await rejectionOf<MigrationError>(writeBack(deps));
    expect(github.createdCommits).toBe(commitsWithExtra);
    expect(github.refs).toEqual(refsWithExtra);

    await d1.reset();
    await d1.setMode("frozen");
    await importDrafts(deps);
    github.refs.delete(draftRefName("blog/gh-only.md"));
    await ghHandlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "GH moved",
    });
    const commitsMoved = github.createdCommits;
    const refsMoved = new Map(github.refs);
    await rejectionOf<MigrationError>(writeBack(deps));
    expect(github.createdCommits).toBe(commitsMoved);
    expect(github.refs).toEqual(refsMoved);
  });

  it("checks mode and jobs in beforeSend and stops writeBack if state changes", async () => {
    const { github, ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "bs", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "V2" });
    await d1.setMode("frozen");

    const refsBefore = new Map(github.refs);
    const wrapped: GitHubGateway = {
      ...github,
      readRef: (n) => github.readRef(n),
      listRefs: (p) => github.listRefs(p),
      readSyncState: () => github.readSyncState(),
      readMainArticles: () => github.readMainArticles(),
      readFiles: (r) => github.readFiles(r),
      readTextFile: (o, p) => github.readTextFile(o, p),
      listCommits: (h, p) => github.listCommits(h, p),
      containsCommit: (h, c) => github.containsCommit(h, c),
      listRunsForCommit: (c) => github.listRunsForCommit(c),
      createCommit: async (c) => {
        const oid = await github.createCommit(c);
        await d1.setMode("d1");
        return oid;
      },
      updateRefs: (u, beforeSend) => github.updateRefs(u, beforeSend),
    };

    const error = await rejectionOf<MigrationError>(writeBack({ ...deps, github: wrapped }));
    expect(error).toBeInstanceOf(MigrationError);
    expect(github.refs).toEqual(refsBefore);
  });

  it("refuses import when the only change after the last import is a discarded draft", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "only", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    await d1Handlers.discardDraft(web, { id: created.id, revision: created.revision });
    await d1.setMode("frozen");

    expect(await rejectionOf(importDrafts(deps))).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toBeNull();
  });

  it("refuses writeBack when GitHub and D1 each saved a different version after import", async () => {
    const { github, ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "fork", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    const edit = { id: created.id, revision: created.revision };
    await ghHandlers.updateArticle(web, { ...edit, body: "GitHub side" });
    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { ...edit, body: "D1 side" });
    await d1.setMode("frozen");

    const commitsBefore = github.createdCommits;
    const refsBefore = new Map(github.refs);
    expect(await rejectionOf(writeBack(deps))).toBeInstanceOf(MigrationError);
    expect(github.createdCommits).toBe(commitsBefore);
    expect(github.refs).toEqual(refsBefore);
  });

  it("reports mismatch after import when any recorded field of an older version differs", async () => {
    const { ghHandlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "meta", body: "V1" });
    await ghHandlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "V2",
    });
    await d1.setMode("frozen");

    const changes = [
      ["id", "e".repeat(40)],
      ["restored_from", "e".repeat(40)],
      ["actor", "cli"],
      ["created_at", "2020-01-01T00:00:00.000Z"],
    ] as const;

    for (const [column, value] of changes) {
      await importDrafts({ ...deps, manifest: createMemoryManifest() });
      await d1.db.prepare(`UPDATE versions SET ${column} = ? WHERE seq = 1`).bind(value).run();
      expect((await verifyMigration(deps, { after: "import" })).matched, column).toBe(false);
      await d1.reset();
      await d1.setMode("frozen");
    }
  });

  it("refuses import when the only change after the last import is an added history", async () => {
    const { d1Handlers, deps } = setup();
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    const created = await d1Handlers.createArticle(web, { type: "blog", slug: "gone", body: "V1" });
    await d1Handlers.discardDraft(web, { id: created.id, revision: created.revision });
    await d1.setMode("frozen");

    expect(await rejectionOf(importDrafts(deps))).toBeInstanceOf(MigrationError);
    expect(await rawVersionTexts(created.id)).toHaveLength(1);
  });

  it("can retry a stopped import that was replacing rows of an earlier import", async () => {
    const { github, ghHandlers, deps } = setup();
    const old = await ghHandlers.createArticle(web, { type: "blog", slug: "old", body: "Old" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    github.refs.delete(draftRefName(old.id));
    await ghHandlers.createArticle(web, { type: "blog", slug: "new", body: "New" });
    const stoppedDb: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      batch: async () => {
        throw new Error("simulated failure");
      },
    };
    await rejectionOf(importDrafts({ ...deps, db: stoppedDb }));
    expect(await rawDraftText(old.id)).not.toBeNull();

    await importDrafts(deps);
    expect(await rawDraftText(old.id)).toBeNull();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);
  });

  it("refuses every command when the manifest belongs to another repository or database", async () => {
    const { github, ghHandlers, d1Handlers, manifest, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "aim", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);
    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "V2" });
    await d1.setMode("frozen");

    const commitsBefore = github.createdCommits;
    const refsBefore = new Map(github.refs);
    const manifestBefore = await manifest.read();

    for (const target of [{ repository: "owner/other" }, { databaseId: "other-db" }]) {
      const other = { ...deps, ...target };
      const runs = [
        () => importDrafts(other),
        () => verifyMigration(other, { after: "import" }),
        () => verifyMigration(other, { after: "write-back" }),
        () => checkRefs(other),
        () => writeBack(other),
      ];
      for (const run of runs) {
        const error = await rejectionOf(run());
        expect(error).toBeInstanceOf(MigrationError);
        expect(error.message).toContain("対象データベースまたはリポジトリが一致しません");
      }
    }

    expect(github.createdCommits).toBe(commitsBefore);
    expect(github.refs).toEqual(refsBefore);
    expect(await manifest.read()).toEqual(manifestBefore);
  });

  it("still runs verification and write-back without a manifest, but reports that the target was not checked", async () => {
    const { deps, ghHandlers } = setup({});
    await ghHandlers.createArticle(web, { type: "blog", slug: "lost", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);

    let unchecked = 0;
    const observed: MigrationDeps = {
      ...deps,
      onTargetUnchecked: () => {
        unchecked += 1;
      },
    };

    await verifyMigration(observed, { after: "import" });
    await writeBack(observed);
    expect(unchecked).toBe(0);

    const withoutManifest = { ...observed, manifest: createMemoryManifest() };
    expect((await verifyMigration(withoutManifest, { after: "import" })).matched).toBe(true);
    expect(unchecked).toBe(1);

    await writeBack(withoutManifest);
    expect(unchecked).toBe(2);
  });

  it("refuses checkRefs while the manifest is from an unfinished import, even when refs are unchanged", async () => {
    const manifest = createMemoryManifest();
    const { deps, ghHandlers } = setup({}, { manifest });
    await ghHandlers.createArticle(web, { type: "blog", slug: "half", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await checkRefs(deps)).matched).toBe(true);

    manifest.value = { ...manifest.writes.at(-1)!, complete: false };

    expect(await rejectionOf(checkRefs(deps))).toBeInstanceOf(MigrationError);
  });

  it("reports mismatch when D1 has an extra history or its histories are in the wrong order", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    for (const body of ["First", "Second"]) {
      const draft = await ghHandlers.createArticle(web, { type: "blog", slug: "twice", body });
      await ghHandlers.discardDraft(web, { id: draft.id, revision: draft.revision });
    }
    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    await d1.db.prepare("UPDATE versions SET seq = 10 WHERE seq = 1").run();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(false);
    await d1.db.prepare("UPDATE versions SET seq = 1 WHERE seq = 10").run();
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);

    await d1.setMode("d1");
    const extra = await d1Handlers.createArticle(web, { type: "blog", slug: "extra", body: "X" });
    await d1Handlers.discardDraft(web, { id: extra.id, revision: extra.revision });
    await d1.setMode("frozen");
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(false);
  });

  it("refuses D1 data whose draft and last version disagree on time or actor", async () => {
    const { ghHandlers, deps } = setup();
    await ghHandlers.createArticle(web, { type: "blog", slug: "row", body: "V1" });
    await d1.setMode("frozen");

    const changes = [
      ["updated_at", "2020-01-01T00:00:00.000Z"],
      ["updated_by", "cli"],
    ] as const;
    for (const [column, value] of changes) {
      await importDrafts(deps);
      await d1.db.prepare(`UPDATE drafts SET ${column} = ?`).bind(value).run();
      const error = await rejectionOf(verifyMigration(deps, { after: "import" }));
      expect(error, column).toBeInstanceOf(MigrationError);
    }
  });

  it("keeps refusing import after a write-back check that did not match", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "keep", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);
    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "V2" });
    await d1.setMode("frozen");

    expect((await verifyMigration(deps, { after: "write-back" })).matched).toBe(false);
    expect(await rejectionOf(importDrafts(deps))).toBeInstanceOf(MigrationError);
    expect(await rawDraftText(created.id)).toContain("V2");
  });

  it("refuses writeBack when GitHub closed a draft that D1 is still editing", async () => {
    const { github, ghHandlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "shut", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);
    await ghHandlers.discardDraft(web, { id: created.id, revision: created.revision });

    const commitsBefore = github.createdCommits;
    const refsBefore = new Map(github.refs);
    expect(await rejectionOf(writeBack(deps))).toBeInstanceOf(MigrationError);
    expect(github.createdCommits).toBe(commitsBefore);
    expect(github.refs).toEqual(refsBefore);
  });

  it("refuses GitHub data with a version missing its file or a history ref naming another lifecycle", async () => {
    const id = "blog/odd.md";
    const message = "Save\n\nCMS-Actor: web\nCMS-Lifecycle: 20270101T000001Z-abc123\n";
    const { github, deps } = setup();
    await d1.setMode("frozen");

    const first = await github.createCommit({
      parentOid: null,
      message,
      files: [{ path: id, text: "V1" }],
    });
    const withoutFile = await github.createCommit({
      parentOid: first,
      message,
      files: [{ path: id, text: null }],
    });
    const last = await github.createCommit({
      parentOid: withoutFile,
      message,
      files: [{ path: id, text: "V3" }],
    });

    github.refs.set(draftRefName(id), last);
    expect(await rejectionOf(importDrafts(deps))).toBeInstanceOf(MigrationError);
    github.refs.delete(draftRefName(id));

    github.refs.set(historyRefName(id, "20270101T000002Z-zzz999"), first);
    expect(await rejectionOf(importDrafts(deps))).toBeInstanceOf(MigrationError);
    expect(await rawVersionTexts(id)).toEqual([]);
  });

  it("refuses writeBack unless the store is frozen and has no unfinished job", async () => {
    const { github, ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, { type: "blog", slug: "gate", body: "V1" });
    await d1.setMode("frozen");
    await importDrafts(deps);
    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "V2" });

    const commitsBefore = github.createdCommits;
    const refsBefore = new Map(github.refs);

    for (const mode of ["d1", "github"] as const) {
      await d1.setMode(mode);
      expect(await rejectionOf(writeBack(deps))).toBeInstanceOf(MigrationError);
    }

    await d1.setMode("frozen");
    await insertJob(PUBLISHED_ID);
    expect(await rejectionOf(writeBack(deps))).toBeInstanceOf(MigrationError);

    expect(github.createdCommits).toBe(commitsBefore);
    expect(github.refs).toEqual(refsBefore);
  });

  it("supports writeBack -> verify(write-back) -> github edit -> import again", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "cycle",
      body: "V1",
    });

    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    const editedD1 = await d1Handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "V2",
    });

    await d1.setMode("frozen");
    await writeBack(deps);
    expect((await verifyMigration(deps, { after: "write-back" })).matched).toBe(true);

    await d1.setMode("github");
    const ghAfter = await ghHandlers.getArticle(web, { id: created.id, ref: "draft" });
    await ghHandlers.updateArticle(cli, { id: created.id, revision: ghAfter.revision, body: "V3" });

    await d1.setMode("frozen");
    await importDrafts(deps);
    expect((await verifyMigration(deps, { after: "import" })).matched).toBe(true);
    expect((await d1Handlers.getArticle(web, { id: created.id, ref: "draft" })).body).toBe("V3");
    expect(editedD1.body).toBe("V2");
  });

  it("lets a device with a pre-migration revision save without data loss and conflicts if another device saved first", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    const draft = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "unsynced",
      body: "Initial.\n",
    });
    const preMigrationRevision = draft.revision;

    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    const saved = await d1Handlers.updateArticle(web, {
      id: draft.id,
      revision: preMigrationRevision,
      body: "Unsynced edit.\n",
    });
    expect(saved.body).toBe("Unsynced edit.\n");

    const conflict = await rejectionOf<CmsApiHttpError>(
      d1Handlers.updateArticle(cli, {
        id: draft.id,
        revision: preMigrationRevision,
        body: "Stale edit.\n",
      }),
    );
    expect(conflict.code).toBe("REVISION_CONFLICT");
    expect((await d1Handlers.getArticle(web, { id: draft.id, ref: "draft" })).body).toBe(
      "Unsynced edit.\n",
    );
  });

  it("retries createCommit on GitHub unavailable up to 5 attempts using retryAfterSeconds", async () => {
    const { github, ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "retry",
      body: "V1",
    });
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "V2" });
    await d1.setMode("frozen");

    const sleeps: number[] = [];
    const waits: number[] = [];
    let attempts = 0;
    const flaky: GitHubGateway = {
      ...github,
      readRef: (n) => github.readRef(n),
      listRefs: (p) => github.listRefs(p),
      readSyncState: () => github.readSyncState(),
      readMainArticles: () => github.readMainArticles(),
      readFiles: (r) => github.readFiles(r),
      readTextFile: (o, p) => github.readTextFile(o, p),
      listCommits: (h, p) => github.listCommits(h, p),
      containsCommit: (h, c) => github.containsCommit(h, c),
      listRunsForCommit: (c) => github.listRunsForCommit(c),
      updateRefs: (u, beforeSend) => github.updateRefs(u, beforeSend),
      async createCommit(c) {
        attempts += 1;
        if (attempts <= 4) {
          throw new GitHubError("unavailable", "rate limit", attempts === 1 ? 12 : undefined);
        }
        return github.createCommit(c);
      },
    };

    const result = await writeBack({
      ...deps,
      github: flaky,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onWait: (seconds) => waits.push(seconds),
    });
    expect(result.writtenVersions).toBe(1);
    expect(sleeps).toEqual([12_000, 60_000, 60_000, 60_000]);
    expect(waits).toEqual([12, 60, 60, 60]);
  });

  it("counts ignored refs without migrating them while still tracking them in checkRefs, and never leaks IDs or bodies in errors or results", async () => {
    const secretId = "blog/秘密の記事ID.md";
    const secretBody = "秘密の本文テキストXYZ";
    const { github, deps } = setup({});

    const validOid = await github.createCommit({
      parentOid: null,
      message: "Save\n\nCMS-Actor: web\nCMS-Lifecycle: 20270101T000001Z-abc123\n",
      files: [{ path: secretId, text: secretBody }],
      date: "2027-01-01T00:00:01Z",
    });
    github.refs.set(draftRefName(secretId), validOid);
    github.refs.set("refs/heads/draft/invalid-path.txt", validOid);
    github.refs.set("refs/history/blog/bad-ref", validOid);

    await d1.setMode("frozen");
    const imported = await importDrafts(deps);
    expect(imported.ignoredRefs).toBe(2);
    expect(JSON.stringify(imported)).not.toContain(secretId);
    expect(JSON.stringify(imported)).not.toContain(secretBody);

    const verified = await verifyMigration(deps, { after: "import" });
    expect(verified.matched).toBe(true);
    expect(verified.ignoredRefs).toBe(2);
    expect(JSON.stringify(verified)).not.toContain(secretId);
    expect(JSON.stringify(verified)).not.toContain(secretBody);

    github.refs.set("refs/history/blog/bad-ref", "9".repeat(40));
    const checked = await checkRefs(deps);
    expect(checked.matched).toBe(false);
    expect(checked.mismatched).toBe(1);

    await d1.db
      .prepare("UPDATE drafts SET text = ? WHERE article_id = ?")
      .bind("changed", secretId)
      .run();
    const error = await rejectionOf<MigrationError>(writeBack(deps));
    expect(error).toBeInstanceOf(MigrationError);
    expect(error.message).not.toContain(secretId);
    expect(error.message).not.toContain(secretBody);

    expect(gitBlobOid("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });

  it("writes back and verifies a draft that is not yet stored in versions", async () => {
    const fixedNow = makeClock(Date.UTC(2027, 0, 2, 10, 0, 0), 10_000);
    const { github, ghHandlers, d1Handlers, deps } = setup({}, { now: fixedNow });
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "unsaved-wb",
      body: "v0\n",
    });

    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "unsaved body 日本語\r\n",
      autosave: true,
    });
    expect(await rawVersionTexts(created.id)).toHaveLength(1);

    await d1.setMode("frozen");
    const wb = await writeBack(deps);
    expect(wb.writtenVersions).toBe(1);
    const verified = await verifyMigration(deps, { after: "write-back" });
    expect(verified.matched).toBe(true);
    expect(await rawVersionTexts(created.id)).toHaveLength(1);
    expect(github.fileAt(draftRefName(created.id), created.id)).toContain(
      "unsaved body 日本語\r\n",
    );
  });

  it("refuses writeBack when a draft shares a version ID with an earlier or mismatched version", async () => {
    const { ghHandlers, d1Handlers, deps } = setup();
    const created = await ghHandlers.createArticle(web, {
      type: "blog",
      slug: "not-last",
      body: "v0\n",
    });
    await d1.setMode("frozen");
    await importDrafts(deps);

    await d1.setMode("d1");
    await d1Handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "v1\n",
    });
    await d1.db
      .prepare("UPDATE drafts SET revision = ? WHERE article_id = ?")
      .bind(created.revision, created.id)
      .run();

    await d1.setMode("frozen");
    await expect(writeBack(deps)).rejects.toThrow("最後の版ではありません");

    await d1.db
      .prepare("UPDATE drafts SET revision = 'v1:d:' WHERE article_id = ?")
      .bind(created.id)
      .run();
    await expect(writeBack(deps)).rejects.toThrow("版番号の形式が不正です");
  });
});
