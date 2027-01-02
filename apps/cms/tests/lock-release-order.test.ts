// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { tryArticleLock } from "@/lib/article-lock";
import type { UnsyncedChange } from "@/lib/unsynced-changes";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const storage = vi.hoisted(() => ({
  gateNextSet: false,
  setStarted: false,
  setResolvers: [] as Array<() => void>,
  records: new Map<string, UnsyncedChange>(),
}));

vi.mock("idb-keyval", () => ({
  createStore: () => ({}),
  get: async (key: string) => storage.records.get(key),
  set: async (key: string, value: UnsyncedChange) => {
    if (storage.gateNextSet) {
      storage.gateNextSet = false;
      storage.setStarted = true;
      await new Promise<void>((resolve) => {
        storage.setResolvers.push(resolve);
      });
    }
    storage.records.set(key, value);
  },
  del: async (key: string) => {
    storage.records.delete(key);
  },
  keys: async () => [...storage.records.keys()],
}));

afterEach(() => {
  storage.gateNextSet = false;
  storage.setStarted = false;
  for (const resolve of storage.setResolvers.splice(0)) {
    resolve();
  }
  storage.records.clear();
});

describe("article lock release ordering on unmount", () => {
  it("holds the article lock until the post-response IndexedDB write finishes", async () => {
    const id = "blog/lock-wait-post-response-write.md";
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let resolvePatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 60_000, backoffMaxMs: 60_000 },
    });
    await typeAtEnd(editor.view, "残る文字");
    await waitFor(() => patchCalls.length === 1, "patch in flight");
    await waitFor(
      () => storage.records.get(id)?.sending !== undefined,
      "initial sending write settled",
    );

    // Gate the post-response rewrite (which clears `sending` on 503).
    storage.gateNextSet = true;
    await editor.close();

    // Lock must remain held while PATCH is in flight.
    expect(await tryArticleLock(id)).toBeNull();

    resolvePatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
    await waitFor(() => storage.setStarted, "post-response IndexedDB write started");

    // Lock must STILL remain held until the post-response write resolves.
    expect(await tryArticleLock(id)).toBeNull();
    await act(() => wait(20));
    expect(await tryArticleLock(id)).toBeNull();

    for (const resolve of storage.setResolvers.splice(0)) {
      resolve();
    }
    let acquired: (() => void) | null = null;
    await waitFor(() => acquired !== null, "lock released after post-response write", {
      tick: async () => {
        acquired = await tryArticleLock(id);
        await wait(10);
      },
    });
    (acquired as (() => void) | null)?.();
    expect(storage.records.get(id)?.sending).toBeUndefined();
    expect(storage.records.get(id)?.body).toBe("元\n残る文字");
  });
});
