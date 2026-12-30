import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { findTextlintDir, runTextlintWorkerFile } from "../src/textlint";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cms-textlint-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true });
});

async function writeWorkerFiles(base: string): Promise<void> {
  await mkdir(join(base, "kuromoji-dict"), { recursive: true });
  await writeFile(join(base, "textlint-worker.js"), "// fake worker");
  await writeFile(join(base, "kuromoji-dict", "kuromojin.dict"), "dictionary-bytes");
}

describe("finding the generated worker", () => {
  it("prefers the copy next to the CLI build over the data dir", async () => {
    const moduleDir = join(dir, "dist");
    const xdg = join(dir, "xdg");
    await writeWorkerFiles(join(moduleDir, "textlint"));
    await writeWorkerFiles(join(xdg, "cms", "textlint"));

    expect(findTextlintDir({ XDG_DATA_HOME: xdg, HOME: join(dir, "home") }, moduleDir)).toBe(
      join(moduleDir, "textlint"),
    );
  });

  it("uses XDG_DATA_HOME for the installed copy", async () => {
    const moduleDir = join(dir, "dist");
    const xdg = join(dir, "xdg");
    await mkdir(moduleDir, { recursive: true });
    await writeWorkerFiles(join(xdg, "cms", "textlint"));

    expect(findTextlintDir({ XDG_DATA_HOME: xdg }, moduleDir)).toBe(join(xdg, "cms", "textlint"));
  });

  it("falls back to ~/.local/share and ignores a relative XDG_DATA_HOME", async () => {
    const moduleDir = join(dir, "dist");
    const home = join(dir, "home");
    await mkdir(moduleDir, { recursive: true });
    await writeWorkerFiles(join(home, ".local", "share", "cms", "textlint"));

    expect(findTextlintDir({ XDG_DATA_HOME: "relative/path", HOME: home }, moduleDir)).toBe(
      join(home, ".local", "share", "cms", "textlint"),
    );
  });

  it("returns undefined when neither copy is complete", async () => {
    const moduleDir = join(dir, "dist");
    await mkdir(join(moduleDir, "textlint"), { recursive: true });
    await writeFile(join(moduleDir, "textlint", "textlint-worker.js"), "// no dictionary");

    expect(findTextlintDir({ HOME: join(dir, "home") }, moduleDir)).toBeUndefined();
  });
});

// A stand-in worker that reports what the in-worker fetch shim did with each
// URL, so the shim's restriction (ADR-081) is tested through the real
// worker-thread path rather than a copy of its logic.
const FAKE_FETCH_WORKER = `
self.addEventListener("message", async (event) => {
  const data = event.data;
  if (data.command !== "lint") return;
  const urls = [
    "/textlint/kuromoji-dict/kuromojin.dict",
    "kuromoji-dict/kuromojin.dict",
    "/textlint/nope.dict",
    "https://example.com/kuromojin.dict",
    "http://example.com/kuromojin.dict",
    "file:///etc/passwd",
    "data:text/plain,secret",
    "//example.com/kuromojin.dict",
    "/etc/passwd",
    "../outside.txt",
    "/textlint/../outside.txt",
    "/textlint/%2e%2e/outside.txt",
    "%2e%2e/outside.txt",
    "linked-outside.txt",
    "linked-dir/outside.txt",
    "linked-inside.txt",
  ];
  const results = [];
  for (const url of urls) {
    try {
      const response = await fetch(url);
      results.push(url + ":" + response.status + ":" + (response.status === 200 ? await response.text() : ""));
    } catch {
      results.push(url + ":rejected");
    }
  }
  self.postMessage({
    command: "lint:result",
    id: data.id,
    result: {
      messages: [{ line: 1, column: 1, ruleId: "fake/fetch", message: results.join("\\n") }],
    },
  });
});
`;

