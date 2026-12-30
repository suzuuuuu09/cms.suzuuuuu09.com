import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { textlintConfigOverride } from "@cms/api-contract/schemas";
import { CliError } from "./errors";

// Local textlint for `cms article lint` (ADR-081): the same worker the Web
// build generates (ADR-078), run in a worker thread so its browser globals
// stay out of the CLI's own global scope and a hung worker can always be
// stopped with terminate(). Messages cross the thread boundary by structured
// clone, so the worker never sees live host objects (the synced rules are
// copied, not referenced). The worker code is built from the lockfile at
// build time and placed next to the CLI (or in the data dir) by
// `install:local`; it is never downloaded at runtime.

export interface LintMessage {
  line: number;
  column: number;
  ruleId: string;
  message: string;
}

/** Synced rule overrides, as stored in `settings.textlint.rules`. */
export type TextlintRules = Record<string, boolean | Record<string, unknown>>;

export interface LintTextInput {
  text: string;
  rules: TextlintRules;
  /** Phrases the warnings leave out, as stored in `settings.textlint.allow`. */
  allow?: string[];
}

export type LintText = (input: LintTextInput) => Promise<LintMessage[]>;

const WORKER_FILENAME = "textlint-worker.js";
const DICT_FILENAME = join("kuromoji-dict", "kuromojin.dict");
// The first lint also loads the kuromoji dictionary (~4.8 MB), so the timeout
// is generous; the Web worker uses the same budget (ADR-078).
const DEFAULT_TIMEOUT_MS = 30_000;
const REQUEST_ID = 1;

export const TEXTLINT_UNAVAILABLE_HINT =
  "`pnpm --filter @cms/cli install:local` を再実行して、校正用のファイルを置き直してください。";

function unavailableError(cause?: unknown): CliError {
  return new CliError(
    "TEXTLINT_UNAVAILABLE",
    "校正用の textlint ワーカーが見つかりませんでした。",
    {
      hint: TEXTLINT_UNAVAILABLE_HINT,
      cause,
    },
  );
}

