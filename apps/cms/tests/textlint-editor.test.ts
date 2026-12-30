// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { forEachDiagnostic } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { textlintExtension, type TextlintRules, type TextlintWorkerLike } from "@/lib/textlint";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import { createFakeClient, FAST_TIMINGS, jsonOk, makeDoc, mountEditor } from "./editor-harness";
import { wait, waitFor as sharedWaitFor } from "./test-utils";

type WorkerReply = (data: Record<string, unknown>) => void;
type LintResponder = (request: Record<string, unknown>, reply: WorkerReply) => void;

/** Records every message and answers lint requests through the responder. */
class FakeWorker implements TextlintWorkerLike {
  readonly messages: Array<Record<string, unknown>> = [];
  terminated = false;
  /** Number of upcoming merge-config sends that should throw. */
  mergeFailures = 0;
  #listeners = new Set<(event: { data: unknown }) => void>();

  constructor(private readonly responder?: LintResponder) {}

  postMessage(message: unknown): void {
    const record = message as Record<string, unknown>;
    if (record.command === "merge-config" && this.mergeFailures > 0) {
      this.mergeFailures -= 1;
      throw new Error("merge-config send failed");
    }
    this.messages.push(record);
    if (record.command === "lint") {
      this.responder?.(record, (data) => this.emit(data));
    }
  }

  addEventListener(_type: "message", listener: (event: { data: unknown }) => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (event: { data: unknown }) => void): void {
    this.#listeners.delete(listener);
  }

  emit(data: unknown): void {
    for (const listener of this.#listeners) {
      listener({ data });
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  lintRequests(): Array<Record<string, unknown>> {
    return this.messages.filter((message) => message.command === "lint");
  }

  mergeConfigRequests(): Array<Record<string, unknown>> {
    return this.messages.filter((message) => message.command === "merge-config");
  }
}

function lintResult(id: unknown, messages: unknown[]): Record<string, unknown> {
  return {
    command: "lint:result",
    id,
    result: { filePath: "/path/to/README.md", messages },
  };
}

function ruleMessage(
  range: [number, number],
  ruleId = "preset-ai-words-ja/no-ai-words",
  message = "壊れるは多用される表現です",
): Record<string, unknown> {
  return {
    type: "lint",
    ruleId,
    message,
    range,
    index: range[0],
    line: 1,
    column: range[0] + 1,
    severity: "warning",
  };
}

interface ShownDiagnostic {
  from: number;
  to: number;
  severity: string;
  message: string;
}

function diagnosticsOf(view: EditorView): ShownDiagnostic[] {
  const shown: ShownDiagnostic[] = [];
  forEachDiagnostic(view.state, (diagnostic, from, to) => {
    shown.push({ from, to, severity: diagnostic.severity, message: diagnostic.message });
  });
  return shown;
}

// Attempts at 25ms keep the previous 4s budget, but as a count of polls
// rather than a wall-clock deadline that loaded timers could shrink.
async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 4_000,
): Promise<void> {
  return sharedWaitFor(predicate, description, {
    attempts: Math.ceil(timeoutMs / 25),
    intervalMs: 25,
    tick: () => wait(25),
  });
}

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy();
  }
});