describe("the in-worker fetch shim", () => {
  it("serves only files inside the worker directory and refuses every other URL", async () => {
    const workerDir = join(dir, "worker");
    await mkdir(join(workerDir, "kuromoji-dict"), { recursive: true });
    await writeFile(join(workerDir, "kuromoji-dict", "kuromojin.dict"), "dictionary-bytes");
    await writeFile(join(dir, "outside.txt"), "outside-body-xyz");
    const workerFile = join(workerDir, "textlint-worker.js");
    await writeFile(workerFile, FAKE_FETCH_WORKER);

    const messages = await runTextlintWorkerFile(workerFile, { text: "文章です。", rules: {} });
    const reported = messages[0]?.message ?? "";

    expect(reported).toContain("/textlint/kuromoji-dict/kuromojin.dict:200:dictionary-bytes");
    expect(reported).toContain("kuromoji-dict/kuromojin.dict:200:dictionary-bytes");
    expect(reported).toContain("/textlint/nope.dict:404");
    for (const url of [
      "https://example.com/kuromojin.dict",
      "http://example.com/kuromojin.dict",
      "file:///etc/passwd",
      "data:text/plain,secret",
      "//example.com/kuromojin.dict",
      "/etc/passwd",
      "../outside.txt",
      "/textlint/../outside.txt",
      "/textlint/%2e%2e/outside.txt",
      "%2e%2e/outside.txt",
    ]) {
      expect(reported).toContain(url + ":rejected");
    }
    expect(reported).not.toContain("outside-body-xyz");
  });

  it("refuses symlinks inside the worker directory that point outside it", async () => {
    const workerDir = join(dir, "worker");
    await mkdir(workerDir, { recursive: true });
    await writeFile(join(dir, "outside.txt"), "outside-body-xyz");
    await writeFile(join(workerDir, "real-inside.txt"), "inside-body");
    // A lexical check passes all three links; only the realpath target
    // distinguishes the two pointing outside from the one staying inside.
    await symlink(join(dir, "outside.txt"), join(workerDir, "linked-outside.txt"));
    await symlink(dir, join(workerDir, "linked-dir"), "dir");
    await symlink(join(workerDir, "real-inside.txt"), join(workerDir, "linked-inside.txt"));
    const workerFile = join(workerDir, "textlint-worker.js");
    await writeFile(workerFile, FAKE_FETCH_WORKER);

    const messages = await runTextlintWorkerFile(workerFile, { text: "文章です。", rules: {} });
    const reported = messages[0]?.message ?? "";

    expect(reported).toContain("linked-outside.txt:rejected");
    expect(reported).toContain("linked-dir/outside.txt:rejected");
    expect(reported).toContain("linked-inside.txt:200:inside-body");
    // A missing file still takes the 404 path rather than a refusal.
    expect(reported).toContain("/textlint/nope.dict:404");
    expect(reported).not.toContain("outside-body-xyz");
  });
});

// A stand-in for the generated worker: records any merged config and echoes
// it back in the lint result, so the merge-config protocol (ADR-078) is
// observable without the real 1.3 MB bundle.
const FAKE_WORKER = `
globalThis.__merged = null;
self.addEventListener("message", (event) => {
  const data = event.data;
  if (data.command === "merge-config") {
    globalThis.__merged = data.textlintrc;
    // Mutating the received copy must not leak back to the host (clone check).
    data.textlintrc.rules.__mutatedByWorker = true;
  } else if (data.command === "lint") {
    if (data.text.includes("error")) {
      self.postMessage({
        command: "error",
        id: data.id,
        error: new Error("worker exploded", { cause: new Error("inner cause") }),
      });
      return;
    }
    if (data.text.includes("hang")) {
      // Synchronous infinite loop: only terminate() from the host can stop it.
      while (true) {}
    }
    self.postMessage({
      command: "lint:result",
      id: data.id,
      result: {
        messages: [
          { line: 2, column: 3, ruleId: "fake/rule", message: JSON.stringify(globalThis.__merged) },
        ],
      },
    });
  }
});
self.postMessage({ command: "init" });
`;