function failedError(cause?: unknown): CliError {
  return new CliError("TEXTLINT_FAILED", "校正を実行できませんでした。", {
    hint: "CLI を更新してください（pnpm --filter @cms/cli install:local）",
    cause,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Where the generated worker and dictionary live: `textlint/` next to this
 * module (the CLI build output), then `<data dir>/cms/textlint/` where
 * `install:local` put them. The data dir is `$XDG_DATA_HOME` when set to an
 * absolute path, otherwise `~/.local/share`.
 */
export function findTextlintDir(
  env: Record<string, string | undefined>,
  moduleDir: string,
): string | undefined {
  const xdg = env.XDG_DATA_HOME;
  const dataHome =
    xdg !== undefined && xdg !== "" && isAbsolute(xdg)
      ? xdg
      : join(env.HOME ?? homedir(), ".local", "share");
  const candidates = [join(moduleDir, "textlint"), join(dataHome, "cms", "textlint")];
  return candidates.find(
    (dir) => existsSync(join(dir, WORKER_FILENAME)) && existsSync(join(dir, DICT_FILENAME)),
  );
}

export function findInstalledTextlintDir(
  env: Record<string, string | undefined>,
): string | undefined {
  return findTextlintDir(env, dirname(fileURLToPath(import.meta.url)));
}

// Runs at the top of the worker thread, before the generated worker code.
// The worker fetches its dictionary from the same-origin path the pnpm patch
// baked in (`/textlint/kuromoji-dict/kuromojin.dict`, ADR-078), so the fetch
// shim serves exactly that shape — and plain relative paths — from the
// worker's own directory, and refuses everything else: absolute URLs
// (http:, file:, data:, ...), protocol-relative URLs, other absolute paths,
// and anything that resolves outside the directory. The lexical check alone
// would follow a symlink inside the directory to a file outside it, so the
// realpath target is checked against the real worker directory too. Nothing
// is fetched from the network. The bundle is a single file, so importScripts
// is only feature-detected by webpack (to derive its public path from
// location) and never actually called.
const WORKER_SHIM = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const workerRoot = workerData.workerDir;
const listeners = [];
globalThis.self = globalThis;
globalThis.location = pathToFileURL(workerData.workerFile);
globalThis.importScripts = () => {};
globalThis.addEventListener = (type, fn) => {
  if (type === "message" && typeof fn === "function") listeners.push(fn);
};
globalThis.postMessage = (msg) => parentPort.postMessage(msg);
parentPort.on("message", (data) => {
  for (const fn of listeners) fn({ data });
});
function refuseFetch(rawUrl) {
  throw new Error(
    "Refusing to fetch " + JSON.stringify(rawUrl) +
      " from the textlint worker: only files in its directory are served.",
  );
}
function resolveWorkerFile(rawUrl) {
  if (
    typeof rawUrl !== "string" ||
    rawUrl === "" ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) ||
    rawUrl.startsWith("//")
  ) {
    refuseFetch(rawUrl);
  }
  const pathname = rawUrl.split(/[?#]/)[0] || "";
  let relativePath = "";
  if (pathname.startsWith("/textlint/")) {
    relativePath = pathname.slice("/textlint/".length);
  } else if (pathname.startsWith("/")) {
    refuseFetch(rawUrl);
  } else {
    relativePath = pathname;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    refuseFetch(rawUrl);
  }
  if (decoded.includes("\0")) {
    refuseFetch(rawUrl);
  }
  const file = path.resolve(workerRoot, decoded);
  if (file === workerRoot || !file.startsWith(workerRoot + path.sep)) {
    refuseFetch(rawUrl);
  }
  let realFile;
  try {
    realFile = fs.realpathSync(file);
  } catch (error) {
    // A missing file keeps the existing 404 path in fetch below: returning
    // the lexical path lets readFileSync fail there instead of leaking a
    // refusal for a merely absent entry.
    if (error && error.code === "ENOENT") {
      return file;
    }
    refuseFetch(rawUrl);
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync(workerRoot);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return file;
    }
    refuseFetch(rawUrl);
  }
  const relative = path.relative(realRoot, realFile);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    refuseFetch(rawUrl);
  }
  return realFile;
}
globalThis.fetch = async (input) => {
  const raw = typeof input === "string" ? input : input && (input.href ?? input.url);
  if (typeof raw !== "string") {
    throw new Error("Refusing a non-string fetch URL from the textlint worker.");
  }
  const file = resolveWorkerFile(raw);
  try {
    return new Response(fs.readFileSync(file), {
      headers: { "content-type": "application/octet-stream" },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
};
`;

function toLintMessages(messages: unknown[]): LintMessage[] {
  const result: LintMessage[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) {
      continue;
    }
    const { line, column, ruleId, message } = raw;
    if (typeof line !== "number" || typeof column !== "number") {
      continue;
    }
    const safeRuleId = typeof ruleId === "string" && ruleId !== "" ? ruleId : "textlint";
    result.push({
      line,
      column,
      ruleId: safeRuleId,
      message: typeof message === "string" && message !== "" ? message : safeRuleId,
    });
  }
  return result;
}

/**
 * Runs one lint pass with the worker at `workerFile`. Synced overrides
 * are merged over the built-in config first, exactly like the Web editor.
 * The worker is terminated on every outcome — success, worker error, and
 * timeout alike — so no timers or threads outlive the lint.
 */
export async function runTextlintWorkerFile(
  workerFile: string,
  input: LintTextInput,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<LintMessage[]> {
  let code: string;
  try {
    code = await readFile(workerFile, "utf8");
  } catch (error) {
    throw failedError(error);
  }
  const absoluteWorkerFile = resolve(workerFile);
  const workerDir = dirname(absoluteWorkerFile);

  return await new Promise<LintMessage[]>((resolvePromise, rejectPromise) => {
    let worker: Worker;
    try {
      worker = new Worker(`${WORKER_SHIM}\n${code}`, {
        eval: true,
        // Empty env: the host shell may hold tokens, and the generated
        // worker and its bundled rules need no host environment to lint
        // (the same code runs in a browser worker on the Web).
        env: {},
        workerData: { workerDir, workerFile: absoluteWorkerFile },
      });
    } catch (error) {
      rejectPromise(failedError(error));
      return;
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      settle();
    };
    const fail = (cause: unknown): void => finish(() => rejectPromise(failedError(cause)));
    const succeed = (messages: LintMessage[]): void => finish(() => resolvePromise(messages));

    timer = setTimeout(
      () => fail(new Error(`textlint worker did not answer within ${timeoutMs}ms`)),
      timeoutMs,
    );

    worker.on("message", (msg: unknown) => {
      if (!isRecord(msg) || settled) {
        return;
      }
      if (msg.command === "lint:result") {
        if (msg.id !== REQUEST_ID) {
          return;
        }
        const result = isRecord(msg.result) ? msg.result : null;
        if (result === null || !Array.isArray(result.messages)) {
          fail(new Error("textlint worker returned an unexpected result"));
          return;
        }
        succeed(toLintMessages(result.messages));
      } else if (msg.command === "error") {
        if (typeof msg.id === "number" && msg.id !== REQUEST_ID) {
          return;
        }
        const error = msg.error;
        fail(isRecord(error) && "cause" in error ? error.cause : error);
      }
      // "init" and anything else need no action.
    });
    worker.on("error", (error) => fail(error));
    worker.on("messageerror", (error) => fail(error));
    worker.on("exit", (exitCode) => {
      if (!settled && exitCode !== 0) {
        fail(new Error(`textlint worker exited with code ${exitCode}`));
      }
    });

    try {
      // postMessage structured-clones its argument, so the worker receives a
      // copy of the rules and cannot mutate the host's objects.
      const override = textlintConfigOverride(input);
      if (override !== null) {
        worker.postMessage({ command: "merge-config", textlintrc: override });
      }
      worker.postMessage({ command: "lint", id: REQUEST_ID, text: input.text, ext: ".md" });
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * The real linter wired into the CLI. The worker directory is looked up per
 * call, so starting the CLI never fails just because the generated files are
 * missing — only `article lint` reports TEXTLINT_UNAVAILABLE.
 */
export function createTextlintLinter(env: Record<string, string | undefined>): LintText {
  return async (input) => {
    const dir = findInstalledTextlintDir(env);
    if (dir === undefined) {
      throw unavailableError();
    }
    return runTextlintWorkerFile(join(dir, WORKER_FILENAME), input);
  };
}
