import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import type { DraftsDatabase, DraftsPreparedStatement } from "@/server/d1/database";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { createArticleHandlers } from "@/server/github/article-store";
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
  "Hello body.",
  "",
].join("\n");

const d1 = useTestD1();

function setup(
  files: Record<string, string> = { [PUBLISHED_ID]: PUBLISHED_FILE },
  db: DraftsDatabase = d1.db,
) {
  const github = new FakeGitHub(files);
  const store = createD1DraftStore(github, db, { sleep: async () => {} });
  const handlers = createArticleHandlers(github, store);
  return { github, store, handlers };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

async function countRows(table: "drafts" | "versions" | "jobs"): Promise<number> {
  const row = await d1.db
    .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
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

describe("D1 draft store", () => {
  it("adds one version per save and none for no-op or rejected saves", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const first = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "First.\n",
    });
    expect(await countRows("versions")).toBe(2);

    const noop = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: first.revision,
      body: "First.\n",
    });
    expect(noop.revision).toBe(first.revision);
    expect(await countRows("versions")).toBe(2);

    const conflict = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: main.revision,
        body: "Stale.\n",
      }),
    );
    expect(conflict.code).toBe("REVISION_CONFLICT");
    expect(await countRows("versions")).toBe(2);

    await handlers.updateArticle(cli, {
      id: PUBLISHED_ID,
      revision: first.revision,
      body: "Second.\n",
    });
    expect(await countRows("versions")).toBe(3);

    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    expect(versions).toHaveLength(3);
    expect(versions[0]?.actor).toBe("cli");
  });

  it("keeps the original main text including CRLF as a version on first save", async () => {
    const crlfFile = PUBLISHED_FILE.replaceAll("\n", "\r\n");
    const { handlers } = setup({ [PUBLISHED_ID]: crlfFile });
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "Updated.\n",
    });

    const rows = await d1.db
      .prepare("SELECT text, actor FROM versions WHERE article_id = ? ORDER BY seq ASC")
      .bind(PUBLISHED_ID)
      .all<{ text: string; actor: string }>();

    expect(rows.results).toHaveLength(2);
    expect(rows.results[0]).toEqual({ text: crlfFile, actor: "web" });
    expect(rows.results[1]?.text).toContain("Updated.\n");
  });

  it.each(["frozen", "github"] as const)(
    "rejects writes with 503 and leaves tables untouched when mode is %s",
    async (mode) => {
      const { handlers } = setup();
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "fresh",
        body: "Initial.\n",
      });
      const edited = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "Edited.\n",
      });
      const draftsBefore = await countRows("drafts");
      const versionsBefore = await countRows("versions");
      const mainBefore = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "main" });

      await d1.setMode(mode);

      const save = await rejectionOf(
        handlers.updateArticle(web, {
          id: edited.id,
          revision: edited.revision,
          body: "Changed.\n",
        }),
      );
      const create = await rejectionOf(
        handlers.createArticle(web, { type: "blog", slug: "another" }),
      );
      const discard = await rejectionOf(
        handlers.discardDraft(web, { id: edited.id, revision: edited.revision }),
      );
      const restore = await rejectionOf(
        handlers.restoreVersion(web, {
          id: edited.id,
          revision: edited.revision,
          commit: created.revision.slice("v1:d:".length),
        }),
      );
      const unpublish = await rejectionOf(
        handlers.unpublishArticle(web, { id: PUBLISHED_ID, revision: mainBefore.revision }),
      );

      for (const error of [save, create, discard, restore, unpublish]) {
        expect(error.status).toBe(503);
        expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
      }
      expect(await countRows("drafts")).toBe(draftsBefore);
      expect(await countRows("versions")).toBe(versionsBefore);
    },
  );

  it("rejects writes with 503 and leaves tables untouched when a job exists", async () => {
    const { handlers } = setup();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "locked",
      body: "Initial.\n",
    });
    const edited = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: "Edited.\n",
    });
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "main" });
    await insertJob(edited.id);
    await insertJob(PUBLISHED_ID);
    const versionsBefore = await countRows("versions");

    const save = await rejectionOf(
      handlers.updateArticle(web, {
        id: edited.id,
        revision: edited.revision,
        body: "Changed.\n",
      }),
    );
    const discard = await rejectionOf(
      handlers.discardDraft(web, { id: edited.id, revision: edited.revision }),
    );
    const restore = await rejectionOf(
      handlers.restoreVersion(web, {
        id: edited.id,
        revision: edited.revision,
        commit: created.revision.slice("v1:d:".length),
      }),
    );
    const open = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: main.revision,
        body: "Edit.\n",
      }),
    );
    const unpublish = await rejectionOf(
      handlers.unpublishArticle(web, { id: PUBLISHED_ID, revision: main.revision }),
    );

    for (const error of [save, discard, restore, open, unpublish]) {
      expect(error.status).toBe(503);
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    }
    expect(await countRows("versions")).toBe(versionsBefore);
    expect(await countRows("drafts")).toBe(1);
  });

  it("accepts only one of two concurrent saves from the same revision", async () => {
    const { handlers } = setup();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "race",
      body: "Start.\n",
    });

    const results = await Promise.allSettled([
      handlers.updateArticle(web, { id: created.id, revision: created.revision, body: "A.\n" }),
      handlers.updateArticle(cli, { id: created.id, revision: created.revision, body: "B.\n" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as CmsApiHttpError).code).toBe("REVISION_CONFLICT");
    expect(await countRows("versions")).toBe(2);
  });

  function afterFirstBatch(action: () => void | Promise<void>, failures = 0): DraftsDatabase {
    let batches = 0;
    return {
      prepare: (query) => d1.db.prepare(query),
      async batch<T>(statements: DraftsPreparedStatement[]) {
        batches += 1;
        if (batches > 1 && batches <= 1 + failures) {
          throw new Error("connection failed");
        }
        const results = await d1.db.batch<T>(statements);
        if (batches === 1) {
          await action();
        }
        return results;
      },
    };
  }

  function publishElsewhere(github: FakeGitHub) {
    return async () => {
      const oid = await github.createCommit({
        parentOid: github.refs.get("refs/heads/main") ?? null,
        message: "Concurrent publish",
        files: [{ path: PUBLISHED_ID, text: PUBLISHED_FILE.replace("Hello body.", "Other.") }],
      });
      github.refs.set("refs/heads/main", oid);
    };
  }

  async function firstSaveWhileMainMoves(
    beforeUndo: () => void | Promise<void> = () => {},
    failures = 0,
  ) {
    const files = { [PUBLISHED_ID]: PUBLISHED_FILE };
    const github = new FakeGitHub(files);
    const publish = publishElsewhere(github);
    const db = afterFirstBatch(async () => {
      await publish();
      await beforeUndo();
    }, failures);
    const store = createD1DraftStore(github, db, { sleep: async () => {} });
    const handlers = createArticleHandlers(github, store);
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    return rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: original.revision,
        body: "Mine.\n",
      }),
    );
  }

  it.each([0, 2])(
    "removes the outdated draft and its versions when main moves during the first save (%i failures)",
    async (failures) => {
      const error = await firstSaveWhileMainMoves(undefined, failures);

      expect(error.code).toBe("REVISION_CONFLICT");
      expect(await countRows("drafts")).toBe(0);
      expect(await countRows("versions")).toBe(0);
    },
  );

  it("reports 503 when the outdated draft cannot be removed because the store was frozen", async () => {
    const error = await firstSaveWhileMainMoves(() => d1.setMode("frozen"));

    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(await countRows("drafts")).toBe(1);
  });

  it("keeps earlier lifecycles when the outdated draft is removed", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const earlier = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "Earlier.\n",
    });
    await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: earlier.revision });

    await firstSaveWhileMainMoves();

    expect(await countRows("versions")).toBe(2);
    expect(await handlers.listHistory(web, { id: PUBLISHED_ID })).toHaveLength(1);
  });

  it("does not discard a draft another device saved after it was read", async () => {
    const { store, handlers } = setup();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
    const [stale] = await store.readAll();
    const newer = await handlers.updateArticle(cli, {
      id: created.id,
      revision: created.revision,
      body: "Newer.\n",
    });

    const error = await rejectionOf(store.discard(stale!));

    expect(error.code).toBe("REVISION_CONFLICT");
    expect((await store.readAll())[0]?.revision).toBe(newer.revision);
  });

  it("keeps another device's draft and versions when undoOpen runs after it moved on", async () => {
    const { github, store } = setup();
    const mainOid = github.refs.get("refs/heads/main") ?? "";

    const openedRev = await store.open(
      PUBLISHED_ID,
      { mainOid, text: PUBLISHED_FILE },
      { subject: "Open", actor: "web", text: PUBLISHED_FILE.replace("Hello body.", "First.") },
    );
    const [openedDraft] = await store.readAll();
    const nextRev = await store.save(openedDraft!, {
      subject: "Next",
      actor: "cli",
      text: PUBLISHED_FILE.replace("Hello body.", "Second."),
    });

    await store.undoOpen(PUBLISHED_ID, openedRev);

    const [remaining] = await store.readAll();
    expect(remaining?.revision).toBe(nextRev);
    expect(await countRows("versions")).toBe(3);
  });

  it("returns success if batch() applied before losing the response, and 503 otherwise", async () => {
    let mode: "apply-then-throw" | "throw-before-apply" = "apply-then-throw";
    const flakyDb: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      async batch<T>(statements: DraftsPreparedStatement[]) {
        if (mode === "apply-then-throw") {
          await d1.db.batch<T>(statements);
          throw new Error("lost response");
        }
        throw new Error("connection failed");
      },
    };
    const { handlers } = setup({ [PUBLISHED_ID]: PUBLISHED_FILE }, flakyDb);
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "Applied.\n",
    });
    const savedAgain = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: saved.revision,
      body: "Applied again.\n",
    });
    expect(savedAgain.body).toBe("Applied again.\n");
    expect(await countRows("drafts")).toBe(1);

    mode = "throw-before-apply";
    const failed = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: savedAgain.revision,
        body: "Lost.\n",
      }),
    );
    expect(failed.status).toBe(503);
    expect(failed.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(await countRows("versions")).toBe(3);

    const notDiscarded = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: savedAgain.revision }),
    );
    expect(notDiscarded.code).toBe("UPSTREAM_UNAVAILABLE");

    mode = "apply-then-throw";
    await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: savedAgain.revision });
    expect(await countRows("drafts")).toBe(0);
  });

  it("allows exactly 500,000 UTF-8 bytes and rejects 500,001 bytes with 422 without writing", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const encoder = new TextEncoder();
    const prefixBytes = encoder.encode(`---\n${main.frontmatterRaw}---\n`).byteLength;
    const japaneseCount = Math.floor((500_000 - prefixBytes) / 3);
    const fillerBytes = 500_000 - prefixBytes - japaneseCount * 3;
    const exactBody = `${"あ".repeat(japaneseCount)}${"a".repeat(fillerBytes)}`;

    expect(encoder.encode(`---\n${main.frontmatterRaw}---\n${exactBody}`).byteLength).toBe(500_000);

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: exactBody,
    });
    expect(saved.hasDraft).toBe(true);
    expect(await countRows("versions")).toBe(2);

    const tooLarge = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: saved.revision,
        body: `${exactBody}a`,
      }),
    );
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.code).toBe("PAYLOAD_TOO_LARGE");
    expect(await countRows("versions")).toBe(2);
  });

  it("answers 404 for commits that are not in D1 version history", async () => {
    const { github, handlers } = setup();
    const mainOid = github.refs.get("refs/heads/main") ?? "";

    const error = await rejectionOf(
      handlers.getVersion(web, { id: PUBLISHED_ID, commit: mainOid }),
    );

    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
  });

  it("handles Japanese article IDs", async () => {
    const id = "blog/日本語記事.md";
    const file = [
      "---",
      "title: 日本語",
      "slug: 日本語記事",
      "isPublish: false",
      "---",
      "本文です。\n",
    ].join("\n");
    const { handlers } = setup({ [id]: file });

    const original = await handlers.getArticle(web, { id, ref: "draft" });
    const updated = await handlers.updateArticle(web, {
      id,
      revision: original.revision,
      body: "更新後の本文。\n",
    });

    const loaded = await handlers.getArticle(web, { id, ref: "draft" });
    expect(loaded.revision).toBe(updated.revision);
    expect(loaded.body).toBe("更新後の本文。\n");
  });

  it("returns 501 NOT_IMPLEMENTED for publish and delete", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const publish = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: main.revision }),
    );
    const del = await rejectionOf(
      handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: main.revision }),
    );

    expect(publish.status).toBe(501);
    expect(publish.code).toBe("NOT_IMPLEMENTED");
    expect(del.status).toBe(501);
    expect(del.code).toBe("NOT_IMPLEMENTED");
  });
});