function openEditor(
  doc: string,
  createWorker: () => TextlintWorkerLike,
  getRules?: () => TextlintRules | undefined,
  timeoutMs?: number,
): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [textlintExtension({ createWorker, getRules, timeoutMs })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

describe("textlint warnings in the editor (ADR-078)", () => {
  it("shows worker messages as warnings at their ranges once typing stops", async () => {
    const doc = "壊れる文章です。ゲートが開く。\n";
    const fake = new FakeWorker((request, reply) => {
      const text = String(request.text ?? "");
      // The second lint (after the append below) reports nothing.
      const messages = text.includes("追加") ? [] : [ruleMessage([0, 3]), ruleMessage([8, 11])];
      reply(lintResult(request.id, messages));
    });
    const view = openEditor(doc, () => fake);

    // The 1 second delay has not elapsed yet, so nothing is sent.
    await wait(150);
    expect(fake.lintRequests()).toEqual([]);

    await waitFor(() => diagnosticsOf(view).length === 2, "two diagnostics");
    const shown = diagnosticsOf(view);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toMatchObject({ from: 0, to: 3, severity: "warning" });
    expect(shown[0]?.message).toContain("preset-ai-words-ja/no-ai-words");
    expect(shown[0]?.message).toContain("壊れるは多用される表現です");
    expect(shown[1]).toMatchObject({ from: 8, to: 11, severity: "warning" });
    expect(shown[1]?.message).toContain("preset-ai-words-ja/no-ai-words");

    const [firstRequest] = fake.lintRequests();
    expect(firstRequest).toMatchObject({ command: "lint", text: doc, ext: ".md" });
    expect(typeof firstRequest?.id).toBe("number");

    // Editing re-lints after the delay and the warnings follow the text.
    await act(async () => {
      view.dispatch({
        changes: { from: doc.length, to: doc.length, insert: "追加" },
      });
    });
    await waitFor(
      () => fake.lintRequests().length >= 2 && diagnosticsOf(view).length === 0,
      "warnings cleared by the second lint",
    );
  }, 15_000);

  it("does not show a late result for an earlier request", async () => {
    const replies = new Map<unknown, WorkerReply>();
    const fake = new FakeWorker((request, reply) => {
      replies.set(request.id, reply);
    });
    const view = openEditor("壊れる文章です", () => fake);

    await waitFor(() => fake.lintRequests().length === 1, "first lint request");
    const [first] = fake.lintRequests();
    expect(first).toBeDefined();

    // A result with an unknown id is ignored outright.
    replies.get(first?.id)?.(
      lintResult(999_999, [ruleMessage([0, 3], "rule/wrong-id", "別idの結果")]),
    );
    await wait(100);
    expect(diagnosticsOf(view)).toEqual([]);

    await act(async () => {
      view.dispatch({ changes: { from: 7, to: 7, insert: "！" } });
    });
    await waitFor(() => fake.lintRequests().length === 2, "second lint request");
    const [, second] = fake.lintRequests();
    replies.get(second?.id)?.(
      lintResult(second?.id, [ruleMessage([0, 3], "rule/new", "新しい結果")]),
    );
    await waitFor(() => diagnosticsOf(view).length === 1, "new diagnostic");
    expect(diagnosticsOf(view)[0]?.message).toContain("rule/new");

    // The first request finally answers; its result belongs to the old text.
    replies.get(first?.id)?.(lintResult(first?.id, [ruleMessage([0, 2], "rule/old", "古い結果")]));
    await wait(300);
    const shown = diagnosticsOf(view);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.message).toContain("rule/new");
    expect(shown[0]?.message).not.toContain("rule/old");
  }, 15_000);

  it("shows no warnings and stays editable when the worker replies with an error", async () => {
    const fake = new FakeWorker((request, reply) => {
      reply({ command: "error", id: request.id, error: { message: "boom" } });
    });
    const view = openEditor("壊れる文章です", () => fake);

    await waitFor(() => fake.lintRequests().length === 1, "lint request");
    await wait(300);
    expect(diagnosticsOf(view)).toEqual([]);

    await act(async () => {
      view.dispatch({ changes: { from: 7, to: 7, insert: "編集" } });
    });
    expect(view.state.doc.toString()).toBe("壊れる文章です編集");
  }, 15_000);

  it("shows no warnings and stays editable when the worker cannot be created", async () => {
    const view = openEditor("壊れる文章です", () => {
      throw new Error("Worker is not available");
    });

    // Past the first lint attempt (1 second delay).
    await wait(1_300);
    expect(diagnosticsOf(view)).toEqual([]);

    await act(async () => {
      view.dispatch({ changes: { from: 7, to: 7, insert: "編集" } });
    });
    expect(view.state.doc.toString()).toBe("壊れる文章です編集");
  }, 15_000);

  it("gives up on an unanswered lint after timeoutMs and stays editable", async () => {
    const fake = new FakeWorker(() => {});
    const view = openEditor("壊れる文章です", () => fake, undefined, 60);

    await waitFor(() => fake.lintRequests().length === 1, "lint request");
    await wait(250);
    expect(diagnosticsOf(view)).toEqual([]);

    await act(async () => {
      view.dispatch({ changes: { from: 7, to: 7, insert: "編集" } });
    });
    expect(view.state.doc.toString()).toBe("壊れる文章です編集");

    // The linter still runs for the new text after the timeout.
    await waitFor(() => fake.lintRequests().length === 2, "second lint request");
    expect(diagnosticsOf(view)).toEqual([]);
  }, 15_000);

  it("terminates the worker when the editor is destroyed", async () => {
    const fake = new FakeWorker((request, reply) => {
      reply(lintResult(request.id, []));
    });
    const view = openEditor("本文です", () => fake);

    await waitFor(() => fake.lintRequests().length === 1, "lint request");
    expect(fake.terminated).toBe(false);

    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(fake.terminated).toBe(true);
  }, 15_000);

  it("recreates the worker when synced rules change, including back to empty", async () => {
    const fakes: FakeWorker[] = [];
    let rules: TextlintRules = { "ja-no-abusage": false };
    const view = openEditor(
      "本文です",
      () => {
        const fake = new FakeWorker((request, reply) => {
          reply(lintResult(request.id, []));
        });
        fakes.push(fake);
        return fake;
      },
      () => rules,
    );

    await waitFor(() => fakes[0]?.lintRequests().length === 1, "first lint");
    expect(fakes).toHaveLength(1);
    const firstMerges = fakes[0]?.mergeConfigRequests() ?? [];
    expect(firstMerges).toEqual([
      { command: "merge-config", textlintrc: { rules: { "ja-no-abusage": false } } },
    ]);
    expect(fakes[0]?.messages.indexOf(firstMerges[0] as never)).toBeLessThan(
      fakes[0]?.messages.indexOf(fakes[0]?.lintRequests()[0] as never) ?? -1,
    );
    expect(fakes[0]?.terminated).toBe(false);

    rules = {};
    await act(async () => {
      view.dispatch({ changes: { from: 4, to: 4, insert: "。" } });
    });
    await waitFor(
      () => fakes.length === 2 && fakes[1]?.lintRequests().length === 1,
      "lint on recreated worker",
    );
    expect(fakes[0]?.terminated).toBe(true);
    expect(fakes[1]?.mergeConfigRequests()).toEqual([]);

    rules = { "ja-no-abusage": true };
    await act(async () => {
      view.dispatch({ changes: { from: 5, to: 5, insert: "！" } });
    });
    await waitFor(
      () => fakes.length === 3 && fakes[2]?.lintRequests().length === 1,
      "lint on third worker",
    );
    expect(fakes[1]?.terminated).toBe(true);
    expect(fakes[2]?.mergeConfigRequests()).toEqual([
      { command: "merge-config", textlintrc: { rules: { "ja-no-abusage": true } } },
    ]);
  }, 15_000);

  it("recreates the worker with the allowed phrases when they change", async () => {
    const fakes: FakeWorker[] = [];
    let allow: string[] | undefined;
    const view = new EditorView({
      state: EditorState.create({
        doc: "本文です",
        extensions: [
          textlintExtension({
            createWorker: () => {
              const fake = new FakeWorker((request, reply) => reply(lintResult(request.id, [])));
              fakes.push(fake);
              return fake;
            },
            getAllow: () => allow,
          }),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    await waitFor(() => fakes[0]?.lintRequests().length === 1, "first lint");
    expect(fakes[0]?.mergeConfigRequests()).toEqual([]);

    allow = ["可もなく不可もなく"];
    await act(async () => {
      view.dispatch({ changes: { from: 4, to: 4, insert: "。" } });
    });
    await waitFor(() => fakes[1]?.lintRequests().length === 1, "lint on recreated worker");

    expect(fakes[0]?.terminated).toBe(true);
    expect(JSON.stringify(fakes[1]?.mergeConfigRequests())).toContain("可もなく不可もなく");
  }, 15_000);

  it("retries merge-config on the next lint when sending it failed", async () => {
    const fake = new FakeWorker((request, reply) => {
      reply(lintResult(request.id, []));
    });
    fake.mergeFailures = 1;
    const rules: TextlintRules = { "ja-no-abusage": false };
    const view = openEditor(
      "本文です",
      () => fake,
      () => rules,
    );

    await waitFor(() => fake.lintRequests().length === 1, "first lint");
    expect(fake.mergeConfigRequests()).toEqual([]);

    await act(async () => {
      view.dispatch({ changes: { from: 4, to: 4, insert: "。" } });
    });
    await waitFor(
      () => fake.lintRequests().length === 2 && fake.mergeConfigRequests().length === 1,
      "retried merge-config",
    );
    expect(fake.mergeConfigRequests()[0]).toEqual({
      command: "merge-config",
      textlintrc: { rules },
    });
    // No merge had been applied yet, so the same worker is reused.
    expect(fake.terminated).toBe(false);
  }, 15_000);

  it("wires the worker and synced rules through ArticleEditor", async () => {
    const id = "blog/textlint-editor.md";
    await clearUnsyncedChange(id);
    const body = "# 見出し\n\n壊れる文章です\n";
    const remote = makeDoc({ id, body });
    const { client } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );
    const rules: TextlintRules = { "ja-no-abusage": false };
    const fake = new FakeWorker((request, reply) => {
      const text = String(request.text ?? "");
      const at = text.indexOf("壊れる");
      reply(lintResult(request.id, at >= 0 ? [ruleMessage([at, at + 3])] : []));
    });

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
      textlintRules: rules,
      textlintCreateWorker: () => fake,
    });

    const deadline = Date.now() + 6_000;
    while (diagnosticsOf(view).length === 0 && Date.now() < deadline) {
      await act(() => wait(25));
    }

    const shown = diagnosticsOf(view);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ from: 7, to: 10, severity: "warning" });
    expect(shown[0]?.message).toContain("preset-ai-words-ja/no-ai-words");

    const merges = fake.mergeConfigRequests();
    expect(merges.length).toBeGreaterThan(0);
    expect(merges[0]).toEqual({ command: "merge-config", textlintrc: { rules } });
  }, 15_000);

  const lateSettings: [string, { textlintRules: TextlintRules; textlintAllow?: string[] }][] = [
    ["an allowed phrase", { textlintRules: {}, textlintAllow: ["可もなく不可もなく"] }],
    ["a rule override", { textlintRules: { "no-doubled-joshi": false } }],
  ];

  async function mountBeforeSettings(id: string) {
    await clearUnsyncedChange(id);
    const { client, patchCalls } = createFakeClient(async () =>
      jsonOk(makeDoc({ id, revision: "rev-2" })),
    );
    let lintCount = 0;
    const createWorker = () => {
      const worker: FakeWorker = new FakeWorker((request, reply) => {
        lintCount += 1;
        const isOverridden = worker.mergeConfigRequests().length > 0;
        reply(lintResult(request.id, isOverridden ? [] : [ruleMessage([6, 7])]));
      });
      return worker;
    };
    const props = {
      articleId: id,
      articleType: "blog" as const,
      remote: makeDoc({ id, body: "可もなく不可もなくって感じ。\n" }),
      client,
      syncTimings: FAST_TIMINGS,
      textlintCreateWorker: createWorker,
    };

    const { view, rerender } = await mountEditor(props);
    await waitFor(() => diagnosticsOf(view).length === 1, "warning before the settings load");

    return { view, rerender, props, patchCalls, lintCount: () => lintCount };
  }

  it.each(lateSettings)(
    "clears an old warning once %s arrives, without any typing or saving",
    async (_name, settings) => {
      const { view, rerender, props, patchCalls } = await mountBeforeSettings(
        "blog/textlint-late-settings.md",
      );

      await rerender({ ...props, ...settings });

      await waitFor(() => diagnosticsOf(view).length === 0, "warning cleared by the settings");
      expect(patchCalls).toEqual([]);
    },
    15_000,
  );

  it("does not lint again when the settings arrive with the same content", async () => {
    const { rerender, props, lintCount } = await mountBeforeSettings(
      "blog/textlint-same-settings.md",
    );
    const before = lintCount();

    await rerender({ ...props, textlintRules: {} });
    await rerender({ ...props, textlintRules: {}, textlintAllow: [] });
    await act(() => wait(1_500));

    expect(lintCount()).toBe(before);
  }, 15_000);
});
