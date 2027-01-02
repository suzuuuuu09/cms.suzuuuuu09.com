import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  type DraftsDatabase,
  draftsUnavailableError,
  readStoreMode,
  type StoreMode,
} from "@/server/d1/database";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { draftRefName } from "@/server/github/ref-names";
import { createModeSwitchedHandlers } from "@/server/mode-switch";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const MODE_INDEPENDENT = new Set<keyof CmsApiHandlers>([
  "getAsset",
  "listAssets",
  "rebuildAssetIndex",
  "getSettings",
  "updateSettings",
  "getDeployStatus",
]);

function stubHandlers(label: string) {
  const calls: string[] = [];
  const make = (name: string) =>
    vi.fn(async () => {
      calls.push(`${label}:${name}`);
      return {} as never;
    });
  const handlers: CmsApiHandlers = {
    listArticles: make("listArticles"),
    getSyncState: make("getSyncState"),
    getArticle: make("getArticle"),
    listBacklinks: make("listBacklinks"),
    createArticle: make("createArticle"),
    duplicateArticle: make("duplicateArticle"),
    updateArticle: make("updateArticle"),
    publishArticle: make("publishArticle"),
    getPublicationCheck: make("getPublicationCheck"),
    getDeployStatus: make("getDeployStatus"),
    unpublishArticle: make("unpublishArticle"),
    deleteArticle: make("deleteArticle"),
    discardDraft: make("discardDraft"),
    listHistory: make("listHistory"),
    listVersions: make("listVersions"),
    getVersion: make("getVersion"),
    restoreVersion: make("restoreVersion"),
    uploadAsset: make("uploadAsset"),
    getAsset: make("getAsset"),
    listAssets: make("listAssets"),
    listOrphanAssets: make("listOrphanAssets"),
    deleteAsset: make("deleteAsset"),
    rebuildAssetIndex: make("rebuildAssetIndex"),
    getSettings: make("getSettings"),
    updateSettings: make("updateSettings"),
  };
  return { handlers, calls };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

describe("mode switch", () => {
  it.each(["github", "d1", "frozen"] as const)(
    "sends every draft-dependent operation where mode %s says",
    async (mode) => {
      const github = stubHandlers("github");
      const d1 = stubHandlers("d1");
      const settleJobs = vi.fn(async () => {});
      const switched = createModeSwitchedHandlers(async () => mode, settleJobs, {
        github: github.handlers,
        d1: d1.handlers,
      });
      const names = (Object.keys(switched) as Array<keyof CmsApiHandlers>).filter(
        (name) => !MODE_INDEPENDENT.has(name),
      );

      const results = await Promise.allSettled(
        names.map((name) =>
          (switched[name] as (principal: CmsApiPrincipal, input: unknown) => Promise<unknown>)(
            web,
            { id: "blog/a.md" },
          ),
        ),
      );

      const expectedCalls = names.map((name) => `${mode}:${name}`).sort();
      expect([...github.calls, ...d1.calls].sort()).toEqual(mode === "frozen" ? [] : expectedCalls);
      expect(results.every((result) => result.status === "rejected")).toBe(mode === "frozen");
      if (mode === "github") {
        expect(settleJobs).not.toHaveBeenCalled();
      } else {
        expect(settleJobs).toHaveBeenCalledTimes(9);
      }
    },
  );

  it("settles jobs with the expected article IDs before running d1 or rejecting frozen", async () => {
    for (const mode of ["d1", "frozen"] as const) {
      const settled: Array<string | undefined> = [];
      const events: string[] = [];
      const github = stubHandlers("github");
      const d1 = stubHandlers("d1");
      const switched = createModeSwitchedHandlers(
        async () => mode,
        async (articleId) => {
          events.push("settle");
          settled.push(articleId);
        },
        { github: github.handlers, d1: d1.handlers },
      );

      const calls: Array<[string, () => Promise<unknown>, string | undefined]> = [
        ["getSyncState", () => switched.getSyncState(web), undefined],
        [
          "createArticle",
          () => switched.createArticle(web, { type: "blog", slug: "a" }),
          undefined,
        ],
        [
          "duplicateArticle",
          () => switched.duplicateArticle(web, { id: "blog/a.md", revision: "r", slug: "b" }),
          undefined,
        ],
        [
          "updateArticle",
          () => switched.updateArticle(web, { id: "blog/u.md", revision: "r" }),
          "blog/u.md",
        ],
        [
          "publishArticle",
          () => switched.publishArticle(web, { id: "blog/p.md", revision: "r" }),
          "blog/p.md",
        ],
        [
          "unpublishArticle",
          () => switched.unpublishArticle(web, { id: "blog/up.md", revision: "r" }),
          "blog/up.md",
        ],
        [
          "deleteArticle",
          () => switched.deleteArticle(web, { id: "blog/d.md", revision: "r" }),
          "blog/d.md",
        ],
        [
          "discardDraft",
          () => switched.discardDraft(web, { id: "blog/dc.md", revision: "r" }),
          "blog/dc.md",
        ],
        [
          "restoreVersion",
          () => switched.restoreVersion(web, { id: "blog/rv.md", revision: "r", commit: "c" }),
          "blog/rv.md",
        ],
      ];

      for (const [label, call, expectedId] of calls) {
        if (mode === "frozen") {
          const error = await rejectionOf(call());
          expect(error.status, label).toBe(503);
          expect(error.code, label).toBe("UPSTREAM_UNAVAILABLE");
        } else {
          await call();
        }
        expect(settled.at(-1), label).toBe(expectedId);
      }

      expect(events).toHaveLength(calls.length);
      expect(github.calls).toEqual([]);
      expect(d1.calls).toHaveLength(mode === "frozen" ? 0 : calls.length);

      settled.length = 0;
      const nonSettling = [
        () => switched.listArticles(web, { limit: 20 }),
        () => switched.getArticle(web, { id: "blog/a.md", ref: "draft" }),
        () => switched.listBacklinks(web, { id: "blog/a.md" }),
        () => switched.getPublicationCheck(web, { id: "blog/a.md" }),
        () => switched.listHistory(web, { id: "blog/a.md" }),
        () => switched.listVersions(web, { id: "blog/a.md" }),
        () => switched.getVersion(web, { id: "blog/a.md", commit: "c" }),
        () => switched.uploadAsset(web, {} as never),
        () => switched.listOrphanAssets(web),
        () => switched.deleteAsset(web, { key: "assets/a.webp" }),
      ];
      await Promise.allSettled(nonSettling.map((call) => call()));
      expect(settled).toEqual([]);
    }
  });

  it("returns 503 for reads and writes including no-op updates when frozen", async () => {
    const github = stubHandlers("github");
    const d1 = stubHandlers("d1");
    const settleJobs = vi.fn(async () => {});
    const switched = createModeSwitchedHandlers(async () => "frozen", settleJobs, {
      github: github.handlers,
      d1: d1.handlers,
    });

    const read = await rejectionOf(switched.getArticle(web, { id: "blog/a.md", ref: "draft" }));
    const list = await rejectionOf(switched.listArticles(web, { limit: 20 }));
    const update = await rejectionOf(
      switched.updateArticle(web, { id: "blog/a.md", revision: "v1:m:x" }),
    );

    for (const error of [read, list, update]) {
      expect(error.status).toBe(503);
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    }
    expect(github.calls).toEqual([]);
    expect(d1.calls).toEqual([]);
    expect(settleJobs).toHaveBeenCalledTimes(1);
    expect(settleJobs).toHaveBeenCalledWith("blog/a.md");
  });

  it("keeps mode-independent operations working on github even when frozen", async () => {
    const readMode = vi.fn(async (): Promise<StoreMode> => "frozen");
    const settleJobs = vi.fn(async () => {});
    const github = stubHandlers("github");
    const d1 = stubHandlers("d1");
    const switched = createModeSwitchedHandlers(readMode, settleJobs, {
      github: github.handlers,
      d1: d1.handlers,
    });

    await switched.getAsset(web, { key: "assets/a.webp" });
    await switched.listAssets(web, {});
    await switched.rebuildAssetIndex(web);
    await switched.getSettings(web);
    await switched.updateSettings(web, { settings: {} as never, revision: "r1" });
    await switched.getDeployStatus(web, { commitSha: "a".repeat(40) });

    expect(readMode).not.toHaveBeenCalled();
    expect(settleJobs).not.toHaveBeenCalled();
    expect(d1.calls).toEqual([]);
    expect(github.calls).toEqual([
      "github:getAsset",
      "github:listAssets",
      "github:rebuildAssetIndex",
      "github:getSettings",
      "github:updateSettings",
      "github:getDeployStatus",
    ]);
  });

  it("returns 503 without calling either store when mode cannot be read", async () => {
    const fakeDbs: DraftsDatabase[] = [
      {
        prepare: () => ({
          bind: function () {
            return this;
          },
          first: async () => {
            throw new Error("no such table: store_state");
          },
          all: async () => ({ results: [], meta: { changes: 0 } }),
          run: async () => ({ results: [], meta: { changes: 0 } }),
        }),
        batch: async () => [],
      },
      {
        prepare: () => ({
          bind: function () {
            return this;
          },
          first: async () => null,
          all: async () => ({ results: [], meta: { changes: 0 } }),
          run: async () => ({ results: [], meta: { changes: 0 } }),
        }),
        batch: async () => [],
      },
      {
        prepare: () => ({
          bind: function () {
            return this;
          },
          first: async () => ({ mode: "unknown" }) as never,
          all: async () => ({ results: [], meta: { changes: 0 } }),
          run: async () => ({ results: [], meta: { changes: 0 } }),
        }),
        batch: async () => [],
      },
    ];

    for (const db of fakeDbs) {
      const github = stubHandlers("github");
      const d1 = stubHandlers("d1");
      const settleJobs = vi.fn(async () => {});
      const switched = createModeSwitchedHandlers(() => readStoreMode(db), settleJobs, {
        github: github.handlers,
        d1: d1.handlers,
      });

      const error = await rejectionOf(switched.getArticle(web, { id: "blog/a.md", ref: "draft" }));
      expect(error.status).toBe(503);
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(github.calls).toEqual([]);
      expect(d1.calls).toEqual([]);
      expect(settleJobs).not.toHaveBeenCalled();
    }
  });

  it("stops retrying updateRefs on GitHub when mode turns frozen between retries", async () => {
    const id = "blog/hello.md";
    const file = "---\ntitle: Hello\nslug: hello\nisPublish: true\n---\nHello.\n";
    const github = new FakeGitHub({ [id]: file });
    github.faults.push("refuse");

    let mode: StoreMode = "github";
    const originalUpdateRefs = github.updateRefs.bind(github);
    github.updateRefs = async (updates, beforeSend) => {
      await originalUpdateRefs(updates, beforeSend);
    };

    const handlers = createGitHubArticleHandlers(github, {
      sleep: async () => {
        mode = "frozen";
      },
      assertWritable: async () => {
        if (mode !== "github") {
          throw draftsUnavailableError("Mode changed.");
        }
      },
    });
    const original = await handlers.getArticle(web, { id, ref: "draft" });

    const error = await rejectionOf(
      handlers.updateArticle(web, { id, revision: original.revision, body: "Changed.\n" }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(github.refs.has(draftRefName(id))).toBe(false);
  });
});
