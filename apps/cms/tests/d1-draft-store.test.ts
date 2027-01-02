import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import type { DraftsDatabase, DraftsPreparedStatement } from "@/server/d1/database";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { createArticleHandlers, createGitHubArticleHandlers } from "@/server/github/article-store";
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

  describe("autosave version retention (ADR-126)", () => {
    function setupWithClock(
      initialIso: string,
      files: Record<string, string> = { [PUBLISHED_ID]: PUBLISHED_FILE },
    ) {
      let current = new Date(initialIso);
      const github = new FakeGitHub(files);
      const store = createD1DraftStore(github, d1.db, {
        now: () => new Date(current),
        sleep: async () => {},
      });
      const handlers = createArticleHandlers(github, store, {
        now: () => new Date(current),
        sleep: async () => {},
      });
      return {
        github,
        store,
        handlers,
        setTime(iso: string) {
          current = new Date(iso);
        },
      };
    }

    async function versionTexts(articleId: string): Promise<string[]> {
      const rows = await d1.db
        .prepare("SELECT text FROM versions WHERE article_id = ? ORDER BY seq ASC")
        .bind(articleId)
        .all<{ text: string }>();
      return rows.results.map((row) => row.text);
    }

    it("skips versions inside the same 5-minute bucket and keeps the previous draft when crossing it", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "bucket",
        body: "v0\n",
      });

      setTime("2027-01-02T10:01:00.000Z");
      const s1 = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "v1\n",
        autosave: true,
      });
      setTime("2027-01-02T10:04:59.999Z");
      const s2 = await handlers.updateArticle(web, {
        id: created.id,
        revision: s1.revision,
        body: "v2\n",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:05:00.000Z");
      const s3 = await handlers.updateArticle(web, {
        id: created.id,
        revision: s2.revision,
        body: "v3\n",
        autosave: true,
      });
      expect(s3.revision).not.toBe(s2.revision);
      const textsAfterCross = await versionTexts(created.id);
      expect(textsAfterCross).toHaveLength(2);
      expect(textsAfterCross[0]).toContain("v0\n");
      expect(textsAfterCross[1]).toContain("v2\n");
    });

    it("keeps the previous draft only when text shrinks by 200 characters or more", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const baseBody = "あ".repeat(300);
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "shrink",
        body: baseBody,
      });

      setTime("2027-01-02T10:00:10.000Z");
      const afterBase = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: `${baseBody}い`,
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:20.000Z");
      const shrink199Body = "あ".repeat(102);
      expect(baseBody.length + 1 - shrink199Body.length).toBe(199);
      const after199 = await handlers.updateArticle(web, {
        id: created.id,
        revision: afterBase.revision,
        body: shrink199Body,
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:30.000Z");
      const afterRefill = await handlers.updateArticle(web, {
        id: created.id,
        revision: after199.revision,
        body: "😀".repeat(200),
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:35.000Z");
      const after199Emoji = await handlers.updateArticle(web, {
        id: created.id,
        revision: afterRefill.revision,
        body: "😀",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:40.000Z");
      const afterRefillAgain = await handlers.updateArticle(web, {
        id: created.id,
        revision: after199Emoji.revision,
        body: "😀".repeat(200),
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:45.000Z");
      await handlers.updateArticle(web, {
        id: created.id,
        revision: afterRefillAgain.revision,
        body: "",
        autosave: true,
      });
      const texts = await versionTexts(created.id);
      expect(texts).toHaveLength(2);
      expect(texts[1]).toContain("😀".repeat(200));
    });

    it("keeps both the previous draft and the new text on non-autosave (omitted and false)", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "manual",
        body: "v0\n",
      });

      setTime("2027-01-02T10:00:10.000Z");
      const auto1 = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "auto1\n",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:20.000Z");
      const manual1 = await handlers.updateArticle(web, {
        id: created.id,
        revision: auto1.revision,
        body: "manual1\n",
      });
      expect((await versionTexts(created.id)).map((t) => t.split("---\n").at(-1))).toEqual([
        "v0\n",
        "auto1\n",
        "manual1\n",
      ]);

      setTime("2027-01-02T10:00:30.000Z");
      const auto2 = await handlers.updateArticle(web, {
        id: created.id,
        revision: manual1.revision,
        body: "auto2\n",
        autosave: true,
      });
      setTime("2027-01-02T10:00:40.000Z");
      await handlers.updateArticle(web, {
        id: created.id,
        revision: auto2.revision,
        body: "manual2\n",
        autosave: false,
      });
      expect((await versionTexts(created.id)).map((t) => t.split("---\n").at(-1))).toEqual([
        "v0\n",
        "auto1\n",
        "manual1\n",
        "auto2\n",
        "manual2\n",
      ]);
    });

    it("preserves the unselected side when conflict resolution saves without autosave after an autosave", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "conflict-resolve",
        body: "base\n",
      });

      setTime("2027-01-02T10:00:10.000Z");
      const otherDevice = await handlers.updateArticle(cli, {
        id: created.id,
        revision: created.revision,
        body: "other device text\n",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:00:20.000Z");
      const conflict = await rejectionOf(
        handlers.updateArticle(web, {
          id: created.id,
          revision: created.revision,
          body: "my device text\n",
          autosave: true,
        }),
      );
      expect(conflict.code).toBe("REVISION_CONFLICT");

      setTime("2027-01-02T10:00:30.000Z");
      await handlers.updateArticle(web, {
        id: created.id,
        revision: otherDevice.revision,
        body: "my device text\n",
      });

      expect((await versionTexts(created.id)).map((t) => t.split("---\n").at(-1))).toEqual([
        "base\n",
        "other device text\n",
        "my device text\n",
      ]);
    });

    it("does not insert previous draft or update drafts on conflict or while a job exists", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "guarded",
        body: "start\n",
      });

      setTime("2027-01-02T10:00:10.000Z");
      const unsaved = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "unsaved draft\n",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-02T10:10:00.000Z");
      const conflict = await rejectionOf(
        handlers.updateArticle(web, {
          id: created.id,
          revision: created.revision,
          body: "stale\n",
          autosave: true,
        }),
      );
      expect(conflict.code).toBe("REVISION_CONFLICT");
      expect(await countRows("versions")).toBe(1);
      expect((await handlers.getArticle(web, { id: created.id, ref: "draft" })).body).toBe(
        "unsaved draft\n",
      );

      await insertJob(created.id);
      for (const autosave of [true, false]) {
        const blocked = await rejectionOf(
          handlers.updateArticle(web, {
            id: created.id,
            revision: unsaved.revision,
            body: "blocked\n",
            autosave,
          }),
        );
        expect(blocked.status).toBe(503);
        expect(blocked.code).toBe("UPSTREAM_UNAVAILABLE");
        expect(await countRows("versions")).toBe(1);
      }
      const row = await d1.db
        .prepare("SELECT revision, text FROM drafts WHERE article_id = ?")
        .bind(created.id)
        .first<{ revision: string; text: string }>();
      expect(row?.revision).toBe(unsaved.revision);
      expect(row?.text).toContain("unsaved draft\n");
    });

    it("saves the last written draft as a version even when resuming days later", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug: "days-later",
        body: "start\n",
      });

      setTime("2027-01-02T10:00:10.000Z");
      const lastDay0 = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "finished writing\n",
        autosave: true,
      });
      expect(await countRows("versions")).toBe(1);

      setTime("2027-01-12T08:00:00.000Z");
      await handlers.updateArticle(web, {
        id: created.id,
        revision: lastDay0.revision,
        body: "resumed ten days later\n",
        autosave: true,
      });

      expect((await versionTexts(created.id)).map((t) => t.split("---\n").at(-1))).toEqual([
        "start\n",
        "finished writing\n",
      ]);
    });

    it("preserves an unsaved draft on discard, publish, delete, and restore", async () => {
      const { handlers, setTime } = setupWithClock("2027-01-02T10:00:00.000Z");

      const toDiscard = await handlers.createArticle(web, {
        type: "blog",
        slug: "discard-unsaved",
        body: "v0\n",
      });
      setTime("2027-01-02T10:00:10.000Z");
      const discardUnsaved = await handlers.updateArticle(web, {
        id: toDiscard.id,
        revision: toDiscard.revision,
        body: "discard keeps me\n",
        autosave: true,
      });
      await handlers.discardDraft(web, { id: toDiscard.id, revision: discardUnsaved.revision });
      expect((await versionTexts(toDiscard.id)).at(-1)).toContain("discard keeps me\n");

      const toPublish = await handlers.createArticle(web, {
        type: "blog",
        slug: "publish-unsaved",
        title: "Pub",
        category: "tech",
        body: "v0\n",
      });
      setTime("2027-01-02T10:00:20.000Z");
      const publishUnsaved = await handlers.updateArticle(web, {
        id: toPublish.id,
        revision: toPublish.revision,
        body: "publish keeps me\n",
        autosave: true,
      });
      await handlers.publishArticle(web, { id: toPublish.id, revision: publishUnsaved.revision });
      expect((await versionTexts(toPublish.id)).at(-1)).toContain("publish keeps me\n");

      const pubMain = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
      setTime("2027-01-02T10:00:30.000Z");
      const deleteOpen = await handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: pubMain.revision,
        body: "v1\n",
      });
      setTime("2027-01-02T10:00:40.000Z");
      const deleteUnsaved = await handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: deleteOpen.revision,
        body: "delete keeps me\n",
        autosave: true,
      });
      await handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: deleteUnsaved.revision });
      expect((await versionTexts(PUBLISHED_ID)).at(-1)).toContain("delete keeps me\n");

      const toRestore = await handlers.createArticle(web, {
        type: "blog",
        slug: "restore-unsaved",
        body: "original\n",
      });
      const originalCommit = toRestore.revision.slice("v1:d:".length);
      setTime("2027-01-02T10:00:50.000Z");
      const restoreUnsaved = await handlers.updateArticle(web, {
        id: toRestore.id,
        revision: toRestore.revision,
        body: "restore keeps me\n",
        autosave: true,
      });
      await handlers.restoreVersion(web, {
        id: toRestore.id,
        revision: restoreUnsaved.revision,
        commit: originalCommit,
      });
      expect((await versionTexts(toRestore.id)).map((t) => t.split("---\n").at(-1))).toEqual([
        "original\n",
        "restore keeps me\n",
        "original\n",
      ]);
    });

    it("keeps saving every version on GitHub mode even when autosave is true", async () => {
      const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
      const ghHandlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
      const created = await ghHandlers.createArticle(web, {
        type: "blog",
        slug: "gh-autosave",
        body: "v0\n",
      });
      await ghHandlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: "v1\n",
        autosave: true,
      });
      expect(await ghHandlers.listVersions(web, { id: created.id })).toHaveLength(2);
    });
  });
});
