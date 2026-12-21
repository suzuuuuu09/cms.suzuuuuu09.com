import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { readSweepArticles } from "@/server/github/sweep-articles";
import { PUBLIC_COPY_GRACE_MS } from "@/server/r2/public-copies";
import { sweepPublicCopies } from "@/server/r2/public-copy-sweep";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";
import { FakeGitHub } from "./fake-github";
import { createFakePublicCopies } from "./fake-public-copies";
import { sha256Hex } from "./test-utils";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const T0 = 1_700_000_000_000;
const KEY_1 = "assets/post-1700000000000-0123abcd.webp";
const KEY_2 = "assets/other-1700000000000-deadbeef.webp";

afterEach(() => {
  vi.restoreAllMocks();
});

async function seedDraft(bucket: FakeAssetBucket, key: string, payload = key) {
  const bytes = webpBytes(payload);
  const sha256 = await sha256Hex(bytes);
  bucket.seed(key, bytes, { sha256 }, "image/webp");
  return { bytes, sha256 };
}

function setup(initialMain: Record<string, string> = {}) {
  let currentTime = T0;
  const now = () => currentTime;
  const advance = (ms: number) => {
    currentTime += ms;
  };

  const github = new FakeGitHub(initialMain);
  const draftBucket = new FakeAssetBucket();
  const publicBucket = new FakeAssetBucket();
  const reserve = fakeReserve({ ok: true, reservationId: 1 });
  const tracker = createFakePublicCopies(now);

  const handlers = createGitHubArticleHandlers(github, {
    now: () => new Date(currentTime),
    sleep: async () => {},
    assetUpload: {
      bucket: draftBucket,
      publicStorage: { bucket: publicBucket, copies: tracker.store },
      reserveR2Write: reserve.reserveR2Write,
      assetIndex: tracker.assetIndex,
    },
  });

  const sweep = () =>
    sweepPublicCopies({
      publicBucket,
      draftBucket,
      copies: tracker.store,
      readArticles: () => readSweepArticles(github),
      now,
    });

  return { github, handlers, draftBucket, publicBucket, reserve, tracker, sweep, advance, now };
}

async function createAndPublish(ctx: ReturnType<typeof setup>, slug: string, body: string) {
  const created = await ctx.handlers.createArticle(web, {
    type: "blog",
    slug,
    title: slug,
    category: "tech",
  });
  const updated = await ctx.handlers.updateArticle(web, {
    id: created.id,
    revision: created.revision,
    body,
  });
  await ctx.handlers.publishArticle(web, { id: updated.id, revision: updated.revision });
  return ctx.handlers.getArticle(web, { id: updated.id, ref: "draft" });
}

