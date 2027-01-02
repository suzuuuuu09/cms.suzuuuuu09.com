// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { createStore, del, get, set } from "idb-keyval";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  clearPendingConflict,
  loadPendingConflict,
  type PendingConflict,
} from "@/lib/article-merge";
import {
  clearUnsyncedChange,
  loadUnsyncedChange,
  type UnsyncedChange,
} from "@/lib/unsynced-changes";
import {
  alertText,
  createFakeClient,
  FAST_TIMINGS,
  holdArticleLock,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

const unsyncedStore = createStore("cms", "unsynced-changes");
const conflictStore = createStore("cms-conflicts", "pending-conflicts");

function conflictView(host: HTMLElement) {
  return host.querySelector<HTMLElement>('[aria-label="競合の解決"]');
}

function clickButton(root: HTMLElement, label: string) {
  const button = [...root.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!button) {
    throw new Error(`button not found: ${label}`);
  }
  return act(async () => {
    button.click();
    await wait(20);
  });
}

async function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(30);
  });
}

afterEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

describe("lost PATCH response recovery (sending snapshot)", () => {
  it("(a) staying open: no conflict when lost PATCH actually landed and typing continued on the same line", async () => {
    const id = "blog/lost-response-open.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "一行目", revision: "rev-1" });
    let patchCount = 0;

    const { client, patchCalls } = createFakeClient(
      (input) => {
        patchCount += 1;
        if (patchCount === 1) {
          serverDoc = makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-2",
          });
          throw new Error("response lost");
        }
        if (input.revision !== serverDoc.revision) {
          return jsonErr(409, "REVISION_CONFLICT", "Conflict");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(view, "AAA");
    await waitFor(() => patchCalls.length === 1, "first patch sent and lost");
    await typeAtEnd(view, "BBB");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(120);
    });

    await waitFor(() => serverDoc.body === "一行目AAABBB", "both edits saved cleanly");
    expect(conflictView(host)).toBeNull();
    let remaining: UnsyncedChange | null | undefined = null;
    await waitFor(() => remaining === undefined, "unsynced cleared", {
      tick: async () => {
        remaining = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
  });

  it("(b) close and reopen: no conflict when lost PATCH actually landed and typing continued on the same line", async () => {
    const id = "blog/lost-response-reopen.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "一行目", revision: "rev-1" });
    let patchCount = 0;

    const { client, patchCalls } = createFakeClient(
      (input) => {
        patchCount += 1;
        if (patchCount === 1) {
          serverDoc = makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-2",
          });
          throw new Error("response lost");
        }
        if (input.revision !== serverDoc.revision) {
          return jsonErr(409, "REVISION_CONFLICT", "Conflict");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const first = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(first.view, "AAA");
    await waitFor(() => patchCalls.length === 1, "first patch sent and lost");
    await typeAtEnd(first.view, "BBB");
    await first.close();

    const stored = await loadUnsyncedChange(id);
    expect(stored?.sending).toEqual({
      body: "一行目AAA",
      frontmatterRaw: serverDoc.frontmatterRaw,
      revision: "rev-1",
    });

    const second = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await waitFor(() => serverDoc.body === "一行目AAABBB", "reopened editor saves both edits");
    expect(conflictView(second.host)).toBeNull();
    let remaining: UnsyncedChange | null | undefined = null;
    await waitFor(() => remaining === undefined, "unsynced cleared", {
      tick: async () => {
        remaining = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
  });

  it("(c) keeps all text when the lost PATCH did NOT reach the server", async () => {
    const id = "blog/lost-response-dropped.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "一行目", revision: "rev-1" });
    let patchCount = 0;

    const { client, patchCalls } = createFakeClient(
      (input) => {
        patchCount += 1;
        if (patchCount === 1) {
          throw new Error("dropped before server");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: `rev-${patchCount}`,
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(view, "AAA");
    await waitFor(() => patchCalls.length === 1, "first patch dropped");
    await typeAtEnd(view, "BBB");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(160);
    });

    await waitFor(() => serverDoc.body === "一行目AAABBB", "both edits reach server");
    expect(conflictView(host)).toBeNull();
    let remaining: UnsyncedChange | null | undefined = null;
    await waitFor(() => remaining === undefined, "unsynced cleared", {
      tick: async () => {
        remaining = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
  });

  it("does not conflict when lost PATCH landed and frontmatter was edited into an invalid draft afterwards", async () => {
    const id = "blog/lost-response-invalid-fm.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "一行目", revision: "rev-1" });
    let patchCount = 0;

    const { client, patchCalls } = createFakeClient(
      (input) => {
        patchCount += 1;
        if (patchCount === 1) {
          serverDoc = makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-2",
          });
          throw new Error("response lost");
        }
        if (input.revision !== serverDoc.revision) {
          return jsonErr(409, "REVISION_CONFLICT", "Conflict");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(view, "AAA");
    await waitFor(() => patchCalls.length === 1, "first patch sent and lost");

    await clickButton(host, "YAML");
    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Frontmatter（YAML）"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "category: invalid-category\n",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(120);
    });

    expect(conflictView(host)).toBeNull();
    expect(textarea.value).toBe("category: invalid-category\n");
    expect(alertText(host)).toContain("自動保存を一時停止");
  });

  it("times out a hung PATCH, keeps sending snapshot, and succeeds on retry", async () => {
    const id = "blog/patch-timeout.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let attempt = 0;

    const { client, patchCalls } = createFakeClient(
      (input, init) => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        saveTimeoutMs: 50,
        backoffInitialMs: 60,
        backoffMaxMs: 60,
      },
    });

    await typeAtEnd(view, "タイムアウト後");
    await waitFor(() => patchCalls.length === 1, "first patch started");
    await waitFor(() => serverDoc.body === "元\nタイムアウト後", "retry succeeded after timeout");
    expect(patchCalls.length).toBeGreaterThanOrEqual(2);
    let remaining: UnsyncedChange | null | undefined = null;
    await waitFor(() => remaining === undefined, "unsynced cleared", {
      tick: async () => {
        remaining = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
  });
});

describe("legacy record compatibility and rollback safety", () => {
  it("resumes legacy unsynced, missing-base, missing-frontmatter, and manual-edit conflict records", async () => {
    const remoteBase = makeDoc({
      id: "blog/legacy-unsynced.md",
      body: "# 見出し\n\n本文\n",
      frontmatterRaw: "title: Legacy\nslug: legacy\n",
      revision: "rev-1",
    });

    // Legacy unsynced edit written directly to IndexedDB without recordEdit
    const unsyncedId = "blog/legacy-unsynced.md";
    await set(
      unsyncedId,
      {
        articleId: unsyncedId,
        body: "# 見出し\n\n古い版で書いた本文\n",
        frontmatterRaw: remoteBase.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: remoteBase.body,
        baseFrontmatterRaw: remoteBase.frontmatterRaw,
        updatedAt: "2026-12-01T00:00:00.000Z",
      } satisfies UnsyncedChange,
      unsyncedStore,
    );
    const unsyncedClient = createFakeClient((input) =>
      jsonOk(
        makeDoc({
          id: unsyncedId,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );
    const u = await mountEditor({
      articleId: unsyncedId,
      articleType: "blog",
      remote: remoteBase,
      client: unsyncedClient.client,
      syncTimings: FAST_TIMINGS,
    });
    expect(u.handle.getMarkdown()).toBe("# 見出し\n\n古い版で書いた本文\n");
    await waitFor(() => unsyncedClient.patchCalls.length === 1, "legacy unsynced saved");
    expect(unsyncedClient.patchCalls[0]?.body).toBe("# 見出し\n\n古い版で書いた本文\n");
    await u.close();

    // Record without baseBody / baseFrontmatterRaw
    const noBaseId = "blog/legacy-no-base.md";
    await set(
      noBaseId,
      {
        articleId: noBaseId,
        body: "基点なし本文\n",
        frontmatterRaw: remoteBase.frontmatterRaw,
        baseRevision: "rev-1",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      unsyncedStore,
    );
    const nb = await mountEditor({
      articleId: noBaseId,
      articleType: "blog",
      remote: makeDoc({ id: noBaseId, body: "新しい本文\n", revision: "rev-2" }),
    });
    await waitFor(() => conflictView(nb.host) !== null, "missing-base conflict shown");
    expect(conflictView(nb.host)?.textContent).toContain("基点なし本文");
    await nb.close();
    await clearUnsyncedChange(noBaseId);
    await clearPendingConflict(noBaseId);

    // Record without frontmatterRaw
    const noFmId = "blog/legacy-no-fm.md";
    await set(
      noFmId,
      {
        articleId: noFmId,
        body: "Frontmatterなし本文\n",
        baseRevision: "rev-1",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      unsyncedStore,
    );
    const noFmClient = createFakeClient((input) =>
      jsonOk(
        makeDoc({
          id: noFmId,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );
    const nf = await mountEditor({
      articleId: noFmId,
      articleType: "blog",
      remote: makeDoc({ id: noFmId, frontmatterRaw: remoteBase.frontmatterRaw, revision: "rev-1" }),
      client: noFmClient.client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => noFmClient.patchCalls.length === 1, "no-frontmatter record saved");
    expect(noFmClient.patchCalls[0]).toMatchObject({
      body: "Frontmatterなし本文\n",
      frontmatterRaw: remoteBase.frontmatterRaw,
    });
    await nf.close();

    // Conflict mid-selection including manual edit
    const conflictId = "blog/legacy-conflict-manual.md";
    const conflictRemote = makeDoc({
      id: conflictId,
      body: "リモート本文\n",
      frontmatterRaw: remoteBase.frontmatterRaw,
      revision: "rev-2",
    });
    await set(
      conflictId,
      {
        articleId: conflictId,
        body: "端末本文\n",
        frontmatterRaw: remoteBase.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: "元本文\n",
        baseFrontmatterRaw: remoteBase.frontmatterRaw,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      unsyncedStore,
    );
    const pending: PendingConflict = {
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", base: "元本文\n", local: "端末本文\n", remote: "リモート本文\n" }],
      frontmatter: [{ kind: "ok", text: remoteBase.frontmatterRaw }],
      local: { body: "端末本文\n", frontmatterRaw: remoteBase.frontmatterRaw },
      remote: {
        body: conflictRemote.body,
        frontmatterRaw: conflictRemote.frontmatterRaw,
        revision: "rev-2",
      },
      bodyChoices: [{ manual: "手で直した文字\n" }],
      frontmatterChoices: [],
    };
    await set(conflictId, pending, conflictStore);
    const cfClient = createFakeClient((input) =>
      jsonOk(
        makeDoc({
          id: conflictId,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        }),
      ),
    );
    const cf = await mountEditor({
      articleId: conflictId,
      articleType: "blog",
      remote: conflictRemote,
      client: cfClient.client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => conflictView(cf.host) !== null, "legacy conflict view shown");
    expect(conflictView(cf.host)?.querySelector("textarea")?.value).toBe("手で直した文字\n");
    await clickButton(conflictView(cf.host)!, "解決して保存");
    await waitFor(() => cfClient.patchCalls.length === 1, "resolved manual conflict saved");
    expect(cfClient.patchCalls[0]?.body).toBe("手で直した文字\n");
    await cf.close();
  });

  it("writes old-compatible record shape (with and without sending) and pending-conflicts shape", async () => {
    const id = "blog/rollback-compat.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let releasePatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          releasePatch = resolve;
        }),
    );

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 60_000, remoteSaveMaxWaitMs: 60_000 },
    });
    await typeAtEnd(editor.view, "追記");
    let written: Record<string, unknown> | undefined;
    await waitFor(() => written !== undefined, "record written", {
      tick: async () => {
        written = (await get(id, unsyncedStore)) as Record<string, unknown> | undefined;
        await act(() => wait(10));
      },
    });

    expect(written).toEqual({
      articleId: id,
      body: "元\n追記",
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: "元\n",
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });

    const saveButton = [...editor.host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("今すぐ保存"),
    );
    await act(async () => saveButton?.click());
    await waitFor(() => patchCalls.length === 1, "patch started");

    let withSending: Record<string, unknown> | undefined;
    await waitFor(() => withSending?.sending !== undefined, "sending record written", {
      tick: async () => {
        withSending = (await get(id, unsyncedStore)) as Record<string, unknown> | undefined;
        await act(() => wait(10));
      },
    });
    const { sending, ...restWithoutSending } = withSending!;
    expect(sending).toEqual({
      body: "元\n追記",
      frontmatterRaw: remote.frontmatterRaw,
      revision: "rev-1",
    });
    expect(restWithoutSending).toEqual({
      articleId: id,
      body: "元\n追記",
      frontmatterRaw: remote.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: "元\n",
      baseFrontmatterRaw: remote.frontmatterRaw,
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });

    releasePatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
    await editor.close();

    // Simulate old version rewriting record without `sending`.
    await set(id, restWithoutSending, unsyncedStore);

    const reopened = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
    });
    expect(reopened.handle.getMarkdown()).toBe("元\n追記");
    await reopened.close();

    // Verify new version writes pending-conflicts with the exact old shape.
    const conflictId = "blog/rollback-compat-conflict.md";
    await clearUnsyncedChange(conflictId);
    await clearPendingConflict(conflictId);
    const conflictBase = makeDoc({ id: conflictId, body: "元\n", revision: "rev-1" });
    const conflictRemote = makeDoc({ id: conflictId, body: "リモート\n", revision: "rev-2" });
    await set(
      conflictId,
      {
        articleId: conflictId,
        body: "端末\n",
        frontmatterRaw: conflictBase.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: "元\n",
        baseFrontmatterRaw: conflictBase.frontmatterRaw,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      unsyncedStore,
    );
    const cf = await mountEditor({
      articleId: conflictId,
      articleType: "blog",
      remote: conflictRemote,
    });
    await waitFor(() => conflictView(cf.host) !== null, "conflict written");
    let storedConflict: Record<string, unknown> | undefined;
    await waitFor(() => storedConflict !== undefined, "pending conflict persisted", {
      tick: async () => {
        storedConflict = (await get(conflictId, conflictStore)) as
          | Record<string, unknown>
          | undefined;
        await act(() => wait(10));
      },
    });
    expect(storedConflict).toEqual({
      kind: "conflict",
      reason: "hunks",
      body: [{ kind: "conflict", local: "端末\n", base: "元\n", remote: "リモート\n" }],
      frontmatter: [{ kind: "ok", text: conflictBase.frontmatterRaw }],
      local: { body: "端末\n", frontmatterRaw: conflictBase.frontmatterRaw },
      remote: conflictRemote,
      bodyChoices: [],
      frontmatterChoices: [],
    });
    await cf.close();
    await clearUnsyncedChange(conflictId);
    await clearPendingConflict(conflictId);
  });

  it("keeps the pending conflict (with choices and manual text) if writing the resolved body fails", async () => {
    const id = "blog/conflict-write-fail.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "リモート\n", revision: "rev-2" });
    await set(
      id,
      {
        articleId: id,
        body: "端末\n",
        frontmatterRaw: remote.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: "元\n",
        baseFrontmatterRaw: remote.frontmatterRaw,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      unsyncedStore,
    );
    await set(
      id,
      {
        kind: "conflict",
        reason: "hunks",
        body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
        frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
        local: { body: "端末\n", frontmatterRaw: remote.frontmatterRaw },
        remote: { body: remote.body, frontmatterRaw: remote.frontmatterRaw, revision: "rev-2" },
        bodyChoices: [{ manual: "大事な手入力\n" }],
        frontmatterChoices: [],
      } satisfies PendingConflict,
      conflictStore,
    );

    const { client, patchCalls } = createFakeClient(() => new Promise<Response>(() => {}));
    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 60_000, remoteSaveMaxWaitMs: 60_000 },
    });
    await waitFor(() => conflictView(editor.host) !== null, "conflict view open");

    const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      await clickButton(conflictView(editor.host)!, "解決して保存");
      await act(() => wait(30));
    } finally {
      putSpy.mockRestore();
    }

    const stillStored = await loadPendingConflict(id);
    expect(stillStored?.bodyChoices).toEqual([{ manual: "大事な手入力\n" }]);
    expect(patchCalls.length).toBeLessThanOrEqual(1);
    await clearPendingConflict(id);
  });

  it.each([
    { kind: "unsynced" as const, markers: ["未同期の文字"] },
    { kind: "unsynced-with-typing" as const, markers: ["未同期の文字", "続きの入力"] },
    { kind: "conflict" as const, markers: ["手入力の文字"] },
  ])(
    "never loses characters for $kind across single failure, crash-after-idb, patch-before-send, and patch-after-land",
    { timeout: 30_000 },
    async (scenario) => {
      type Scenario = typeof scenario;
      const MAX_STEPS = 50;

      const seedScenario = async (id: string, target: Scenario) => {
        await clearUnsyncedChange(id);
        await clearPendingConflict(id);
        const base = makeDoc({ id, body: "元\n", revision: "rev-1" });
        const newer = makeDoc({ id, body: "リモート\n", revision: "rev-2" });
        await set(
          id,
          {
            articleId: id,
            body: target.kind === "conflict" ? "端末\n" : "元\n未同期の文字",
            frontmatterRaw: base.frontmatterRaw,
            baseRevision: "rev-1",
            baseBody: "元\n",
            baseFrontmatterRaw: base.frontmatterRaw,
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          unsyncedStore,
        );
        if (target.kind === "conflict") {
          await set(
            id,
            {
              kind: "conflict",
              reason: "hunks",
              body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
              frontmatter: [{ kind: "ok", text: base.frontmatterRaw }],
              local: { body: "端末\n", frontmatterRaw: base.frontmatterRaw },
              remote: {
                body: newer.body,
                frontmatterRaw: newer.frontmatterRaw,
                revision: "rev-2",
              },
              bodyChoices: [{ manual: "手入力の文字" }],
              frontmatterChoices: [],
            } satisfies PendingConflict,
            conflictStore,
          );
        }
        return target.kind === "conflict" ? newer : base;
      };

      const makeServer = (id: string, initial: ReturnType<typeof makeDoc>) => {
        let doc = initial;
        let revNum = Number(initial.revision.replace("rev-", ""));
        return {
          get doc() {
            return doc;
          },
          createClient(
            onPatch?: (input: Record<string, unknown>, commit: () => Response) => Response,
          ) {
            return createFakeClient(
              (input) => {
                const commit = () => {
                  if (input.revision !== doc.revision) {
                    return jsonErr(409, "REVISION_CONFLICT", "Conflict");
                  }
                  revNum += 1;
                  doc = makeDoc({
                    id,
                    body: String(input.body),
                    frontmatterRaw: String(input.frontmatterRaw),
                    revision: `rev-${revNum}`,
                  });
                  return jsonOk(doc);
                };
                return onPatch ? onPatch(input, commit) : commit();
              },
              undefined,
              () => jsonOk(doc),
            ).client;
          },
        };
      };

      const assertPreservedAndRecoverable = async (
        id: string,
        expectedMarkers: string[],
        server: ReturnType<typeof makeServer>,
        label: string,
      ) => {
        const storedUnsynced = await loadUnsyncedChange(id);
        const storedConflict = await loadPendingConflict(id);
        for (const marker of expectedMarkers) {
          const preserved =
            server.doc.body.includes(marker) ||
            (storedUnsynced?.body ?? "").includes(marker) ||
            (storedConflict?.bodyChoices ?? []).some(
              (choice) => typeof choice === "object" && choice?.manual.includes(marker),
            );
          expect(preserved, `${label} immediately missing ${marker}`).toBe(true);
        }

        const reopened = await mountEditor({
          articleId: id,
          articleType: "blog",
          remote: server.doc,
          client: server.createClient(),
          syncTimings: FAST_TIMINGS,
        });
        if (conflictView(reopened.host)) {
          await clickButton(conflictView(reopened.host)!, "解決して保存");
        }
        await waitFor(
          () => expectedMarkers.every((m) => server.doc.body.includes(m)),
          `${label} recovered to server`,
        );
        await reopened.close();
        await del(id, unsyncedStore);
        await del(id, conflictStore);
      };

      for (const mode of ["single-fail", "crash-after-idb"] as const) {
        let interruptedCount = 0;
        let hitEnd = false;
        for (let failAt = 1; failAt <= MAX_STEPS; failAt += 1) {
          const id = `blog/interrupt-${scenario.kind}-${mode}-${failAt}.md`;
          const initial = await seedScenario(id, scenario);
          const server = makeServer(id, initial);

          let opIndex = 0;
          let crashed = false;
          let typedMarkerPersisted = false;
          const origPut = IDBObjectStore.prototype.put;
          const origDel = IDBObjectStore.prototype.delete;
          const shouldFail = () => {
            opIndex += 1;
            if (opIndex === failAt) {
              crashed = true;
              return true;
            }
            return mode === "crash-after-idb" && crashed;
          };
          const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
          ) {
            if (shouldFail()) {
              throw new DOMException("interrupted", "AbortError");
            }
            if (
              typeof value === "object" &&
              value !== null &&
              String((value as { body?: unknown }).body ?? "").includes("続きの入力")
            ) {
              typedMarkerPersisted = true;
            }
            return origPut.call(this, value, key);
          });
          const delSpy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            key: IDBValidKey | IDBKeyRange,
          ) {
            if (shouldFail()) {
              throw new DOMException("interrupted", "AbortError");
            }
            return origDel.call(this, key);
          });

          try {
            const client = server.createClient((_input, commit) => {
              if (mode === "crash-after-idb" && crashed) {
                throw new Error("device crashed");
              }
              return commit();
            });
            const editor = await mountEditor({
              articleId: id,
              articleType: "blog",
              remote: initial,
              client,
              syncTimings: FAST_TIMINGS,
            });
            if (scenario.kind === "unsynced-with-typing") {
              await typeAtEnd(editor.view, "続きの入力");
            }
            if (scenario.kind === "conflict" && conflictView(editor.host)) {
              await clickButton(conflictView(editor.host)!, "解決して保存");
            }
            await act(() => wait(160));
            await editor.close();
          } finally {
            putSpy.mockRestore();
            delSpy.mockRestore();
          }

          if (!crashed) {
            hitEnd = true;
            await del(id, unsyncedStore);
            await del(id, conflictStore);
            break;
          }
          interruptedCount += 1;
          const expectedMarkers =
            scenario.kind === "unsynced-with-typing" &&
            mode === "crash-after-idb" &&
            !typedMarkerPersisted &&
            !server.doc.body.includes("続きの入力")
              ? ["未同期の文字"]
              : scenario.markers;
          await assertPreservedAndRecoverable(
            id,
            expectedMarkers,
            server,
            `${scenario.kind} ${mode} failAt=${failAt}`,
          );
        }
        expect(hitEnd, `${scenario.kind} ${mode} exceeded ${MAX_STEPS}`).toBe(true);
        expect(interruptedCount, `${scenario.kind} ${mode} never triggered`).toBeGreaterThan(0);
      }

      for (const mode of ["patch-before-send", "patch-after-land"] as const) {
        let interruptedCount = 0;
        let hitEnd = false;
        for (let failAt = 1; failAt <= MAX_STEPS; failAt += 1) {
          const id = `blog/interrupt-${scenario.kind}-${mode}-${failAt}.md`;
          const initial = await seedScenario(id, scenario);
          const server = makeServer(id, initial);

          let patchIndex = 0;
          let crashed = false;
          let typedMarkerPersisted = false;
          const origPut = IDBObjectStore.prototype.put;
          const origDel = IDBObjectStore.prototype.delete;
          const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value: unknown,
            key?: IDBValidKey,
          ) {
            if (crashed) {
              throw new DOMException("crashed", "AbortError");
            }
            if (
              typeof value === "object" &&
              value !== null &&
              String((value as { body?: unknown }).body ?? "").includes("続きの入力")
            ) {
              typedMarkerPersisted = true;
            }
            return origPut.call(this, value, key);
          });
          const delSpy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
            this: IDBObjectStore,
            key: IDBValidKey | IDBKeyRange,
          ) {
            if (crashed) {
              throw new DOMException("crashed", "AbortError");
            }
            return origDel.call(this, key);
          });

          try {
            const client = server.createClient((_input, commit) => {
              patchIndex += 1;
              if (patchIndex === failAt) {
                crashed = true;
                if (mode === "patch-after-land") {
                  commit();
                }
                throw new Error("response lost / crashed");
              }
              if (crashed) {
                throw new Error("device crashed");
              }
              return commit();
            });
            const editor = await mountEditor({
              articleId: id,
              articleType: "blog",
              remote: initial,
              client,
              syncTimings: FAST_TIMINGS,
            });
            if (scenario.kind === "unsynced-with-typing") {
              await typeAtEnd(editor.view, "続きの入力");
            }
            if (scenario.kind === "conflict" && conflictView(editor.host)) {
              await clickButton(conflictView(editor.host)!, "解決して保存");
            }
            await act(() => wait(160));
            await editor.close();
          } finally {
            putSpy.mockRestore();
            delSpy.mockRestore();
          }

          if (!crashed) {
            hitEnd = true;
            await del(id, unsyncedStore);
            await del(id, conflictStore);
            break;
          }
          interruptedCount += 1;
          // Same physical guarantee: typing after resume can only be expected once a write or landed PATCH carried it.
          const expectedMarkers =
            scenario.kind === "unsynced-with-typing" &&
            !typedMarkerPersisted &&
            !server.doc.body.includes("続きの入力")
              ? ["未同期の文字"]
              : scenario.markers;
          await assertPreservedAndRecoverable(
            id,
            expectedMarkers,
            server,
            `${scenario.kind} ${mode} failAt=${failAt}`,
          );
        }
        expect(hitEnd, `${scenario.kind} ${mode} exceeded ${MAX_STEPS}`).toBe(true);
        expect(interruptedCount, `${scenario.kind} ${mode} never triggered`).toBeGreaterThan(0);
      }
    },
  );
});

describe("hidden tab lock release and re-acquisition", () => {
  it("releases lock when hidden and clean, keeps lock when unsent, and picks up other tab changes on return", async () => {
    const id = "blog/hidden-lock-release.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    let serverDoc = makeDoc({ id, body: "最初\n", revision: "rev-1" });
    let failSave = false;
    let getItemCalls = 0;
    const { client } = createFakeClient(
      (input) => {
        if (failSave) {
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "offline");
        }
        serverDoc = makeDoc({ id, body: String(input.body), revision: "rev-2" });
        return jsonOk(serverDoc);
      },
      undefined,
      () => {
        getItemCalls += 1;
        return jsonOk(serverDoc);
      },
    );

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 60_000, backoffMaxMs: 60_000 },
    });

    // Clean & hidden -> lock is released so another tab can acquire it.
    await setVisibility("hidden");
    const otherRelease = await holdArticleLock(id);
    // Other tab saves rev-2 AND leaves an unsent edit with baseRevision rev-2,
    // then another device saves rev-3 so re-acquiring must fetch rev-3 from the server.
    const rev2Doc = makeDoc({ id, body: "別タブ保存\n", revision: "rev-2" });
    serverDoc = makeDoc({ id, body: "別端末更新\n別タブ保存\n", revision: "rev-3" });
    await set(
      id,
      {
        articleId: id,
        body: "別タブ保存\n別タブ未送信",
        frontmatterRaw: rev2Doc.frontmatterRaw,
        baseRevision: "rev-2",
        baseBody: "別タブ保存\n",
        baseFrontmatterRaw: rev2Doc.frontmatterRaw,
        updatedAt: new Date().toISOString(),
      } satisfies UnsyncedChange,
      unsyncedStore,
    );
    otherRelease();

    // Return visible -> re-acquires lock, fetches rev-3, merges unsent edit onto rev-3.
    await setVisibility("visible");
    await waitFor(
      () => editor.handle.getMarkdown() === "別端末更新\n別タブ保存\n別タブ未送信",
      "fetched rev-3 and merged other tab unsent content",
    );
    expect(getItemCalls).toBe(1);

    // Unsent (503) & hidden -> lock is kept.
    failSave = true;
    await typeAtEnd(editor.view, "残る");
    await setVisibility("hidden");
    await expect(holdArticleLock(id)).rejects.toThrow("article lock already held");
    await setVisibility("visible");
  });
});

