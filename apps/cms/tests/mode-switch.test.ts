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
      const switched = createModeSwitchedHandlers(async () => mode, {
        github: github.handlers,
        d1: d1.handlers,
      });
      const names = (Object.keys(switched) as Array<keyof CmsApiHandlers>).filter(
        (name) => !MODE_INDEPENDENT.has(name),
      );

      const results = await Promise.allSettled(
        names.map((name) => (switched[name] as () => Promise<unknown>)()),
      );

      const expectedCalls = names.map((name) => `${mode}:${name}`).sort();
      expect([...github.calls, ...d1.calls].sort()).toEqual(mode === "frozen" ? [] : expectedCalls);
      expect(results.every((result) => result.status === "rejected")).toBe(mode === "frozen");
    },
  );

  it("returns 503 for reads and writes including no-op updates when frozen", async () => {
    const github = stubHandlers("github");
    const d1 = stubHandlers("d1");
    const switched = createModeSwitchedHandlers(async () => "frozen", {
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
  });

  it("keeps mode-independent operations working on github even when frozen", async () => {
    const readMode = vi.fn(async (): Promise<StoreMode> => "frozen");
    const github = stubHandlers("github");
    const d1 = stubHandlers("d1");
    const switched = createModeSwitchedHandlers(readMode, {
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
      const switched = createModeSwitchedHandlers(() => readStoreMode(db), {
        github: github.handlers,
        d1: d1.handlers,
      });

      const error = await rejectionOf(switched.getArticle(web, { id: "blog/a.md", ref: "draft" }));
      expect(error.status).toBe(503);
      expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
      expect(github.calls).toEqual([]);
      expect(d1.calls).toEqual([]);
    }
  });

  it("stops retrying updateRefs on GitHub when mode turns frozen between retries", async () => {
    const id = "blog/hello.md";
    const file = "---\ntitle: Hello\nslug: hello\nisPublish: true\n---\nHello.\n";
    const github = new FakeGitHub({ [id]: file });
    github.faults.push("refuse");

    let mode: StoreMode = "github";
    let updateRefsCalls = 0;
    const originalUpdateRefs = github.updateRefs.bind(github);
    github.updateRefs = async (updates) => {
      updateRefsCalls += 1;
      await originalUpdateRefs(updates);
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
    expect(updateRefsCalls).toBe(1);
  });
});