describe("public copy sweep (ADR-108)", () => {
  it("skips readArticles and R2 when nothing is tracked", async () => {
    const ctx = setup();
    const readArticles = vi.fn(async () => []);

    const results = await sweepPublicCopies({
      publicBucket: ctx.publicBucket,
      draftBucket: ctx.draftBucket,
      copies: ctx.tracker.store,
      readArticles,
      now: ctx.now,
    });

    expect(results).toEqual([]);
    expect(readArticles).not.toHaveBeenCalled();
    expect(ctx.publicBucket.heads).toEqual([]);
    expect(ctx.publicBucket.deletes).toEqual([]);
  });

  it("throws before beginSweep when the public bucket cannot delete", async () => {
    const ctx = setup();
    ctx.tracker.raw.track(KEY_1);
    const bucketWithoutDelete = {
      head: ctx.publicBucket.head.bind(ctx.publicBucket),
      get: ctx.publicBucket.get.bind(ctx.publicBucket),
      put: ctx.publicBucket.put.bind(ctx.publicBucket),
    };

    await expect(
      sweepPublicCopies({
        publicBucket: bucketWithoutDelete,
        draftBucket: ctx.draftBucket,
        copies: ctx.tracker.store,
        readArticles: () => readSweepArticles(ctx.github),
        now: ctx.now,
      }),
    ).rejects.toThrow(/delete/i);
    expect(ctx.tracker.rows()[0]?.deleting_until).toBeNull();
  });

  it("deletes copies left behind by unpublish, delete, image removal, 409, and 503 on the second sweep after 20 hours", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    // 1. unpublish
    {
      const ctx = setup();
      await seedDraft(ctx.draftBucket, KEY_1);
      const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
      await ctx.handlers.unpublishArticle(web, { id: published.id, revision: published.revision });

      expect(await ctx.sweep()).toEqual([{ key: KEY_1, outcome: "unused" }]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);

      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second.map((r) => [r.key, r.outcome])).toEqual([[KEY_1, "deleted"]]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);
      expect(ctx.tracker.rows()).toEqual([]);
      expect(ctx.tracker.assetIndex.list({ scope: "public" })).toEqual([]);
      expect(ctx.draftBucket.objects.has(KEY_1)).toBe(true);
    }

    // 2. deleteArticle
    {
      const ctx = setup();
      await seedDraft(ctx.draftBucket, KEY_1);
      const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
      await ctx.handlers.deleteArticle(web, { id: published.id, revision: published.revision });

      await ctx.sweep();
      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second.map((r) => r.outcome)).toEqual(["deleted"]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);
    }

    // 3. update removing image
    {
      const ctx = setup();
      await seedDraft(ctx.draftBucket, KEY_1);
      const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
      const edited = await ctx.handlers.updateArticle(web, {
        id: published.id,
        revision: published.revision,
        body: "Image removed.\n",
      });
      await ctx.handlers.publishArticle(web, { id: edited.id, revision: edited.revision });

      await ctx.sweep();
      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second.map((r) => r.outcome)).toEqual(["deleted"]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);
    }

    // 4. publish 409 conflict after copy
    {
      const ctx = setup();
      await seedDraft(ctx.draftBucket, KEY_1);
      const created = await ctx.handlers.createArticle(web, {
        type: "blog",
        slug: "post",
        title: "Post",
        category: "tech",
      });
      const updated = await ctx.handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: `![[${KEY_1}]]\n`,
      });
      const competing = await ctx.github.createCommit({
        parentOid: ctx.github.refs.get("refs/heads/main") ?? null,
        message: "Competing publish",
        files: [{ path: "blog/competing.md", text: "---\ntitle: Other\nisPublish: true\n---\n" }],
      });
      ctx.github.faults.push((fake) => {
        fake.refs.set("refs/heads/main", competing);
      });
      await expect(
        ctx.handlers.publishArticle(web, { id: updated.id, revision: updated.revision }),
      ).rejects.toMatchObject({ status: 409 });
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);

      await ctx.sweep();
      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second.map((r) => r.outcome)).toEqual(["deleted"]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);
    }

    // 5. publish 503 after copy
    {
      const ctx = setup();
      await seedDraft(ctx.draftBucket, KEY_1);
      const created = await ctx.handlers.createArticle(web, {
        type: "blog",
        slug: "post",
        title: "Post",
        category: "tech",
      });
      const updated = await ctx.handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        body: `![[${KEY_1}]]\n`,
      });
      ctx.github.faults.push("refuse", "refuse", "refuse");
      await expect(
        ctx.handlers.publishArticle(web, { id: updated.id, revision: updated.revision }),
      ).rejects.toMatchObject({ status: 503 });
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);

      await ctx.sweep();
      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second.map((r) => r.outcome)).toEqual(["deleted"]);
      expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);
    }
  });

  it("keeps images referenced by another public article, fixed page, unreadable frontmatter, or missing isPublish", async () => {
    const fileName = KEY_1.slice(KEY_1.lastIndexOf("/") + 1);
    const cases: Array<[string, Record<string, string>]> = [
      [
        "another public article",
        {
          "blog/other.md": `---\ntitle: Other\nslug: other\nisPublish: true\n---\nSee ${fileName}\n`,
        },
      ],
      [
        "fixed page even when isPublish is false",
        {
          "about.md": `---\ntitle: About\nisPublish: false\n---\nSee ${fileName}\n`,
        },
      ],
      [
        "article with unreadable frontmatter",
        {
          "blog/broken.md": `---\ntitle: [unterminated\nisPublish: false\n---\nSee ${fileName}\n`,
        },
      ],
      [
        "article without isPublish",
        {
          "blog/legacy.md": `---\ntitle: Legacy\nslug: legacy\n---\nSee ${fileName}\n`,
        },
      ],
    ];

    for (const [label, mainFiles] of cases) {
      const ctx = setup(mainFiles);
      await seedDraft(ctx.draftBucket, KEY_1);
      const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
      await ctx.handlers.unpublishArticle(web, { id: published.id, revision: published.revision });

      const first = await ctx.sweep();
      expect(first, label).toEqual([{ key: KEY_1, outcome: "in-use" }]);
      ctx.advance(PUBLIC_COPY_GRACE_MS);
      const second = await ctx.sweep();
      expect(second, label).toEqual([{ key: KEY_1, outcome: "in-use" }]);
      expect(ctx.publicBucket.objects.has(KEY_1), label).toBe(true);
    }
  });

  it("never deletes untracked objects even when their key matches ASSET_KEY_RE", async () => {
    const ctx = setup();
    const { sha256 } = await seedDraft(ctx.draftBucket, KEY_1);
    ctx.publicBucket.seed(KEY_1, webpBytes("legacy"), { sha256 }, "image/webp");

    expect(await ctx.sweep()).toEqual([]);
    ctx.advance(PUBLIC_COPY_GRACE_MS);
    expect(await ctx.sweep()).toEqual([]);
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);
    expect(ctx.publicBucket.deletes).toEqual([]);
  });

  it("keeps the R2 object when sha256 metadata is missing or invalid and removes only tracking rows", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = setup();
    ctx.publicBucket.seed(KEY_1, webpBytes("foreign"), undefined, "image/webp");
    ctx.tracker.raw.track(KEY_1);
    ctx.tracker.assetIndex.record({
      key: KEY_1,
      scope: "public",
      size: 10,
      contentType: "image/webp",
      uploadedAt: T0,
    });

    await ctx.sweep();
    ctx.advance(PUBLIC_COPY_GRACE_MS);
    const results = await ctx.sweep();

    expect(results.map((r) => [r.key, r.outcome])).toEqual([[KEY_1, "not-ours"]]);
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);
    expect(ctx.publicBucket.deletes).toEqual([]);
    expect(ctx.tracker.rows()).toEqual([]);
    expect(ctx.tracker.assetIndex.list({ scope: "public" })).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(KEY_1));
  });

  it("keeps the last copy when a non-public article references it and the draft bucket lacks matching sha256", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = setup();
    await seedDraft(ctx.draftBucket, KEY_1);
    const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
    await ctx.handlers.unpublishArticle(web, { id: published.id, revision: published.revision });
    ctx.draftBucket.objects.delete(KEY_1);

    await ctx.sweep();
    ctx.advance(PUBLIC_COPY_GRACE_MS);
    const results = await ctx.sweep();

    expect(results.map((r) => [r.key, r.outcome])).toEqual([[KEY_1, "kept-last-copy"]]);
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);
    expect(ctx.publicBucket.deletes).toEqual([]);
  });

  it("deletes nothing and does not call finishSweep when readArticles throws", async () => {
    const ctx = setup();
    const { sha256 } = await seedDraft(ctx.draftBucket, KEY_1);
    ctx.publicBucket.seed(KEY_1, webpBytes("copy"), { sha256 }, "image/webp");
    ctx.tracker.raw.track(KEY_1);
    ctx.tracker.raw.finishSweep([{ key: KEY_1, outcome: "unused" }], T0);
    ctx.advance(PUBLIC_COPY_GRACE_MS);

    const finishSpy = vi.spyOn(ctx.tracker.store, "finishSweep");
    await expect(
      sweepPublicCopies({
        publicBucket: ctx.publicBucket,
        draftBucket: ctx.draftBucket,
        copies: ctx.tracker.store,
        readArticles: async () => {
          throw new Error("github down");
        },
        now: ctx.now,
      }),
    ).rejects.toThrow("github down");

    expect(ctx.publicBucket.deletes).toEqual([]);
    expect(finishSpy).not.toHaveBeenCalled();
  });

  it("continues deleting other keys when head fails for one key", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = setup();
    const first = await seedDraft(ctx.draftBucket, KEY_1);
    const second = await seedDraft(ctx.draftBucket, KEY_2);
    ctx.publicBucket.seed(KEY_1, first.bytes, { sha256: first.sha256 }, "image/webp");
    ctx.publicBucket.seed(KEY_2, second.bytes, { sha256: second.sha256 }, "image/webp");
    ctx.tracker.raw.track(KEY_1);
    ctx.tracker.raw.track(KEY_2);

    const originalHead = ctx.publicBucket.head.bind(ctx.publicBucket);
    vi.spyOn(ctx.publicBucket, "head").mockImplementation(async (key) => {
      if (key === KEY_1) {
        throw new Error("r2 head failed");
      }
      return originalHead(key);
    });

    await ctx.sweep();
    ctx.advance(PUBLIC_COPY_GRACE_MS);
    const results = await ctx.sweep();

    expect(results.map((r) => [r.key, r.outcome])).toEqual([
      [KEY_2, "deleted"],
      [KEY_1, "failed"],
    ]);
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);
    expect(ctx.publicBucket.objects.has(KEY_2)).toBe(false);
  });

  it("copies the asset again when an unpublished article is republished after sweep deletion", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = setup();
    await seedDraft(ctx.draftBucket, KEY_1);
    const published = await createAndPublish(ctx, "post", `![[${KEY_1}]]\n`);
    const unpublished = await ctx.handlers.unpublishArticle(web, {
      id: published.id,
      revision: published.revision,
    });
    expect(ctx.publicBucket.puts).toHaveLength(1);

    await ctx.sweep();
    ctx.advance(PUBLIC_COPY_GRACE_MS);
    await ctx.sweep();
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(false);

    const latest = await ctx.handlers.getArticle(web, { id: unpublished.id, ref: "draft" });
    await ctx.handlers.publishArticle(web, { id: latest.id, revision: latest.revision });
    expect(ctx.publicBucket.puts).toHaveLength(2);
    expect(ctx.publicBucket.objects.has(KEY_1)).toBe(true);
    expect(ctx.tracker.rows()).toEqual([{ key: KEY_1, unused_since: null, deleting_until: null }]);
  });

  it("clears tracking without calling delete when the public object is already absent", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = setup();
    ctx.tracker.raw.track(KEY_1);
    ctx.tracker.raw.finishSweep([{ key: KEY_1, outcome: "unused" }], T0);
    ctx.advance(PUBLIC_COPY_GRACE_MS);

    const results = await ctx.sweep();

    expect(results.map((r) => [r.key, r.outcome])).toEqual([[KEY_1, "deleted"]]);
    expect(ctx.publicBucket.deletes).toEqual([]);
    expect(ctx.tracker.rows()).toEqual([]);
  });
});
