import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ASSET_UPLOAD_BYTES } from "@cms/api-contract/assets";
import { CmsApiHttpError, type CmsSettings, DEFAULT_CMS_SETTINGS } from "@cms/api-contract/schemas";
import { type CmsApiHandlers, createCmsApiApp } from "@cms/api-contract/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createMockArticleHandlers } from "../../../apps/cms/src/server/mock/article-store";
import { FakeAssetBucket, fakeReserve, webpBytes } from "../../../apps/cms/tests/fake-asset-bucket";
import { login, logout } from "../src/auth";
import { type CliDeps, imageUploadNeedsBun, runCli } from "../src/cli";
import { authRequired } from "../src/errors";
import type { LintMessage, LintTextInput } from "../src/textlint";

const TOKEN = "secret-token";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cms-cli-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true });
});

/** The real API routes over the mock store, with every request arriving as the CLI. */
function setup(
  overrides: Partial<CliDeps> = {},
  handlers: CmsApiHandlers = createMockArticleHandlers(),
) {
  const app = createCmsApiApp({
    handlers,
    hooks: {
      authenticate: async (c, next) => {
        expect(c.req.header("cf-access-token")).toBe(TOKEN);
        c.set("principal", { actor: "cli", email: "owner@example.com", aud: "cli-aud" });
        await next();
      },
      enforceOrigin: (_c, next) => next(),
      requireActor: (allowed) => async (_c, next) => {
        if (!allowed.includes("cli")) {
          throw new CmsApiHttpError(403, "FORBIDDEN_FOR_CLI", "Not for the CLI.");
        }
        await next();
      },
    },
  });

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => app.fetch(new Request(input, init)));
  const readToken = vi.fn<CliDeps["readToken"]>(async () => TOKEN);

  async function cms(...argv: string[]) {
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(argv, {
      env: {},
      fetch: fetchMock,
      readToken,
      login: async () => {},
      logout: async () => {},
      readStdin: async () => new Uint8Array(),
      checkLocalTools: async () => [],
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
      ...overrides,
    });
    return { exitCode, stdout, stderr };
  }

  async function data(...argv: string[]) {
    const result = await cms(...argv, "--json");
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    return JSON.parse(result.stdout).data;
  }

  async function errorCode(...argv: string[]) {
    const result = await cms(...argv, "--json");
    expect(result.stdout).toBe("");
    return { exitCode: result.exitCode, code: JSON.parse(result.stderr).error.code };
  }

  return { cms, data, errorCode, fetchMock, readToken, app };
}

describe("editing articles", () => {
  it("creates a draft, finds it, and reads back the exact body", async () => {
    const { cms, data } = setup();
    const file = join(dir, "body.md");
    await writeFile(file, "## 見出し\r\n\r\n本文");

    const created = await data(
      "article",
      "create",
      "--type",
      "blog",
      "--slug",
      "cli-post",
      "--title",
      "CLIの記事",
      "--tag",
      "a",
      "--tag",
      "b",
      "--category",
      "tech",
      "--description",
      "説明",
      "--file",
      file,
    );

    expect(created).toMatchObject({
      id: "blog/cli-post.md",
      tags: ["a", "b"],
      status: "draft",
      updatedBy: "cli",
    });
    expect(created.frontmatterRaw).toContain("description: 説明\ncategory: tech\n");
    expect(created.frontmatterRaw).toContain("isPublish: false\n");

    expect(await data("article", "list", "--query", "CLIの")).toMatchObject([{ id: created.id }]);
    expect(await data("article", "list", "--query", "見出し")).toMatchObject([{ id: created.id }]);
    expect(await cms("article", "get", created.id, "--raw")).toEqual({
      exitCode: 0,
      stdout: "## 見出し\n\n本文",
      stderr: "",
    });
  });

  it("changes only the given fields", async () => {
    const { data } = setup();
    const created = await data(
      "article",
      "create",
      "--type",
      "blog",
      "--slug",
      "post",
      "--title",
      "題名",
      "--tag",
      "a",
      "--description",
      "説明",
    );

    const updated = await data(
      "article",
      "update",
      created.id,
      "--revision",
      created.revision,
      "--clear-tags",
      "--clear-description",
      "--category",
      "idea",
    );

    expect(updated).toMatchObject({ title: "題名", tags: [], body: created.body });
    expect(updated.frontmatterRaw).toBe(
      created.frontmatterRaw
        .replace("tags:\n  - a\n", "tags:\n")
        .replace("description: 説明\n", "description:\n")
        .replace("category:\n", "category: idea\n"),
    );
  });

  it("saves the body with the Web's CJK spacing applied", async () => {
    const input = new TextEncoder().encode("日本語API と `日本語API`");
    const { data } = setup({ readStdin: async () => input });
    const created = await data("article", "create", "--type", "blog", "--slug", "post");

    const updated = await data(
      "article",
      "update",
      created.id,
      "--revision",
      created.revision,
      "--stdin",
    );

    expect(updated.body).toBe("日本語 API と `日本語API`");
  });

  it("removes U+200B outside protected ranges on save", async () => {
    const input = new TextEncoder().encode("日本語\u200bAPI と `日本語\u200bAPI`");
    const { data } = setup({ readStdin: async () => input });
    const created = await data("article", "create", "--type", "blog", "--slug", "zwsp-post");

    const updated = await data(
      "article",
      "update",
      created.id,
      "--revision",
      created.revision,
      "--stdin",
    );

    expect(updated.body).toBe("日本語 API と `日本語\u200bAPI`");
  });

  it("refuses a stale revision", async () => {
    const { data, errorCode } = setup();
    const created = await data("article", "create", "--type", "blog", "--slug", "post");
    const update = ["article", "update", created.id, "--revision", created.revision, "--title"];
    await data(...update, "1");

    expect(await errorCode(...update, "2")).toEqual({ exitCode: 1, code: "REVISION_CONFLICT" });
  });

  it.each([
    ["an empty pipe", new Uint8Array(), "EMPTY_BODY"],
    ["text that is not UTF-8", new Uint8Array([0x93, 0xfa]), "INPUT_UNREADABLE"],
  ])("does not replace the body with %s", async (_name, input, code) => {
    const { errorCode, fetchMock } = setup({ readStdin: async () => input });

    const update = ["article", "update", "about.md", "--revision", "r", "--stdin"];
    expect(await errorCode(...update)).toEqual({ exitCode: 1, code });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a field the article's type does not have", async () => {
    const { errorCode } = setup();

    const update = ["article", "update", "about.md", "--revision", "r", "--clear-tags"];
    expect(await errorCode(...update)).toEqual({ exitCode: 1, code: "VALIDATION_ERROR" });
  });
});

