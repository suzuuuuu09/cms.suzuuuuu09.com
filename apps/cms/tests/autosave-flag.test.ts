// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it } from "vite-plus/test";
import {
  clearPendingConflict,
  loadPendingConflict,
  mergeOnResume,
  type PendingConflict,
} from "@/lib/article-merge";
import { sendUnsentArticle } from "@/lib/send-unsent";
import {
  clearUnsyncedChange,
  loadUnsyncedChange,
  recordEdit,
  resumeArticle,
  type UnsyncedChange,
} from "@/lib/unsynced-changes";
import {
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  statusSaveButton,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";

async function resetArticle(id: string) {
  await clearUnsyncedChange(id);
  await clearPendingConflict(id);
}

function clickButton(host: HTMLElement, text: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === text,
  );
  if (!button) {
    throw new Error(`button not found: ${text}`);
  }
  return button;
}

describe("autosave flag on resume and merge", () => {
  const baseDoc = makeDoc({ id: "blog/flag-resume.md", body: "元\n", revision: "rev-1" });

  it("checks only the record flag when sending already landed", () => {
    const landedRemote = { ...baseDoc, body: "元\nA", revision: "rev-2" };

    const fromAutosave = resumeArticle(landedRemote, {
      articleId: baseDoc.id,
      body: "元\nAB",
      frontmatterRaw: baseDoc.frontmatterRaw,
      baseRevision: "rev-1",
      updatedAt: "",
      autosave: true,
      sending: { body: "元\nA", frontmatterRaw: baseDoc.frontmatterRaw, revision: "rev-1" },
    });
    expect(fromAutosave.autosave).toBe(true);

    const fromManual = resumeArticle(landedRemote, {
      articleId: baseDoc.id,
      body: "元\nAB",
      frontmatterRaw: baseDoc.frontmatterRaw,
      baseRevision: "rev-1",
      updatedAt: "",
      sending: {
        body: "元\nA",
        frontmatterRaw: baseDoc.frontmatterRaw,
        revision: "rev-1",
        autosave: true,
      },
    });
    expect("autosave" in fromManual).toBe(false);
  });

  it("requires both record and sending flags when sending outcome is unknown", () => {
    const movedRemote = { ...baseDoc, body: "別端末\n", revision: "rev-2" };
    const mk = (recordAutosave?: true, sendingAutosave?: true): UnsyncedChange => ({
      articleId: baseDoc.id,
      body: "元\nAB",
      frontmatterRaw: baseDoc.frontmatterRaw,
      baseRevision: "rev-1",
      baseBody: "元\n",
      baseFrontmatterRaw: baseDoc.frontmatterRaw,
      updatedAt: "",
      ...(recordAutosave ? { autosave: true } : {}),
      sending: {
        body: "元\nA",
        frontmatterRaw: baseDoc.frontmatterRaw,
        revision: "rev-1",
        ...(sendingAutosave ? { autosave: true } : {}),
      },
    });

    expect(resumeArticle(movedRemote, mk(true, true)).autosave).toBe(true);
    expect("autosave" in resumeArticle(movedRemote, mk(true, undefined))).toBe(false);
    expect("autosave" in resumeArticle(movedRemote, mk(undefined, true))).toBe(false);
    expect("autosave" in resumeArticle(movedRemote, mk(undefined, undefined))).toBe(false);
  });

  it("preserves autosave through mergeOnResume", () => {
    const remote = { ...baseDoc, body: "元\n\n別行\n", revision: "rev-2" };
    const base = { body: "元\n\n元の別行\n", frontmatterRaw: baseDoc.frontmatterRaw };

    const kept = mergeOnResume(
      "blog",
      remote,
      {
        body: "端末\n\n元の別行\n",
        frontmatterRaw: baseDoc.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: base.body,
        baseFrontmatterRaw: base.frontmatterRaw,
        hasUnsyncedChange: true,
        remoteChangedSinceEdit: true,
        autosave: true,
      },
      false,
    );
    expect(kept.merged).toBe(true);
    expect(kept.resumed.autosave).toBe(true);

    const omitted = mergeOnResume(
      "blog",
      remote,
      {
        body: "端末\n\n元の別行\n",
        frontmatterRaw: baseDoc.frontmatterRaw,
        baseRevision: "rev-1",
        baseBody: base.body,
        baseFrontmatterRaw: base.frontmatterRaw,
        hasUnsyncedChange: true,
        remoteChangedSinceEdit: true,
      },
      false,
    );
    expect(omitted.merged).toBe(true);
    expect("autosave" in omitted.resumed).toBe(false);
  });
});