describe("pending conflict recovery when unsynced-changes write failed", () => {
  it.each([
    { label: "no unsynced record at all", seedStaleLocal: false },
    { label: "stale unsynced record with older body", seedStaleLocal: true },
  ])("resumes pending conflict and saves manual text when $label", async ({ seedStaleLocal }) => {
    const id = `blog/conflict-only-${seedStaleLocal ? "stale" : "none"}.md`;
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const initialRemote = makeDoc({ id, body: "リモート\n", revision: "rev-2" });
    if (seedStaleLocal) {
      await set(
        id,
        {
          articleId: id,
          body: "古い端末\n",
          frontmatterRaw: initialRemote.frontmatterRaw,
          baseRevision: "rev-1",
          baseBody: "元\n",
          baseFrontmatterRaw: initialRemote.frontmatterRaw,
          updatedAt: "2026-12-01T00:00:00.000Z",
        } satisfies UnsyncedChange,
        unsyncedStore,
      );
    }
    await set(
      id,
      {
        kind: "conflict",
        reason: "hunks",
        body: [{ kind: "conflict", base: "元\n", local: "最新の端末\n", remote: "リモート\n" }],
        frontmatter: [{ kind: "ok", text: initialRemote.frontmatterRaw }],
        local: { body: "最新の端末\n", frontmatterRaw: initialRemote.frontmatterRaw },
        remote: {
          body: initialRemote.body,
          frontmatterRaw: initialRemote.frontmatterRaw,
          revision: "rev-2",
        },
        bodyChoices: [{ manual: "大事な手入力\n" }],
        frontmatterChoices: [],
      } satisfies PendingConflict,
      conflictStore,
    );

    let serverDoc = initialRemote;
    const { client, patchCalls } = createFakeClient(async (input) => {
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: "rev-3",
      });
      return jsonOk(serverDoc);
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => conflictView(editor.host) !== null, "conflict view resumed");
    const viewEl = conflictView(editor.host)!;
    expect(viewEl.textContent).toContain("最新の端末");
    const manualTextarea = viewEl.querySelector<HTMLTextAreaElement>("textarea");
    expect(manualTextarea?.value).toBe("大事な手入力\n");

    // Rewritten unsynced record must carry storedConflict.local and baseRevision !== remote.revision.
    let rewritten: UnsyncedChange | undefined;
    await waitFor(() => rewritten?.body === "最新の端末\n", "unsynced record rewritten", {
      tick: async () => {
        rewritten = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
    expect(rewritten?.baseRevision).not.toBe("rev-2");
    if (!seedStaleLocal) {
      expect(rewritten?.baseBody).toBeUndefined();
    } else {
      expect(rewritten?.baseRevision).toBe("rev-1");
      expect(rewritten?.baseBody).toBe("元\n");
    }

    await clickButton(viewEl, "解決して保存");
    await waitFor(() => patchCalls.length === 1, "resolved manual text saved");
    expect(serverDoc.body).toBe("大事な手入力\n");
    await editor.close();
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
  });

  it("clears a stale pending conflict when server moved forward or resolved body is unsent", async () => {
    const movedId = "blog/conflict-stale-server-moved.md";
    await clearUnsyncedChange(movedId);
    await clearPendingConflict(movedId);
    const rev3 = makeDoc({ id: movedId, body: "解決済み反映後\n", revision: "rev-3" });
    await set(
      movedId,
      {
        kind: "conflict",
        reason: "hunks",
        body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
        frontmatter: [{ kind: "ok", text: rev3.frontmatterRaw }],
        local: { body: "端末\n", frontmatterRaw: rev3.frontmatterRaw },
        remote: { body: "リモート\n", frontmatterRaw: rev3.frontmatterRaw, revision: "rev-2" },
        bodyChoices: [{ manual: "古い手入力\n" }],
        frontmatterChoices: [],
      } satisfies PendingConflict,
      conflictStore,
    );
    const e1 = await mountEditor({ articleId: movedId, articleType: "blog", remote: rev3 });
    await waitFor(() => conflictView(e1.host) === null, "stale conflict not shown");
    let cleared1 = false;
    await waitFor(() => cleared1, "stale pending conflict cleared (server moved)", {
      tick: async () => {
        cleared1 = (await loadPendingConflict(movedId)) === undefined;
        await act(() => wait(10));
      },
    });
    expect(e1.handle.getMarkdown()).toBe("解決済み反映後\n");
    await e1.close();

    const unsentResolvedId = "blog/conflict-stale-resolved-unsent.md";
    await clearUnsyncedChange(unsentResolvedId);
    await clearPendingConflict(unsentResolvedId);
    const rev2 = makeDoc({ id: unsentResolvedId, body: "リモート\n", revision: "rev-2" });
    await set(
      unsentResolvedId,
      {
        articleId: unsentResolvedId,
        body: "解決済み未送信\n",
        frontmatterRaw: rev2.frontmatterRaw,
        baseRevision: "rev-2",
        baseBody: "リモート\n",
        baseFrontmatterRaw: rev2.frontmatterRaw,
        updatedAt: "2026-12-01T00:00:00.000Z",
      } satisfies UnsyncedChange,
      unsyncedStore,
    );
    await set(
      unsentResolvedId,
      {
        kind: "conflict",
        reason: "hunks",
        body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
        frontmatter: [{ kind: "ok", text: rev2.frontmatterRaw }],
        local: { body: "端末\n", frontmatterRaw: rev2.frontmatterRaw },
        remote: { body: "リモート\n", frontmatterRaw: rev2.frontmatterRaw, revision: "rev-2" },
        bodyChoices: [{ manual: "古い手入力\n" }],
        frontmatterChoices: [],
      } satisfies PendingConflict,
      conflictStore,
    );
    const e2 = await mountEditor({
      articleId: unsentResolvedId,
      articleType: "blog",
      remote: rev2,
    });
    await waitFor(() => e2.handle.getMarkdown() === "解決済み未送信\n", "resolved body shown");
    expect(conflictView(e2.host)).toBeNull();
    let cleared2 = false;
    await waitFor(() => cleared2, "stale pending conflict cleared (resolved unsent)", {
      tick: async () => {
        cleared2 = (await loadPendingConflict(unsentResolvedId)) === undefined;
        await act(() => wait(10));
      },
    });
    await e2.close();
    await clearUnsyncedChange(unsentResolvedId);
  });
});