describe("reading articles", () => {
  it("lists only articles with a draft in progress with --has-draft", async () => {
    const { data } = setup();
    const page = await data("article", "get", "about.md");
    expect(page.hasDraft).toBe(false);
    await data("article", "update", page.id, "--revision", page.revision, "--title", "編集中");

    const all = await data("article", "list", "--limit", "100");
    const drafts = await data("article", "list", "--limit", "100", "--has-draft");

    expect(drafts).toEqual(all.filter((item: { hasDraft: boolean }) => item.hasDraft));
    expect(drafts.length).toBeLessThan(all.length);
    expect(drafts.map((item: { id: string }) => item.id)).toContain(page.id);
  });

  it("fails instead of listing every article when the server ignores --has-draft", async () => {
    const handlers = createMockArticleHandlers();
    const { errorCode } = setup(
      {},
      {
        ...handlers,
        listArticles: (principal, query) =>
          handlers.listArticles(principal, { ...query, hasDraft: undefined }),
      },
    );

    expect(await errorCode("article", "list", "--has-draft")).toEqual({
      exitCode: 1,
      code: "FILTER_UNSUPPORTED",
    });
  });

  it("leaves out only the body with --meta-only", async () => {
    const { cms, data } = setup();
    const { body, ...metadata } = await data("article", "get", "about.md");

    expect(await data("article", "get", "about.md", "--meta-only")).toEqual(metadata);
    const { stdout } = await cms("article", "get", "about.md", "--meta-only");
    expect(stdout).toContain(`revision: ${metadata.revision}`);
    expect(stdout).not.toContain(body);
  });

  it("writes the exact body to a private file with --output", async () => {
    const { data } = setup();
    const { body, ...metadata } = await data("article", "get", "about.md");
    const output = join(dir, "body.md");

    expect(await data("article", "get", "about.md", "--output", output)).toEqual({
      ...metadata,
      output,
    });
    expect(await readFile(output, "utf8")).toBe(body);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  it("never overwrites a file with --output", async () => {
    const { errorCode } = setup();
    const output = join(dir, "body.md");
    await writeFile(output, "編集中の本文");

    expect(await errorCode("article", "get", "about.md", "--output", output)).toEqual({
      exitCode: 1,
      code: "OUTPUT_UNWRITABLE",
    });
    expect(await readFile(output, "utf8")).toBe("編集中の本文");
  });
});

describe("doctor", () => {
  const node = { name: "node", ok: true, detail: "24.11.0" };

  it("reports the local tools, the login and the settings", async () => {
    const { cms, data } = setup({ checkLocalTools: async () => [node] });

    expect(await data("doctor")).toMatchObject({
      ok: true,
      checks: [node, { name: "api", ok: true }, { name: "settings", ok: true }],
    });
    expect((await cms("doctor")).stdout).toContain("OK\tnode\t24.11.0\n");
  });

  it("reports a missing login together with the local tools, and still exits 0", async () => {
    const { data } = setup({
      checkLocalTools: async () => [node],
      readToken: async () => {
        throw authRequired();
      },
    });

    expect(await data("doctor")).toMatchObject({
      ok: false,
      checks: [node, { name: "api", ok: false, hint: expect.stringContaining("cms auth login") }],
    });
  });

  it("reports a bad CMS_API_URL together with the local tools", async () => {
    const { data, readToken } = setup({
      checkLocalTools: async () => [node],
      env: { CMS_API_URL: "http://localhost" },
    });

    expect(await data("doctor")).toMatchObject({
      ok: false,
      checks: [node, { name: "api", ok: false, detail: expect.stringContaining("CMS_API_URL") }],
    });
    expect(readToken).not.toHaveBeenCalled();
  });

  const image = { ...DEFAULT_CMS_SETTINGS.image, quality: 0 };
  it.each([
    ["an unknown setting", { ...DEFAULT_CMS_SETTINGS, future: {} }, "知らない設定"],
    [
      "an incompatible version",
      { ...DEFAULT_CMS_SETTINGS, schemaVersion: 2 },
      "cms article lint、cms image upload が使えません",
    ],
    ["an invalid image setting", { ...DEFAULT_CMS_SETTINGS, image }, "（cms image upload が使え"],
    ["a response without settings", undefined, "UNEXPECTED_RESPONSE"],
  ])("names what %s breaks", async (_name, settings, detail) => {
    const { data } = setup(
      {},
      {
        ...createMockArticleHandlers(),
        getSettings: async () => ({ revision: "newer", settings: settings as CmsSettings }),
      },
    );

    expect(await data("doctor")).toMatchObject({
      ok: false,
      checks: [
        { name: "api", ok: true },
        { name: "settings", ok: false, detail: expect.stringContaining(detail) },
      ],
    });
  });

  it("keeps the login result when only the settings request fails", async () => {
    const { data } = setup(
      {},
      {
        ...createMockArticleHandlers(),
        getSettings: async () => {
          throw new CmsApiHttpError(422, "INVALID_SETTINGS", "broken");
        },
      },
    );

    expect((await data("doctor")).checks).toMatchObject([
      { name: "api", ok: true },
      { name: "settings", ok: false, detail: "INVALID_SETTINGS: broken" },
    ]);
  });
});

describe("command line", () => {
  it.each([
    ["an unknown command", ["article", "publish"]],
    ["a misspelled option", ["article", "list", "--titel", "x"]],
    ["an extra argument", ["article", "get", "about.md", "x"]],
    ["a missing revision", ["article", "update", "about.md", "--title", "x"]],
    ["an update without changes", ["article", "update", "about.md", "--revision", "r"]],
    ["an empty value", ["article", "update", "about.md", "--revision", "r", "--title", ""]],
    [
      "setting and clearing",
      ["article", "update", "a", "--revision=r", "--emoji=x", "--clear-emoji"],
    ],
    ["two body sources", ["article", "create", "--type=blog", "--slug=x", "--file=x", "--stdin"]],
    ["--raw with --json", ["article", "get", "about.md", "--raw"]],
    ["--meta-only with --output", ["article", "get", "about.md", "--meta-only", "--output=x"]],
    ["doctor with an extra argument", ["doctor", "x"]],
    ["a page as a new article", ["article", "create", "--type", "page", "--slug", "x"]],
    ["a limit out of range", ["article", "list", "--limit", "101"]],
    ["a bad timeout", ["article", "list", "--timeout", "0"]],
    ["lint without a target", ["article", "lint"]],
    ["lint with both an id and --file", ["article", "lint", "about.md", "--file", "x.md"]],
    ["lint --main with --file", ["article", "lint", "--file", "x.md", "--main"]],
    ["lint with an extra argument", ["article", "lint", "about.md", "x"]],
    ["image upload without arguments", ["image", "upload"]],
    ["image upload without --article", ["image", "upload", "photo.png"]],
  ])("exits with 2 for %s, without connecting", async (_name, argv) => {
    const { errorCode, readToken } = setup();

    expect(await errorCode(...argv)).toEqual({ exitCode: 2, code: "USAGE_ERROR" });
    expect(readToken).not.toHaveBeenCalled();
  });

  it("shows help when invoked with no arguments, without connecting", async () => {
    const { cms, readToken } = setup();

    const result = await cms();
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toContain("Usage: cms");
    expect(readToken).not.toHaveBeenCalled();
  });

  it("does not send the token over plain HTTP", async () => {
    const { errorCode, readToken } = setup({ env: { CMS_API_URL: "http://cms.example.com" } });

    expect(await errorCode("article", "list")).toEqual({ exitCode: 2, code: "USAGE_ERROR" });
    expect(readToken).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown command with --help", ["article", "delete", "blog/a.md", "--help"]],
    ["an unknown command with --version", ["foo", "--version"]],
    ["an unknown command with -V", ["foo", "-V"]],
  ])("rejects %s with a usage error instead of succeeding", async (_name, argv) => {
    const { cms, readToken } = setup();

    const result = await cms(...argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("USAGE_ERROR");
    expect(readToken).not.toHaveBeenCalled();
  });

  it("does not enter JSON mode when --json is an option value", async () => {
    const { cms } = setup();

    const created = await cms(
      "article",
      "create",
      "--type",
      "blog",
      "--slug",
      "json-title",
      "--title=--json",
    );
    expect(created.exitCode).toBe(0);
    expect(created.stderr).toBe("");
    expect(created.stdout).toContain("id: blog/json-title.md");
    expect(created.stdout.startsWith("{")).toBe(false);

    // `--title --json` is ambiguous for parseArgs, so it is a usage error;
    // that error must be human output, not JSON selected by the value token.
    const ambiguous = await cms(
      "article",
      "create",
      "--type",
      "blog",
      "--slug",
      "post",
      "--title",
      "--json",
    );
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.stdout).toBe("");
    expect(ambiguous.stderr.startsWith("USAGE_ERROR:")).toBe(true);
  });

  it("does not enter JSON mode for --json after --", async () => {
    const { cms } = setup();

    const result = await cms("article", "get", "--", "--json");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^[A-Z_]+: /);
    expect(() => JSON.parse(result.stderr)).toThrow();
  });

  it("only accepts --json as a top-level token for an unknown command", async () => {
    const { cms } = setup();

    // `--json` after --title can only be that option's value here.
    const asValue = await cms("foo", "--title", "--json");
    expect(asValue.exitCode).toBe(2);
    expect(asValue.stdout).toBe("");
    expect(asValue.stderr.startsWith("USAGE_ERROR:")).toBe(true);

    const topLevel = await cms("foo", "--json");
    expect(topLevel.exitCode).toBe(2);
    expect(JSON.parse(topLevel.stderr).error.code).toBe("USAGE_ERROR");
  });
});

describe("image upload Bun restart decision", () => {
  it.each([
    ["--help", ["image", "upload", "--help"]],
    ["-h", ["image", "upload", "-h"]],
    ["no file", ["image", "upload", "--article", "blog/post.md"]],
    ["no --article", ["image", "upload", "photo.png"]],
    ["an extra argument", ["image", "upload", "a.png", "b.png", "--article", "blog/post.md"]],
    ["an unknown option", ["image", "upload", "photo.png", "--article", "blog/post.md", "--wat"]],
  ])("keeps %s on Node without Bun", (_name, argv) => {
    expect(imageUploadNeedsBun(argv, {}).needsBun).toBe(false);
  });

  it("restarts only a validated upload under Bun", () => {
    expect(
      imageUploadNeedsBun(["image", "upload", "photo.png", "--article", "blog/post.md"], {}),
    ).toEqual({ needsBun: true, json: false });
    expect(
      imageUploadNeedsBun(
        ["image", "upload", "photo.png", "--article", "blog/post.md", "--json"],
        {},
      ),
    ).toEqual({ needsBun: true, json: true });
    // `--json` as an option value is not JSON mode.
    expect(imageUploadNeedsBun(["image", "upload", "photo.png", "--article=--json"], {})).toEqual({
      needsBun: true,
      json: false,
    });
    expect(imageUploadNeedsBun(["article", "list"], {})).toEqual({
      needsBun: false,
      json: false,
    });
  });

  it("keeps an upload with a bad --timeout or CMS_API_URL on Node as a usage error", () => {
    const upload = ["image", "upload", "photo.png", "--article", "blog/post.md"];
    expect(imageUploadNeedsBun([...upload, "--timeout", "0"], {}).needsBun).toBe(false);
    expect(imageUploadNeedsBun(upload, { CMS_API_URL: "http://cms.example.com" }).needsBun).toBe(
      false,
    );
    expect(imageUploadNeedsBun(upload, { CMS_API_URL: "https://cms.example.com" }).needsBun).toBe(
      true,
    );
  });
});

describe("malformed successful responses", () => {
  it("reports a non-JSON list response as UNEXPECTED_RESPONSE", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(new Response("not json", { status: 200 }));

    expect(await errorCode("article", "list")).toEqual({
      exitCode: 1,
      code: "UNEXPECTED_RESPONSE",
    });
  });

  it.each([
    ["a non-array data field", { data: {}, meta: { total: 0, nextCursor: null } }],
    ["a null entry", { data: [null], meta: { total: 0, nextCursor: null } }],
    ["an entry without the listed fields", { data: [{}], meta: { total: 0, nextCursor: null } }],
    ["meta without total and nextCursor", { data: [], meta: {} }],
    ["a non-string nextCursor", { data: [], meta: { total: 0, nextCursor: 42 } }],
  ])("reports a list response with %s as UNEXPECTED_RESPONSE", async (_name, body) => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(Response.json(body));

    expect(await errorCode("article", "list")).toEqual({
      exitCode: 1,
      code: "UNEXPECTED_RESPONSE",
    });
  });

  it("reports a non-JSON article response as UNEXPECTED_RESPONSE", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(new Response("<html>not json</html>", { status: 200 }));

    expect(await errorCode("article", "get", "about.md")).toEqual({
      exitCode: 1,
      code: "UNEXPECTED_RESPONSE",
    });
  });

  it("reports a wrong-shaped article response as UNEXPECTED_RESPONSE", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(Response.json({ data: {} }));

    expect(await errorCode("article", "get", "about.md")).toEqual({
      exitCode: 1,
      code: "UNEXPECTED_RESPONSE",
    });
  });

  it("marks a create whose response is malformed as possibly saved", async () => {
    const { cms, fetchMock } = setup();
    fetchMock.mockResolvedValue(new Response("not json", { status: 200 }));

    const result = await cms("article", "create", "--type", "blog", "--slug", "post");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("UNEXPECTED_RESPONSE");
    expect(result.stderr).toContain("保存されたかどうか不明");
  });

  it("marks an update whose response has the wrong shape as possibly saved", async () => {
    const { cms, fetchMock } = setup();
    fetchMock.mockResolvedValue(Response.json({ data: {} }));

    const result = await cms("article", "update", "about.md", "--revision", "r", "--title", "x");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("UNEXPECTED_RESPONSE");
    expect(result.stderr).toContain("保存されたかどうか不明");
  });

  it("reports a non-JSON login status response as UNEXPECTED_RESPONSE", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(new Response("not json", { status: 200 }));

    expect(await errorCode("auth", "status")).toEqual({ exitCode: 1, code: "UNEXPECTED_RESPONSE" });
  });

  it("reports a non-JSON article fetch for lint as UNEXPECTED_RESPONSE", async () => {
    const { errorCode, fetchMock } = setup({ lintText: async () => [] });
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));

    expect(await errorCode("article", "lint", "about.md")).toEqual({
      exitCode: 1,
      code: "UNEXPECTED_RESPONSE",
    });
  });
});