describe("autosave flag in editor and sendUnsentArticle", () => {
  it("marks plain autosave with autosave: true on PATCH and device record", async () => {
    const id = "blog/flag-plain-autosave.md";
    await resetArticle(id);
    const serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    const { client, patchCalls } = createFakeClient(async (input) => {
      await patchGate;
      return jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      );
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(editor.view, "自動");
    await waitFor(() => patchCalls.length === 1, "autosave patch sent");
    let seenRecord: UnsyncedChange | undefined;
    await waitFor(() => seenRecord?.sending !== undefined, "sending record written", {
      tick: async () => {
        seenRecord = await loadUnsyncedChange(id);
        await act(() => wait(10));
      },
    });
    releasePatch();

    expect(patchCalls[0]?.autosave).toBe(true);
    expect(seenRecord?.autosave).toBe(true);
    expect(seenRecord?.sending?.autosave).toBe(true);
  });

  it("omits autosave on save button and restores it on the next autosave after landing", async () => {
    const id = "blog/flag-manual-then-auto.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let rev = 1;
    const { client, patchCalls } = createFakeClient((input) => {
      rev += 1;
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: `rev-${rev}`,
      });
      return jsonOk(serverDoc);
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });

    await typeAtEnd(editor.view, "手動");
    await act(async () => statusSaveButton(editor.host)?.click());
    await waitFor(() => patchCalls.length === 1, "manual save sent");
    expect("autosave" in patchCalls[0]!).toBe(false);

    await editor.rerender({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(editor.view, "次の自動");
    await waitFor(() => patchCalls.length === 2, "next autosave sent");
    expect(patchCalls[1]?.autosave).toBe(true);
  });

  it("omits autosave on automatic retries after 503 failure including follow-up edits", async () => {
    const id = "blog/flag-manual-503-retry.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let attempt = 0;
    const { client, patchCalls } = createFakeClient((input) => {
      attempt += 1;
      if (attempt === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "down");
      }
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: "rev-2",
      });
      return jsonOk(serverDoc);
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 5_000,
        remoteSaveMaxWaitMs: 5_000,
        backoffInitialMs: 80,
        backoffMaxMs: 80,
      },
    });

    await typeAtEnd(editor.view, "手動");
    await act(async () => statusSaveButton(editor.host)?.click());
    await waitFor(() => patchCalls.length === 1, "first manual patch failed");
    await typeAtEnd(editor.view, "続き");
    await waitFor(() => patchCalls.length === 2, "retry patch sent");

    expect("autosave" in patchCalls[0]!).toBe(false);
    expect("autosave" in patchCalls[1]!).toBe(false);
    expect(patchCalls[1]?.body).toBe("元\n手動続き");
  });

  it("omits autosave on automatic retry after lost response even with follow-up typing", async () => {
    const id = "blog/flag-manual-network-retry.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let attempt = 0;
    const { client, patchCalls } = createFakeClient((input) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("network down");
      }
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: `rev-${attempt}`,
      });
      return jsonOk(serverDoc);
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 5_000,
        remoteSaveMaxWaitMs: 5_000,
        backoffInitialMs: 120,
        backoffMaxMs: 120,
      },
    });

    await typeAtEnd(editor.view, "手動");
    await act(async () => statusSaveButton(editor.host)?.click());
    await waitFor(() => patchCalls.length === 1, "manual patch thrown");
    await typeAtEnd(editor.view, "続き");
    await waitFor(() => patchCalls.length === 2, "retry patch sent");

    expect("autosave" in patchCalls[0]!).toBe(false);
    expect("autosave" in patchCalls[1]!).toBe(false);
    expect(patchCalls[1]?.body).toBe("元\n手動");
  });

  it("omits autosave when reopened or flushed by sendUnsentArticle after offline manual save", async () => {
    const id = "blog/flag-offline-manual-reopen.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let fail = true;
    const { client, patchCalls } = createFakeClient(
      (input) => {
        if (fail) {
          throw new Error("offline");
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

    const first = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(first.view, "オフライン手動");
    await act(async () => statusSaveButton(first.host)?.click());
    await waitFor(() => patchCalls.length === 1, "offline manual attempt");
    await first.close();

    const stored = await loadUnsyncedChange(id);
    expect("autosave" in stored!).toBe(false);
    expect("autosave" in stored!.sending!).toBe(false);

    fail = false;
    patchCalls.length = 0;
    const reopened = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => patchCalls.length === 1, "reopened editor sent");
    expect("autosave" in patchCalls[0]!).toBe(false);
    await reopened.close();

    await resetArticle(id);
    serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    fail = true;
    patchCalls.length = 0;
    const second = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });
    await typeAtEnd(second.view, "オフライン手動二");
    await act(async () => statusSaveButton(second.host)?.click());
    await waitFor(() => patchCalls.length === 1, "offline manual attempt 2");
    await second.close();

    fail = false;
    patchCalls.length = 0;
    const flushed = await sendUnsentArticle(client, id);
    expect(flushed?.body).toBe("元\nオフライン手動二");
    expect(patchCalls).toHaveLength(1);
    expect("autosave" in patchCalls[0]!).toBe(false);
  });

  it("omits autosave for follow-up text when save button is pressed during an autosave", async () => {
    const id = "blog/flag-manual-during-autosave.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { client, patchCalls } = createFakeClient(async (input) => {
      if (patchCalls.length === 1) {
        await firstGate;
      }
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: `rev-${patchCalls.length + 1}`,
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

    await typeAtEnd(editor.view, "AAA");
    await waitFor(() => patchCalls.length === 1, "autosave started");
    expect(patchCalls[0]?.autosave).toBe(true);

    await typeAtEnd(editor.view, "BBB");
    let savePromise!: Promise<void>;
    await act(async () => {
      savePromise = Promise.resolve(statusSaveButton(editor.host)?.click());
    });
    await act(() => wait(30));
    const storedDuring = await loadUnsyncedChange(id);
    expect("autosave" in storedDuring!).toBe(false);

    releaseFirst();
    await act(() => savePromise);
    await waitFor(() => patchCalls.length === 2, "follow-up sent");
    expect(patchCalls[1]?.body).toBe("元\nAAABBB");
    expect("autosave" in patchCalls[1]!).toBe(false);
  });

  it("strips autosave when save button is pressed without editing after autosave failure", async () => {
    const id = "blog/flag-manual-same-body-after-fail.md";
    await resetArticle(id);
    let serverDoc = makeDoc({ id, body: "元\n", revision: "rev-1" });
    let attempt = 0;
    let fail = true;
    const { client, patchCalls } = createFakeClient((input) => {
      attempt += 1;
      if (fail) {
        throw new Error("offline");
      }
      serverDoc = makeDoc({
        id,
        body: String(input.body),
        frontmatterRaw: String(input.frontmatterRaw),
        revision: `rev-${attempt}`,
      });
      return jsonOk(serverDoc);
    });

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
    });

    await typeAtEnd(editor.view, "失敗本文");
    await waitFor(() => patchCalls.length === 1, "autosave failed");
    expect(patchCalls[0]?.autosave).toBe(true);

    await act(async () => statusSaveButton(editor.host)?.click());
    await waitFor(() => patchCalls.length === 2, "manual resend without body change");
    expect("autosave" in patchCalls[1]!).toBe(false);
    await editor.close();

    const stored = await loadUnsyncedChange(id);
    expect("autosave" in stored!).toBe(false);
    expect("autosave" in stored!.sending!).toBe(false);

    fail = false;
    patchCalls.length = 0;
    await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => patchCalls.length === 1, "reopened resend sent");
    expect("autosave" in patchCalls[0]!).toBe(false);
  });

  it("omits autosave on conflict resolution, re-merge, retry, and reopen", async () => {
    const id = "blog/flag-conflict.md";
    await resetArticle(id);
    const rev1 = makeDoc({ id, body: "一行目\n\n\n二行目\n", revision: "rev-1" });
    const rev2 = makeDoc({ id, body: "一行目\n\n\nリモート\n", revision: "rev-2" });
    const rev3 = makeDoc({ id, body: "一行目更新\n\n\nリモート\n", revision: "rev-3" });
    let serverDoc = rev2;
    let failCount = 1;
    let firstPatch = true;
    const { client, patchCalls } = createFakeClient(
      (input) => {
        if (firstPatch) {
          firstPatch = false;
          serverDoc = rev3;
          return jsonErr(409, "REVISION_CONFLICT", "conflict");
        }
        if (failCount > 0) {
          failCount -= 1;
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "down");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-4",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    await recordEdit(
      id,
      { body: "一行目\n\n\n端末\n", frontmatterRaw: rev1.frontmatterRaw },
      rev1,
      "rev-1",
      { body: rev1.body, frontmatterRaw: rev1.frontmatterRaw },
      undefined,
      true,
    );

    const first = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: rev2,
      client,
      syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 80, backoffMaxMs: 80 },
    });

    await waitFor(() => first.host.querySelector('[aria-label="競合の解決"]') !== null, "conflict");
    let conflictLocal: UnsyncedChange | undefined;
    await waitFor(
      () => conflictLocal !== undefined && !("autosave" in conflictLocal),
      "conflict record drops autosave",
      {
        tick: async () => {
          conflictLocal = await loadUnsyncedChange(id);
          await act(() => wait(10));
        },
      },
    );
    expect(await loadPendingConflict(id)).toBeDefined();

    await act(async () => clickButton(first.host, "両方残す").click());
    await act(async () => clickButton(first.host, "解決して保存").click());
    await waitFor(() => patchCalls.length >= 2, "resolved and re-merged patches attempted");
    await first.close();

    expect("autosave" in patchCalls[0]!).toBe(false);
    expect("autosave" in patchCalls[1]!).toBe(false);
    const storedAfterFail = await loadUnsyncedChange(id);
    expect("autosave" in storedAfterFail!).toBe(false);

    failCount = 0;
    patchCalls.length = 0;
    const second = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => patchCalls.length === 1, "reopened resolved edit sent");
    expect("autosave" in patchCalls[0]!).toBe(false);
    expect(patchCalls[0]?.body).toBe("一行目更新\n\n\n端末\nリモート\n");
    await second.close();

    const storedConflict: PendingConflict | undefined = await loadPendingConflict(id);
    expect(storedConflict).toBeUndefined();
  });

  it("omits autosave for legacy records with or without sending", async () => {
    const idNoSending = "blog/flag-legacy-no-sending.md";
    const idWithSending = "blog/flag-legacy-with-sending.md";
    await resetArticle(idNoSending);
    await resetArticle(idWithSending);
    const remote1 = makeDoc({ id: idNoSending, body: "元\n", revision: "rev-1" });
    const remote2 = makeDoc({ id: idWithSending, body: "元\n", revision: "rev-1" });

    await recordEdit(
      idNoSending,
      { body: "元\n古い記録", frontmatterRaw: remote1.frontmatterRaw },
      remote1,
      "rev-1",
    );
    await recordEdit(
      idWithSending,
      { body: "元\n古い送信中", frontmatterRaw: remote2.frontmatterRaw },
      remote2,
      "rev-1",
      { body: remote2.body, frontmatterRaw: remote2.frontmatterRaw },
      { body: "元\n古い送信中", frontmatterRaw: remote2.frontmatterRaw, revision: "rev-1" },
    );

    const c1 = createFakeClient(
      (input) => jsonOk(makeDoc({ id: idNoSending, body: String(input.body), revision: "rev-2" })),
      undefined,
      () => jsonOk(remote1),
    );
    await sendUnsentArticle(c1.client, idNoSending);
    expect(c1.patchCalls).toHaveLength(1);
    expect("autosave" in c1.patchCalls[0]!).toBe(false);

    const c2 = createFakeClient(
      (input) =>
        jsonOk(makeDoc({ id: idWithSending, body: String(input.body), revision: "rev-2" })),
      undefined,
      () => jsonOk(remote2),
    );
    const editor = await mountEditor({
      articleId: idWithSending,
      articleType: "blog",
      remote: remote2,
      client: c2.client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => c2.patchCalls.length === 1, "legacy sending resent");
    expect("autosave" in c2.patchCalls[0]!).toBe(false);
    await editor.close();
  });

  it("sends autosave: true when reopening an autosave-only record", async () => {
    const idEditor = "blog/flag-autosave-reopen-editor.md";
    const idBg = "blog/flag-autosave-reopen-bg.md";
    await resetArticle(idEditor);
    await resetArticle(idBg);
    const remote1 = makeDoc({ id: idEditor, body: "元\n", revision: "rev-1" });
    const remote2 = makeDoc({ id: idBg, body: "元\n", revision: "rev-1" });

    await recordEdit(
      idEditor,
      { body: "元\n自動のみ", frontmatterRaw: remote1.frontmatterRaw },
      remote1,
      "rev-1",
      { body: remote1.body, frontmatterRaw: remote1.frontmatterRaw },
      undefined,
      true,
    );
    await recordEdit(
      idBg,
      { body: "元\n自動のみ", frontmatterRaw: remote2.frontmatterRaw },
      remote2,
      "rev-1",
      { body: remote2.body, frontmatterRaw: remote2.frontmatterRaw },
      {
        body: "元\n自動のみ",
        frontmatterRaw: remote2.frontmatterRaw,
        revision: "rev-1",
        autosave: true,
      },
      true,
    );

    const c1 = createFakeClient((input) =>
      jsonOk(makeDoc({ id: idEditor, body: String(input.body), revision: "rev-2" })),
    );
    const editor = await mountEditor({
      articleId: idEditor,
      articleType: "blog",
      remote: remote1,
      client: c1.client,
      syncTimings: FAST_TIMINGS,
    });
    await waitFor(() => c1.patchCalls.length === 1, "autosave reopen sent");
    expect(c1.patchCalls[0]?.autosave).toBe(true);
    await editor.close();

    const c2 = createFakeClient(
      (input) => jsonOk(makeDoc({ id: idBg, body: String(input.body), revision: "rev-2" })),
      undefined,
      () => jsonOk(remote2),
    );
    await sendUnsentArticle(c2.client, idBg);
    expect(c2.patchCalls).toHaveLength(1);
    expect(c2.patchCalls[0]?.autosave).toBe(true);
  });
});
