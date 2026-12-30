import { textlintConfigOverride } from "@cms/api-contract/schemas";
import { type Diagnostic, linter } from "@codemirror/lint";
import { type Extension, StateEffect } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";

export type TextlintRules = Record<string, boolean | Record<string, unknown>>;

export const textlintSettingsChanged = StateEffect.define<null>();

export interface TextlintWorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener?(type: "message", listener: (event: { data: unknown }) => void): void;
  terminate?(): void;
}

export interface TextlintExtensionOptions {
  createWorker: () => TextlintWorkerLike;
  getRules?: () => TextlintRules | undefined;
  getAllow?: () => string[] | undefined;
  timeoutMs?: number;
}

// The first lint also loads the kuromoji dictionary (~4.8 MB), so the
// timeout is generous; a late answer is dropped by id matching anyway.
const DEFAULT_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampToDoc(position: number, docLength: number): number {
  return Math.max(0, Math.min(position, docLength));
}

function toDiagnostics(messages: unknown, docLength: number): Diagnostic[] {
  if (!Array.isArray(messages)) {
    return [];
  }

  const diagnostics: Diagnostic[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) {
      continue;
    }
    const ruleId = typeof raw.ruleId === "string" && raw.ruleId !== "" ? raw.ruleId : "textlint";
    const message = typeof raw.message === "string" && raw.message !== "" ? raw.message : ruleId;

    let from: number | null = null;
    let to: number | null = null;
    if (
      Array.isArray(raw.range) &&
      raw.range.length >= 2 &&
      typeof raw.range[0] === "number" &&
      typeof raw.range[1] === "number"
    ) {
      from = raw.range[0];
      to = raw.range[1];
    } else if (typeof raw.index === "number") {
      from = raw.index;
      to = raw.index + 1;
    }
    if (from === null || to === null) {
      continue;
    }

    const clampedFrom = clampToDoc(from, docLength);
    const clampedTo = Math.max(clampedFrom, clampToDoc(to, docLength));

    diagnostics.push({
      from: clampedFrom,
      to: clampedTo,
      severity: "warning",
      source: "textlint",
      message: `${ruleId}: ${message}`,
    });
  }
  return diagnostics;
}

export function textlintExtension(options: TextlintExtensionOptions): Extension {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let worker: TextlintWorkerLike | null = null;
  let workerFailed = false;
  let nextId = 1;
  let appliedOverrideJson: string | null = null;
  const pending = new Map<
    number,
    {
      resolve: (diagnostics: Diagnostic[]) => void;
      timer: ReturnType<typeof setTimeout>;
      docLength: number;
    }
  >();

  function settle(id: number, diagnostics: Diagnostic[]): void {
    const entry = pending.get(id);
    if (!entry) {
      return;
    }
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(diagnostics);
  }

  function settleAllEmpty(): void {
    // settle() deletes the entry it settles, which is safe mid-iteration.
    for (const id of pending.keys()) {
      settle(id, []);
    }
  }

  // Worker "error" replies carry the failing request's id when there is one; a
  // bare error (e.g. unhandled rejection inside the worker) unblocks every
  // pending request with no warnings rather than leaving them hanging.
  function handleMessage(event: { data: unknown }): void {
    const data = event?.data;
    if (!isRecord(data)) {
      return;
    }
    if (data.command === "lint:result") {
      if (typeof data.id !== "number") {
        return;
      }
      const entry = pending.get(data.id);
      if (!entry) {
        return;
      }
      const result = isRecord(data.result) ? data.result : null;
      settle(data.id, toDiagnostics(result?.messages, entry.docLength));
    } else if (data.command === "error") {
      if (typeof data.id === "number") {
        settle(data.id, []);
      } else {
        settleAllEmpty();
      }
    }
  }

  function ensureWorker(): TextlintWorkerLike | null {
    if (worker) {
      return worker;
    }
    if (workerFailed) {
      return null;
    }
    try {
      worker = options.createWorker();
      worker.addEventListener("message", handleMessage);
    } catch {
      worker = null;
      workerFailed = true;
      return null;
    }
    return worker;
  }

  function teardownWorker(): void {
    settleAllEmpty();
    try {
      worker?.removeEventListener?.("message", handleMessage);
    } catch {}
    try {
      worker?.terminate?.();
    } catch {}
    worker = null;
    appliedOverrideJson = null;
  }

  function readSyncedOverride() {
    try {
      const override = textlintConfigOverride({
        rules: options.getRules?.() ?? {},
        allow: options.getAllow?.(),
      });
      return { override, json: JSON.stringify(override) };
    } catch {
      return null;
    }
  }

  // Returns a worker whose config matches the synced settings. A merged config
  // can only be layered over (assignConfig maps the current config), never
  // removed, so any change to them — including back to the defaults —
  // recreates the worker and re-merges from the built-in defaults.
  function workerForLint(): TextlintWorkerLike | null {
    const current = readSyncedOverride();
    if (!current) {
      return ensureWorker();
    }
    if (worker && appliedOverrideJson !== null && appliedOverrideJson !== current.json) {
      teardownWorker();
    }
    const activeWorker = ensureWorker();
    if (!activeWorker) {
      return null;
    }
    if (appliedOverrideJson === current.json) {
      return activeWorker;
    }
    if (current.override === null) {
      appliedOverrideJson = current.json;
      return activeWorker;
    }
    try {
      activeWorker.postMessage({ command: "merge-config", textlintrc: current.override });
      appliedOverrideJson = current.json;
    } catch {}
    return activeWorker;
  }

  function lintSource(view: EditorView): Promise<Diagnostic[]> {
    const activeWorker = workerForLint();
    if (!activeWorker) {
      return Promise.resolve([]);
    }

    const id = nextId;
    nextId += 1;
    const docLength = view.state.doc.length;
    const text = view.state.doc.toString();

    return new Promise<Diagnostic[]>((resolve) => {
      const timer = setTimeout(() => settle(id, []), timeoutMs);
      pending.set(id, { resolve, timer, docLength });
      try {
        activeWorker.postMessage({ command: "lint", id, text, ext: ".md" });
      } catch {
        settle(id, []);
      }
    });
  }

  const cleanup = ViewPlugin.define(() => ({
    destroy() {
      teardownWorker();
    },
  }));

  return [
    linter(lintSource, {
      delay: 1000,
      needsRefresh: (update) =>
        update.transactions.some((tr) =>
          tr.effects.some((effect) => effect.is(textlintSettingsChanged)),
        ),
    }),
    cleanup,
  ];
}