describe("auth login timeout", () => {
  it("passes an abort signal that fires at --timeout to login", async () => {
    let seenSignal: AbortSignal | undefined;
    const { cms } = setup({
      login: (_origin, signal) =>
        new Promise<void>((_resolve, reject) => {
          seenSignal = signal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });

    const result = await cms("auth", "login", "--timeout", "0.01", "--json");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error.code).toBe("TIMEOUT");
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(true);
  });

  it("defaults auth login to a 300 second wait, with --timeout still winning when given", async () => {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    let seenSignal: AbortSignal | undefined;
    const { cms } = setup({
      login: async (_origin, signal) => {
        seenSignal = signal;
      },
    });

    try {
      const without = await cms("auth", "login");
      expect(without).toEqual({ exitCode: 0, stdout: "ログインしました。\n", stderr: "" });
      expect(timeouts).toEqual([300_000]);
      expect(seenSignal?.aborted).toBe(false);

      timeouts.length = 0;
      const explicit = await cms("auth", "login", "--timeout", "60");
      expect(explicit.exitCode).toBe(0);
      expect(timeouts).toEqual([60_000]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("escalates to SIGKILL when cloudflared ignores SIGTERM", async () => {
    const pidFile = join(dir, "cloudflared.pid");
    // A shell fake starts fast enough that its SIGTERM trap is installed
    // long before the 1s deadline below, even under parallel test load.
    await writeFile(
      join(dir, "cloudflared"),
      [
        "#!/bin/sh",
        "trap '' TERM",
        `printf '%s' "$$" > "$FAKE_CLOUDFLARED_PID_FILE"`,
        "while true; do sleep 1; done",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath ?? ""}`;
    process.env.FAKE_CLOUDFLARED_PID_FILE = pidFile;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let pid: number | undefined;
    try {
      const pending = login("https://cms-cli.example.com", AbortSignal.timeout(1000));
      // The fake writes its pid only after installing the SIGTERM handler,
      // so waiting for the file proves the deadline will exercise escalation.
      for (let attempt = 0; pid === undefined && attempt < 200; attempt++) {
        pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
        if (pid === undefined) {
          await wait(25);
        }
      }
      expect(pid).toBeDefined();
      await expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });

      let alive = true;
      for (let attempt = 0; alive && attempt < 120; attempt++) {
        try {
          process.kill(pid ?? 0, 0);
        } catch {
          alive = false;
        }
        if (alive) {
          await wait(50);
        }
      }
      expect(alive).toBe(false);
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      process.env.PATH = originalPath;
      delete process.env.FAKE_CLOUDFLARED_PID_FILE;
    }
  }, 15_000);

  it("fails login with TIMEOUT at once when the signal is already aborted", async () => {
    await expect(
      login("https://cms-cli.suzuuuuu09.com", AbortSignal.abort()),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});

describe("connection", () => {
  it("retries a read twice, reusing the token", async () => {
    const { data, fetchMock, readToken } = setup();
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    fetchMock.mockResolvedValueOnce(new Response("", { status: 503 }));

    expect(await data("article", "get", "about.md")).toMatchObject({ id: "about.md" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(readToken).toHaveBeenCalledTimes(1);
  });

  it("gives up a read after three attempts", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    expect(await errorCode("article", "list")).toEqual({ exitCode: 1, code: "NETWORK_ERROR" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never repeats a write, and says the result is unknown", async () => {
    const { cms, fetchMock } = setup();
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    const result = await cms("article", "create", "--type", "blog", "--slug", "post");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("保存されたかどうか不明");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops at the timeout", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );

    expect(await errorCode("article", "list", "--timeout", "0.01")).toEqual({
      exitCode: 1,
      code: "TIMEOUT",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks for a login without following Access's redirect", async () => {
    const { errorCode, fetchMock } = setup();
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://login.example.com" } }),
    );

    expect(await errorCode("article", "list")).toEqual({ exitCode: 1, code: "AUTH_REQUIRED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("does not connect without a stored login", async () => {
    const { errorCode, fetchMock } = setup({ readToken: () => Promise.reject(authRequired()) });

    expect(await errorCode("auth", "status")).toEqual({ exitCode: 1, code: "AUTH_REQUIRED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the token and the search words out of --debug", async () => {
    const { cms } = setup();

    const { stderr } = await cms("article", "list", "--query", "private-words", "--debug");
    expect(stderr).toMatch(/^debug: GET https:\/\/cms-cli\.suzuuuuu09\.com\/api\/articles 200 /);
    expect(stderr).not.toContain(TOKEN);
    expect(stderr).not.toContain("private-words");
  });
});

describe("uploading an image", () => {
  const ARTICLE_ID = "blog/phase0-hello-world.md";
  const NOW = 1_700_000_000_000;
  const EXPECTED_KEY = `assets/phase0-hello-world-${NOW}-0123abcd.webp`;

  function setupImageUpload(
    convertImage?: CliDeps["convertImage"],
    storedImage?: CmsSettings["image"],
  ) {
    const bucket = new FakeAssetBucket();
    const baseHandlers = createMockArticleHandlers({
      assetUpload: {
        bucket,
        reserveR2Write: fakeReserve().reserveR2Write,
        now: () => NOW,
        randomSuffix: () => "0123abcd",
      },
    });
    const handlers: CmsApiHandlers = storedImage
      ? {
          ...baseHandlers,
          getSettings: async () => ({
            revision: "test-settings",
            settings: { ...DEFAULT_CMS_SETTINGS, image: storedImage },
          }),
        }
      : baseHandlers;
    const received: CmsSettings["image"][] = [];
    const recordingConverter: NonNullable<CliDeps["convertImage"]> = async (_bytes, image) => {
      received.push(image);
      return { bytes: webpBytes("converted"), converted: true };
    };
    const ctx = setup({ convertImage: convertImage ?? recordingConverter }, handlers);
    const storedKeys = () => [...bucket.objects.keys()].filter((key) => key.startsWith("assets/"));
    return { ...ctx, bucket, received, storedKeys };
  }

  async function writeImage(name = "photo.png"): Promise<string> {
    const file = join(dir, name);
    await writeFile(file, "not really a png");
    return file;
  }

  it("uploads the converted image and prints its Markdown reference", async () => {
    const { cms, bucket, storedKeys } = setupImageUpload();
    const file = await writeImage();

    const result = await cms(
      "image",
      "upload",
      file,
      "--article",
      ARTICLE_ID,
      "--idempotency-key",
      "cli-upload-1",
    );

    expect(result).toEqual({
      exitCode: 0,
      stdout: `![[phase0-hello-world-${NOW}-0123abcd.webp]]\nkey: ${EXPECTED_KEY}\nidempotency-key: cli-upload-1\nconverted: yes\n`,
      stderr: "",
    });
    expect(storedKeys()).toEqual([EXPECTED_KEY]);
    expect(bucket.bodyText(EXPECTED_KEY)).toContain("converted");
  });

  it("converts with the stored image settings and reports the conversion", async () => {
    const storedImage: CmsSettings["image"] = {
      format: "webp",
      quality: 42,
      maxLongEdgePx: 800,
      allowLargerOutput: false,
    };
    const { data, received } = setupImageUpload(undefined, storedImage);
    const file = await writeImage();

    const uploaded = await data(
      "image",
      "upload",
      file,
      "--article",
      ARTICLE_ID,
      "--idempotency-key",
      "cli-upload-1",
    );

    expect(uploaded).toEqual({
      key: EXPECTED_KEY,
      markdown: `![[phase0-hello-world-${NOW}-0123abcd.webp]]`,
      articleId: ARTICLE_ID,
      idempotencyKey: "cli-upload-1",
      converted: true,
    });
    expect(received).toEqual([storedImage]);
  });

  it("ignores settings it does not know, in its own block and in others", async () => {
    const { data, fetchMock, received } = setupImageUpload();
    const file = await writeImage();
    const settings = {
      ...DEFAULT_CMS_SETTINGS,
      image: { ...DEFAULT_CMS_SETTINGS.image, future: 1 },
      textlint: "unreadable",
      future: {},
    };
    fetchMock.mockResolvedValueOnce(Response.json({ data: { settings } }));

    await data("image", "upload", file, "--article", ARTICLE_ID);

    expect(received).toEqual([DEFAULT_CMS_SETTINGS.image]);
  });

  it("returns the same key without storing again for the same idempotency key", async () => {
    const { data, storedKeys } = setupImageUpload();
    const file = await writeImage();
    const upload = [
      "image",
      "upload",
      file,
      "--article",
      ARTICLE_ID,
      "--idempotency-key",
      "cli-upload-1",
    ];

    const first = await data(...upload);
    const second = await data(...upload);

    expect(second.key).toBe(first.key);
    expect(storedKeys()).toEqual([EXPECTED_KEY]);
  });

  it("does not connect when the file cannot be read", async () => {
    const { errorCode, fetchMock } = setupImageUpload();

    expect(
      await errorCode("image", "upload", join(dir, "missing.png"), "--article", ARTICLE_ID),
    ).toEqual({ exitCode: 1, code: "INPUT_UNREADABLE" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops with BUN_REQUIRED without connecting when no converter is available", async () => {
    const { errorCode, fetchMock } = setup();
    const file = await writeImage();

    expect(await errorCode("image", "upload", file, "--article", ARTICLE_ID)).toEqual({
      exitCode: 1,
      code: "BUN_REQUIRED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not upload a conversion over the size limit", async () => {
    const oversized: NonNullable<CliDeps["convertImage"]> = async () => ({
      bytes: new Uint8Array(MAX_ASSET_UPLOAD_BYTES + 1),
      converted: true,
    });
    const { errorCode, fetchMock, storedKeys } = setupImageUpload(oversized);
    const file = await writeImage();

    expect(await errorCode("image", "upload", file, "--article", ARTICLE_ID)).toEqual({
      exitCode: 1,
      code: "PAYLOAD_TOO_LARGE",
    });
    // Only the settings read went out; nothing was uploaded.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storedKeys()).toEqual([]);
  });

  it("names the idempotency key when a successful upload answers without a key", async () => {
    const { cms, fetchMock, app } = setupImageUpload();
    const file = await writeImage();
    const passthrough: typeof fetch = async (input, init) => app.fetch(new Request(input, init));
    fetchMock.mockImplementationOnce(passthrough);
    fetchMock.mockResolvedValueOnce(Response.json({ data: {} }, { status: 201 }));

    const result = await cms("image", "upload", file, "--article", ARTICLE_ID);
    const key = /--idempotency-key (\S+)/.exec(result.stderr)?.[1];

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("UNEXPECTED_RESPONSE");
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses unreadable settings without converting", async () => {
    const { errorCode, fetchMock, received } = setupImageUpload();
    const file = await writeImage();
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));

    expect(await errorCode("image", "upload", file, "--article", ARTICLE_ID)).toEqual({
      exitCode: 1,
      code: "SETTINGS_UNSUPPORTED",
    });
    expect(received).toEqual([]);
  });

  it("names the idempotency key when the upload result is unknown", async () => {
    const { cms, fetchMock, app, storedKeys } = setupImageUpload();
    const file = await writeImage();
    const passthrough: typeof fetch = async (input, init) => app.fetch(new Request(input, init));
    fetchMock.mockImplementationOnce(passthrough);
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));

    const result = await cms(
      "image",
      "upload",
      file,
      "--article",
      ARTICLE_ID,
      "--idempotency-key",
      "cli-upload-1",
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("NETWORK_ERROR");
    expect(result.stderr).toContain("--idempotency-key cli-upload-1");
    expect(storedKeys()).toEqual([]);
  });
});

describe("linting an article", () => {
  function setupLint(
    messages: LintMessage[],
    rules: CmsSettings["textlint"]["rules"] = { "preset-ai-words-ja": false },
  ) {
    const calls: LintTextInput[] = [];
    const lintText: NonNullable<CliDeps["lintText"]> = async (input) => {
      calls.push(input);
      return messages;
    };
    const handlers: CmsApiHandlers = {
      ...createMockArticleHandlers(),
      getSettings: async () => ({
        revision: "test-settings",
        settings: { ...DEFAULT_CMS_SETTINGS, textlint: { rules } },
      }),
    };
    return { ...setup({ lintText }, handlers), calls };
  }

  it("lints the saved article, prints one line per message, and still exits 0", async () => {
    const messages: LintMessage[] = [
      {
        line: 1,
        column: 1,
        ruleId: "ai-words-ja/no-ai-words",
        message: '"壊れる" はAIが書いた文章で多用される表現です。',
      },
      {
        line: 1,
        column: 13,
        ruleId: "ja-technical-writing/ja-no-redundant-expression",
        message: "冗長な表現です。\n解説: https://example.com/rule",
      },
    ];
    const { cms, data, calls } = setupLint(messages);
    const file = join(dir, "body.md");
    await writeFile(file, "壊れる文章です。力を発揮することができる。\n");
    const created = await data(
      "article",
      "create",
      "--type",
      "blog",
      "--slug",
      "lint-post",
      "--file",
      file,
    );

    const result = await cms("article", "lint", created.id);
    expect(result).toEqual({
      exitCode: 0,
      stdout:
        '1:1 ai-words-ja/no-ai-words "壊れる" はAIが書いた文章で多用される表現です。\n' +
        "1:13 ja-technical-writing/ja-no-redundant-expression 冗長な表現です。 解説: https://example.com/rule\n",
      stderr: "",
    });
    expect(calls).toEqual([{ text: created.body, rules: { "preset-ai-words-ja": false } }]);
    expect(await data("article", "lint", created.id)).toEqual({ messages });
  });

  it("reports that there are no messages, in text and as JSON", async () => {
    const { cms, data } = setupLint([]);
    const file = join(dir, "body.md");
    await writeFile(file, "問題のない文章です。\n");

    expect(await cms("article", "lint", "--file", file)).toEqual({
      exitCode: 0,
      stdout: "指摘はありません\n",
      stderr: "",
    });
    expect(await data("article", "lint", "--file", file)).toEqual({ messages: [] });
  });

  it("lints a --file as written, fetching only the settings", async () => {
    const { cms, calls, fetchMock } = setupLint([]);
    const file = join(dir, "draft.md");
    await writeFile(file, "日本語APIです。\n");

    const result = await cms("article", "lint", "--file", file);

    expect(result.exitCode).toBe(0);
    // No CJK spacing is applied before linting, unlike a save.
    expect(calls[0]?.text).toBe("日本語APIです。\n");
    const urls = fetchMock.mock.calls.map(([input]) => new Request(input as RequestInfo).url);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0] ?? "").pathname).toBe("/api/settings");
  });

  it("lints the text a save would store with --formatted", async () => {
    const { data, calls } = setupLint([]);
    const file = join(dir, "draft.md");
    await writeFile(file, "日本語APIです。\r\n");

    await data("article", "lint", "--file", file, "--formatted");

    expect(calls[0]?.text).toBe("日本語 API です。\n");
    expect(await readFile(file, "utf8")).toBe("日本語APIです。\r\n");
  });

  it("ignores settings it does not know, in its own block and in others", async () => {
    const { data, calls, fetchMock } = setupLint([]);
    const file = join(dir, "body.md");
    await writeFile(file, "文章です。\n");
    const settings = {
      ...DEFAULT_CMS_SETTINGS,
      image: "unreadable",
      textlint: { rules: { "future-rule": false }, allow: ["語句"], future: 1 },
    };
    fetchMock.mockResolvedValueOnce(Response.json({ data: { settings } }));

    await data("article", "lint", "--file", file);

    expect(calls).toEqual([
      { text: "文章です。\n", rules: { "future-rule": false }, allow: ["語句"] },
    ]);
  });

  it("stops when the settings have an incompatible version", async () => {
    const { errorCode, calls, fetchMock } = setupLint([]);
    const file = join(dir, "body.md");
    await writeFile(file, "文章です。\n");
    const settings = { ...DEFAULT_CMS_SETTINGS, schemaVersion: 2 };
    fetchMock.mockResolvedValueOnce(Response.json({ data: { settings } }));

    expect(await errorCode("article", "lint", "--file", file)).toEqual({
      exitCode: 1,
      code: "SETTINGS_UNSUPPORTED",
    });
    expect(calls).toEqual([]);
  });

  it("passes empty rules through when the stored rules are empty", async () => {
    const { data, calls } = setupLint([], {});

    await data("article", "lint", "about.md");

    expect(calls[0]?.rules).toEqual({});
  });

  it("lints the draft by default and main with --main", async () => {
    const { data, calls, fetchMock } = setupLint([]);
    const draft = await data("article", "get", "about.md");
    const main = await data("article", "get", "about.md", "--main");
    fetchMock.mockClear();

    await data("article", "lint", "about.md");
    await data("article", "lint", "about.md", "--main");

    expect(calls.map((call) => call.text)).toEqual([draft.body, main.body]);
    const refs = fetchMock.mock.calls
      .map(([input]) => new URL(new Request(input as RequestInfo).url))
      .filter((url) => url.searchParams.has("ref"))
      .map((url) => url.searchParams.get("ref"));
    expect(refs).toEqual(["draft", "main"]);
  });

  it("stops with SETTINGS_UNSUPPORTED when the stored rules do not fit the schema", async () => {
    const calls: LintTextInput[] = [];
    const lintText: NonNullable<CliDeps["lintText"]> = async (input) => {
      calls.push(input);
      return [];
    };
    const handlers: CmsApiHandlers = {
      ...createMockArticleHandlers(),
      getSettings: async () => ({
        revision: "test-settings",
        settings: {
          ...DEFAULT_CMS_SETTINGS,
          textlint: { rules: "oops" },
        } as unknown as CmsSettings,
      }),
    };
    const { errorCode } = setup({ lintText }, handlers);
    const file = join(dir, "body.md");
    await writeFile(file, "文章です。\n");

    expect(await errorCode("article", "lint", "--file", file)).toEqual({
      exitCode: 1,
      code: "SETTINGS_UNSUPPORTED",
    });
    expect(calls).toEqual([]);
  });

  it("stops with TEXTLINT_UNAVAILABLE without connecting when no linter is wired", async () => {
    const { errorCode, fetchMock } = setup();

    expect(await errorCode("article", "lint", "about.md")).toEqual({
      exitCode: 1,
      code: "TEXTLINT_UNAVAILABLE",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("logout", () => {
  const origin = "https://cms-cli.example.com";
  const aud = "a".repeat(64);
  const signal = new AbortController().signal;

  it("removes this app's and team's logins and nothing else", async () => {
    const others = [
      `other.example.com-${aud}-token`,
      "cert.pem",
      "other.cloudflareaccess.com-org-token",
      `${aud}-token`,
      `cms-cli.example.com-x${aud}-token`,
      `cms-cli.example.com-${aud}-token.bak`,
    ];
    const own = [
      `cms-cli.example.com-${aud}-token`,
      `cms-cli.example.com-${aud}-token.url`,
      "team.cloudflareaccess.com-org-token",
    ];
    await Promise.all([...others, ...own].map((name) => writeFile(join(dir, name), "")));
    const location = "https://team.cloudflareaccess.com/cdn-cgi/access/login";

    const redirect = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    await logout(origin, redirect, signal, dir);

    expect((await readdir(dir)).sort()).toEqual(others.sort());
    // Following the redirect would hide the team host that names the token file.
    expect(redirect).toHaveBeenCalledWith(
      origin,
      expect.objectContaining({ method: "HEAD", redirect: "manual" }),
    );
  });

  it("succeeds when cloudflared has never stored anything", async () => {
    const location = "https://team.cloudflareaccess.com/cdn-cgi/access/login";
    const redirect = async () => new Response(null, { status: 302, headers: { location } });

    await expect(logout(origin, redirect, signal, join(dir, "missing"))).resolves.toBeUndefined();
  });

  it("fails without removing anything when the team is unknown", async () => {
    await writeFile(join(dir, `cms-cli.example.com-${aud}-token`), "");

    const noRedirect = async () => new Response("ok");
    await expect(logout(origin, noRedirect, signal, dir)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(await readdir(dir)).toHaveLength(1);
  });

  it.each([
    ["NETWORK_ERROR", signal],
    ["TIMEOUT", AbortSignal.abort()],
  ])("says the login is still stored after %s", async (code, requestSignal) => {
    await writeFile(join(dir, `cms-cli.example.com-${aud}-token`), "");

    const failing = () => Promise.reject(new TypeError("fetch failed"));
    await expect(logout(origin, failing, requestSignal, dir)).rejects.toMatchObject({
      code,
      hint: expect.stringContaining("ログイン情報は消していません"),
    });
    expect(await readdir(dir)).toHaveLength(1);
  });
});