// A stand-in worker that reports the environment it can see, so the host's
// variables leaking into the worker thread is observable.
const FAKE_ENV_WORKER = `
self.addEventListener("message", (event) => {
  const data = event.data;
  if (data.command !== "lint") return;
  self.postMessage({
    command: "lint:result",
    id: data.id,
    result: {
      messages: [
        {
          line: 1,
          column: 1,
          ruleId: "fake/env",
          message: JSON.stringify({
            secret: process.env.CMS_TEST_SECRET ?? null,
            keys: Object.keys(process.env).sort(),
          }),
        },
      ],
    },
  });
});
`;

describe("running a worker file", () => {
  async function writeFakeWorker(): Promise<string> {
    const workerFile = join(dir, "textlint-worker.js");
    await writeFile(workerFile, FAKE_WORKER);
    return workerFile;
  }

  it("lints without merging when the synced rules are empty", async () => {
    const workerFile = await writeFakeWorker();

    const messages = await runTextlintWorkerFile(workerFile, { text: "文章です。", rules: {} });

    expect(messages).toEqual([{ line: 2, column: 3, ruleId: "fake/rule", message: "null" }]);
  });

  it("sends merge-config before linting when the synced rules are not empty", async () => {
    const workerFile = await writeFakeWorker();
    const rules = { "preset-ai-words-ja": false };

    const messages = await runTextlintWorkerFile(workerFile, { text: "文章です。", rules });

    expect(messages).toEqual([
      {
        line: 2,
        column: 3,
        ruleId: "fake/rule",
        message: JSON.stringify({ rules: { ...rules, __mutatedByWorker: true } }),
      },
    ]);
    // The worker mutated only its clone; the host's rules are untouched.
    expect(rules).toEqual({ "preset-ai-words-ja": false });
  });

  it("sends the allowed phrases even when no rule is overridden", async () => {
    const workerFile = await writeFakeWorker();

    const messages = await runTextlintWorkerFile(workerFile, {
      text: "文章です。",
      rules: {},
      allow: ["可もなく不可もなく"],
    });

    expect(messages[0]?.message).toContain("可もなく不可もなく");
  });

  it("fails with TEXTLINT_FAILED when the worker reports an error", async () => {
    const workerFile = await writeFakeWorker();

    await expect(
      runTextlintWorkerFile(workerFile, { text: "error の文章です。", rules: {} }),
    ).rejects.toMatchObject({ code: "TEXTLINT_FAILED" });
  });

  it("terminates a synchronously hung worker at the timeout and fails with TEXTLINT_FAILED", async () => {
    const workerFile = await writeFakeWorker();
    const startedAt = performance.now();

    await expect(
      runTextlintWorkerFile(workerFile, { text: "hang する文章です。", rules: {} }, 200),
    ).rejects.toMatchObject({ code: "TEXTLINT_FAILED" });
    // Reaching this assertion at all (and the test process exiting after
    // the suite) proves terminate() stopped the looped thread.
    expect(performance.now() - startedAt).toBeLessThan(4_000);
  }, 10_000);

  it("does not pass the host environment to the worker", async () => {
    const workerFile = join(dir, "textlint-worker.js");
    await writeFile(workerFile, FAKE_ENV_WORKER);
    const previous = process.env.CMS_TEST_SECRET;
    process.env.CMS_TEST_SECRET = "host-only-secret-value";
    try {
      const messages = await runTextlintWorkerFile(workerFile, { text: "文章です。", rules: {} });

      expect(messages).toEqual([
        {
          line: 1,
          column: 1,
          ruleId: "fake/env",
          message: JSON.stringify({ secret: null, keys: [] }),
        },
      ]);
      expect(messages[0]?.message ?? "").not.toContain("host-only-secret-value");
    } finally {
      if (previous === undefined) {
        delete process.env.CMS_TEST_SECRET;
      } else {
        process.env.CMS_TEST_SECRET = previous;
      }
    }
  });
});
