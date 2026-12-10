import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { CliError } from "./errors";

// Local textlint for `cms article lint` (ADR-081): the same worker the Web
// build generates (ADR-078), run in a node:vm context so its browser globals
// stay out of the CLI's own global scope. The worker code is built from the
// lockfile at build time and placed next to the CLI (or in the data dir) by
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
}

export type LintText = (input: LintTextInput) => Promise<LintMessage[]>;

const WORKER_FILENAME = "textlint-worker.js";
const DICT_FILENAME = join("kuromoji-dict", "kuromojin.dict");
// The first lint also loads the kuromoji dictionary (~4.8 MB), so the timeout
// is generous; the Web worker uses the same budget (ADR-078).
const DEFAULT_TIMEOUT_MS = 30_000;
const REQUEST_ID = 1;

const UNAVAILABLE_HINT =
  "`pnpm --filter @cms/cli install:local` を再実行して、校正用のファイルを置き直してください。";

function unavailableError(cause?: unknown): CliError {
  return new CliError(
    "TEXTLINT_UNAVAILABLE",
    "校正用の textlint ワーカーが見つかりませんでした。",
    {
      hint: UNAVAILABLE_HINT,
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
  return typeof value === "object" && value !== null;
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

// The worker fetches its dictionary from the same-origin path the pnpm patch
// baked in (`/textlint/kuromoji-dict/kuromojin.dict`, ADR-078). Serve exactly
// that shape — and plain relative paths — from the worker's own directory,
// and refuse everything else: absolute URLs (http:, file:, data:, ...),
// protocol-relative URLs, other absolute paths, and anything that resolves
// outside the directory.
function resolveTextlintFile(root: string, rawUrl: string): string {
  const refuse = (): never => {
    throw new Error(
      `Refusing to fetch ${JSON.stringify(rawUrl)} from the textlint worker: only files in its directory are served.`,
    );
  };

  if (rawUrl === "" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) || rawUrl.startsWith("//")) {
    refuse();
  }
  const pathname = rawUrl.split(/[?#]/)[0] ?? "";
  let relativePath = "";
  if (pathname.startsWith("/textlint/")) {
    relativePath = pathname.slice("/textlint/".length);
  } else if (pathname.startsWith("/")) {
    refuse();
  } else {
    relativePath = pathname;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return refuse();
  }
  if (decoded.includes("\0")) {
    refuse();
  }

  const file = resolve(root, decoded);
  if (file === root || !file.startsWith(root + sep)) {
    refuse();
  }
  return file;
}

/** A fetch that only reads files inside the worker directory. */
export function createLocalFetch(dir: string): typeof fetch {
  const root = resolve(dir);
  const localFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const candidate = input as { href?: unknown; url?: unknown };
    const raw: unknown = typeof input === "string" ? input : (candidate.href ?? candidate.url);
    if (typeof raw !== "string") {
      throw new Error("Refusing a non-string fetch URL from the textlint worker.");
    }
    const file = resolveTextlintFile(root, raw);
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch {
      return new Response("not found", { status: 404 });
    }
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": "application/octet-stream" },
    });
  };
  return localFetch as typeof fetch;
}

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
 * Runs one lint pass with the worker at `workerFile`. Non-empty synced rules
 * are merged over the built-in config first, exactly like the Web editor.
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

  return await new Promise<LintMessage[]>((resolvePromise, rejectPromise) => {
    const listeners: Array<(event: { data: unknown }) => void> = [];
    let settled = false;

    const fail = (cause: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(failedError(cause));
    };
    const succeed = (messages: LintMessage[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(messages);
    };

    const timer = setTimeout(
      () => fail(new Error(`textlint worker did not answer within ${timeoutMs}ms`)),
      timeoutMs,
    );
    // The worker listens for unhandled rejections in the browser; a vm
    // context never dispatches that event, so borrow the host event for the
    // duration of this one lint instead of letting Node crash on it.
    const onUnhandledRejection = (reason: unknown): void => fail(reason);
    process.on("unhandledRejection", onUnhandledRejection);
    function cleanup(): void {
      clearTimeout(timer);
      process.off("unhandledRejection", onUnhandledRejection);
    }

    const handleMessage = (msg: unknown): void => {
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
    };

    const sandbox: Record<string, unknown> = {};
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.location = new URL(pathToFileURL(workerFile).href);
    // The bundle is a single file; webpack only feature-detects importScripts
    // (to derive its public path from location), it never calls it.
    sandbox.importScripts = () => {};
    sandbox.addEventListener = (type: unknown, listener: unknown) => {
      if (type === "message" && typeof listener === "function") {
        listeners.push(listener as (event: { data: unknown }) => void);
      }
    };
    sandbox.postMessage = (msg: unknown) => handleMessage(msg);
    sandbox.fetch = createLocalFetch(dirname(workerFile));
    sandbox.console = console;
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.setInterval = setInterval;
    sandbox.clearInterval = clearInterval;
    sandbox.queueMicrotask = queueMicrotask;
    sandbox.performance = performance;
    sandbox.TextEncoder = TextEncoder;
    sandbox.TextDecoder = TextDecoder;
    sandbox.URL = URL;
    sandbox.Blob = Blob;
    sandbox.DecompressionStream = DecompressionStream;
    sandbox.Response = Response;
    sandbox.Request = Request;
    sandbox.Headers = Headers;

    try {
      new vm.Script(code, { filename: workerFile }).runInContext(vm.createContext(sandbox), {
        timeout: 10_000,
      });
    } catch (error) {
      fail(error);
      return;
    }

    const send = (data: unknown): void => {
      for (const listener of listeners) {
        listener({ data });
      }
    };
    try {
      if (Object.keys(input.rules).length > 0) {
        send({ command: "merge-config", textlintrc: { rules: input.rules } });
      }
      send({ command: "lint", id: REQUEST_ID, text: input.text, ext: ".md" });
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
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return async (input) => {
    const dir = findTextlintDir(env, moduleDir);
    if (dir === undefined) {
      throw unavailableError();
    }
    return runTextlintWorkerFile(join(dir, WORKER_FILENAME), input);
  };
}
