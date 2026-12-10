import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createLocalFetch, findTextlintDir, runTextlintWorkerFile } from "../src/textlint";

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

describe("the worker fetch shim", () => {
  it("serves files from the worker directory by same-origin and relative paths", async () => {
    const workerDir = join(dir, "textlint");
    await writeWorkerFiles(workerDir);
    const fetchLocal = createLocalFetch(workerDir);

    for (const url of [
      "/textlint/kuromoji-dict/kuromojin.dict",
      "kuromoji-dict/kuromojin.dict",
      "./kuromoji-dict/kuromojin.dict",
    ]) {
      const response = await fetchLocal(url);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("dictionary-bytes");
    }
  });

  it.each([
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
  ])("refuses %s", async (url) => {
    const workerDir = join(dir, "textlint");
    await writeWorkerFiles(workerDir);
    await writeFile(join(dir, "outside.txt"), "secret");

    await expect(createLocalFetch(workerDir)(url)).rejects.toThrow();
  });

  it("answers 404 for a missing file inside the directory", async () => {
    const workerDir = join(dir, "textlint");
    await writeWorkerFiles(workerDir);

    const response = await createLocalFetch(workerDir)("/textlint/nope.dict");
    expect(response.status).toBe(404);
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
  } else if (data.command === "lint") {
    if (data.text.includes("error")) {
      self.postMessage({
        command: "error",
        id: data.id,
        error: new Error("worker exploded", { cause: new Error("inner cause") }),
      });
      return;
    }
    if (data.text.includes("hang")) return;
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
      { line: 2, column: 3, ruleId: "fake/rule", message: JSON.stringify({ rules }) },
    ]);
  });

  it("fails with TEXTLINT_FAILED when the worker reports an error", async () => {
    const workerFile = await writeFakeWorker();

    await expect(
      runTextlintWorkerFile(workerFile, { text: "error の文章です。", rules: {} }),
    ).rejects.toMatchObject({ code: "TEXTLINT_FAILED" });
  });

  it("fails with TEXTLINT_FAILED when the worker never answers", async () => {
    const workerFile = await writeFakeWorker();

    await expect(
      runTextlintWorkerFile(workerFile, { text: "hang する文章です。", rules: {} }, 100),
    ).rejects.toMatchObject({ code: "TEXTLINT_FAILED" });
  });
});
