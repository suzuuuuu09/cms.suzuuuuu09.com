// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { describe, expect, it } from "vite-plus/test";
import {
  clearPendingConflict,
  loadPendingConflict,
  savePendingConflict,
  startConflict,
} from "@/lib/article-merge";
import { sendUnsentArticle } from "@/lib/send-unsent";
import { clearUnsyncedChange, loadUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import { createFakeClient, holdArticleLock, jsonErr, jsonOk, makeDoc } from "./editor-harness";

describe("sendUnsentArticle", () => {
  it("sends unsynced edits and clears the device record", async () => {
    const id = "blog/send-unsent-ok.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    await recordEdit(
      id,
      { body: "元\n追記", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    const seenGetSignals: Array<AbortSignal | null | undefined> = [];
    const { client, patchCalls } = createFakeClient(
      (input) => jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
      undefined,
      (_id, init) => {
        seenGetSignals.push(init?.signal);
        return jsonOk(remote);
      },
    );

    const result = await sendUnsentArticle(client, id);

    expect(result).toMatchObject({ id, body: "元\n追記", revision: "rev-2" });
    expect(seenGetSignals).toHaveLength(1);
    expect(seenGetSignals[0] instanceof AbortSignal && !seenGetSignals[0].aborted).toBe(true);
    expect(patchCalls).toEqual([
      {
        id,
        revision: "rev-1",
        body: "元\n追記",
        frontmatterRaw: remote.frontmatterRaw,
      },
    ]);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("skips without touching the record when another tab holds the article lock", async () => {
    const id = "blog/send-unsent-locked.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    await recordEdit(
      id,
      { body: "元\n他タブ編集中", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    const release = await holdArticleLock(id);
    try {
      const { client, patchCalls } = createFakeClient(
        () => jsonOk(remote),
        undefined,
        () => jsonOk(remote),
      );
      const result = await sendUnsentArticle(client, id);
      expect(result).toBeNull();
      expect(patchCalls).toHaveLength(0);
      expect((await loadUnsyncedChange(id))?.body).toBe("元\n他タブ編集中");
    } finally {
      release();
    }
  });

  it("leaves the record untouched when there is a pending conflict", async () => {
    const id = "blog/send-unsent-pending-conflict.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    await recordEdit(
      id,
      { body: "端末\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    await savePendingConflict(
      id,
      startConflict(
        { body: "端末\n", frontmatterRaw: remote.frontmatterRaw },
        makeDoc({ id, body: "リモート\n", revision: "rev-2" }),
        {
          kind: "conflict",
          reason: "hunks",
          body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
          frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
        },
      ),
    );
    const { client, patchCalls } = createFakeClient(
      () => jsonOk(remote),
      undefined,
      () => jsonOk(remote),
    );

    const result = await sendUnsentArticle(client, id);

    expect(result).toBeNull();
    expect(patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(id))?.body).toBe("端末\n");
    await clearPendingConflict(id);
  });

  it("leaves the record untouched on merge conflict, 404, invalid frontmatter, and network error", async () => {
    const remote = makeDoc({ id: "blog/x.md", body: "# 見出し\n\n本文\n", revision: "rev-1" });

    // Merge conflict
    const conflictId = "blog/send-unsent-merge-conflict.md";
    await clearUnsyncedChange(conflictId);
    await clearPendingConflict(conflictId);
    await recordEdit(
      conflictId,
      { body: "# 見出し\n\n端末\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    const conflictClient = createFakeClient(
      () => jsonOk(remote),
      undefined,
      () => jsonOk(makeDoc({ id: conflictId, body: "# 見出し\n\n別端末\n", revision: "rev-2" })),
    );
    expect(await sendUnsentArticle(conflictClient.client, conflictId)).toBeNull();
    expect(conflictClient.patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(conflictId))?.body).toBe("# 見出し\n\n端末\n");

    // 404
    const missingId = "blog/send-unsent-404.md";
    await clearUnsyncedChange(missingId);
    await recordEdit(
      missingId,
      { body: "残す\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    const missingClient = createFakeClient(
      () => jsonOk(remote),
      undefined,
      () => jsonErr(404, "NOT_FOUND", "Not found"),
    );
    expect(await sendUnsentArticle(missingClient.client, missingId)).toBeNull();
    expect((await loadUnsyncedChange(missingId))?.body).toBe("残す\n");

    // Invalid frontmatter
    const invalidId = "blog/send-unsent-invalid-fm.md";
    await clearUnsyncedChange(invalidId);
    await recordEdit(
      invalidId,
      { body: "本文\n", frontmatterRaw: "category: bad-category\n" },
      remote,
      "rev-1",
    );
    const invalidClient = createFakeClient(
      () => jsonOk(remote),
      undefined,
      () => jsonOk(makeDoc({ id: invalidId, body: remote.body, revision: "rev-1" })),
    );
    expect(await sendUnsentArticle(invalidClient.client, invalidId)).toBeNull();
    expect(invalidClient.patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(invalidId))?.frontmatterRaw).toBe("category: bad-category\n");

    // Network error
    const networkId = "blog/send-unsent-network.md";
    await clearUnsyncedChange(networkId);
    await recordEdit(
      networkId,
      { body: "通信断\n", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
    );
    const networkClient = createFakeClient(
      () => {
        throw new Error("network down");
      },
      undefined,
      () => jsonOk(makeDoc({ id: networkId, body: remote.body, revision: "rev-1" })),
    );
    expect(await sendUnsentArticle(networkClient.client, networkId)).toBeNull();
    expect((await loadUnsyncedChange(networkId))?.body).toBe("通信断\n");
  });

  it("resends sending snapshot and then sends remaining edits until fully synced", async () => {
    const id = "blog/send-unsent-resend-followup.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    await recordEdit(
      id,
      { body: "元\nAAABBB", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
      { body: remote.body, frontmatterRaw: remote.frontmatterRaw },
      { body: "元\nAAA", frontmatterRaw: remote.frontmatterRaw, revision: "rev-1" },
    );

    let serverDoc = remote;
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const { client, patchCalls } = createFakeClient(
      (input, init) => {
        seenSignals.push(init?.signal);
        if (input.revision !== serverDoc.revision) {
          return jsonErr(409, "REVISION_CONFLICT", "Conflict");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: `rev-${patchCalls.length + 1}`,
        });
        return jsonOk(serverDoc);
      },
      undefined,
      () => jsonOk(serverDoc),
    );

    const result = await sendUnsentArticle(client, id);

    expect(patchCalls.map((c) => [c.revision, c.body])).toEqual([
      ["rev-1", "元\nAAA"],
      ["rev-2", "元\nAAABBB"],
    ]);
    expect(seenSignals.every((s) => s instanceof AbortSignal && !s.aborted)).toBe(true);
    expect(result).toMatchObject({ id, body: "元\nAAABBB", revision: "rev-3" });
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("returns null and keeps remaining edits when follow-up PATCH after resending sending fails", async () => {
    const id = "blog/send-unsent-resend-followup-fail.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "元\n", revision: "rev-1" });
    await recordEdit(
      id,
      { body: "元\nAAABBB", frontmatterRaw: remote.frontmatterRaw },
      remote,
      "rev-1",
      { body: remote.body, frontmatterRaw: remote.frontmatterRaw },
      { body: "元\nAAA", frontmatterRaw: remote.frontmatterRaw, revision: "rev-1" },
    );

    let serverDoc = remote;
    let attempt = 0;
    const { client, patchCalls } = createFakeClient(
      (input) => {
        attempt += 1;
        if (attempt === 2) {
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "down");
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

    const result = await sendUnsentArticle(client, id);

    expect(result).toBeNull();
    expect(patchCalls).toHaveLength(2);
    expect(await loadUnsyncedChange(id)).toMatchObject({
      body: "元\nAAABBB",
      baseRevision: "rev-2",
      baseBody: "元\nAAA",
      sending: {
        body: "元\nAAABBB",
        frontmatterRaw: remote.frontmatterRaw,
        revision: "rev-2",
      },
    });
  });

  it("leaves a pending conflict untouched when no unsynced record exists", async () => {
    const id = "blog/send-unsent-conflict-only.md";
    await clearUnsyncedChange(id);
    await clearPendingConflict(id);
    const remote = makeDoc({ id, body: "リモート\n", revision: "rev-2" });
    await savePendingConflict(
      id,
      startConflict({ body: "端末\n", frontmatterRaw: remote.frontmatterRaw }, remote, {
        kind: "conflict",
        reason: "hunks",
        body: [{ kind: "conflict", base: "元\n", local: "端末\n", remote: "リモート\n" }],
        frontmatter: [{ kind: "ok", text: remote.frontmatterRaw }],
      }),
    );
    const { client, patchCalls } = createFakeClient(() => {
      throw new Error("must not patch");
    });

    const result = await sendUnsentArticle(client, id);

    expect(result).toBeNull();
    expect(patchCalls).toHaveLength(0);
    expect(await loadPendingConflict(id)).toBeDefined();
    await clearPendingConflict(id);
  });
});
