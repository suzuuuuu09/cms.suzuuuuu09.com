import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { type CliDeps, runCli } from "../src/cli";

const TOPICS = ["authentication", "article", "image", "error-handling", "agent-safety"] as const;

function setup(overrides: Partial<CliDeps> = {}) {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    throw new Error("docs must not use the network");
  });
  const readToken = vi.fn<CliDeps["readToken"]>(async () => {
    throw new Error("docs must not read a token");
  });
  const login = vi.fn<CliDeps["login"]>(async () => {});
  const logout = vi.fn<CliDeps["logout"]>(async () => {});

  async function cms(...argv: string[]) {
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(argv, {
      env: {},
      fetch: fetchMock,
      readToken,
      login,
      logout,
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

  function expectNoConnection() {
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readToken).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  }

  return { cms, data, expectNoConnection };
}

describe("bundled docs", () => {
  it("lists every topic without connecting", async () => {
    const { cms, data, expectNoConnection } = setup();

    const listed = await data("docs", "list");
    expect(listed).toEqual(
      TOPICS.map((topic) => ({
        topic,
        title: expect.any(String),
        description: expect.any(String),
      })),
    );
    for (const { title, description } of listed as { title: string; description: string }[]) {
      expect(title.trim()).not.toBe("");
      expect(description.trim()).not.toBe("");
    }

    const human = await cms("docs", "list");
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe("");
    for (const { topic, description } of listed as { topic: string; description: string }[]) {
      expect(human.stdout).toContain(`${topic}\t${description}`);
    }
    expectNoConnection();
  });

  it("does not care about CMS_API_URL, like --help", async () => {
    const { cms, expectNoConnection } = setup({
      env: { CMS_API_URL: "http://cms.example.com" },
    });

    const result = await cms("docs", "list");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("article");
    expectNoConnection();
  });

  it("shows a topic body, in text and as JSON", async () => {
    const { cms, data, expectNoConnection } = setup();

    const human = await cms("docs", "show", "article");
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("# Articles");
    expect(human.stdout).toContain("REVISION_CONFLICT");
    expect(human.stdout).toContain("--revision");

    const shown = await data("docs", "show", "article");
    expect(Object.keys(shown).sort()).toEqual(["body", "title", "topic"]);
    expect(shown).toMatchObject({ topic: "article", title: "Articles" });
    expect(shown.body).toContain("cms article get");

    expectNoConnection();
  });

  it("embeds every Markdown file under docs/", async () => {
    const { data, expectNoConnection } = setup();

    for (const topic of TOPICS) {
      const file = await readFile(join(import.meta.dirname, "../docs", `${topic}.md`), "utf8");
      expect(file.trim()).not.toBe("");
      const shown = await data("docs", "show", topic);
      expect(shown.topic).toBe(topic);
      // The embedded body is the file on disk minus its frontmatter, so
      // docs.ts cannot go stale silently.
      expect(file.replace(/^---\n[\s\S]*?\n---\n/, "")).not.toBe(file);
      expect(shown.body).toBe(file.replace(/^---\n[\s\S]*?\n---\n/, ""));
    }

    expectNoConnection();
  });

  it("exits with 2 and names the available topics for an unknown topic", async () => {
    const { cms, expectNoConnection } = setup();

    const human = await cms("docs", "show", "nope");
    expect(human.exitCode).toBe(2);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("未知の topic です: nope");
    for (const topic of TOPICS) {
      expect(human.stderr).toContain(topic);
    }

    const json = await cms("docs", "show", "nope", "--json");
    expect(json.exitCode).toBe(2);
    const error = JSON.parse(json.stderr).error;
    expect(error.code).toBe("USAGE_ERROR");
    expect(error.hint).toContain("cms --help");
    expect(error.hint).toContain("cms docs list");
    for (const topic of TOPICS) {
      expect(error.message).toContain(topic);
    }

    expectNoConnection();
  });

  it("exits with 2 when the topic is missing", async () => {
    const { cms, expectNoConnection } = setup();

    const result = await cms("docs", "show");
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("利用可能な topic:");
    expectNoConnection();
  });

  it("puts the docs commands in the top-level help and links each command to its topic", async () => {
    const { cms, expectNoConnection } = setup();

    const top = await cms("--help");
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain("See cms docs list for detailed usage and guidance for agents.");
    expect(top.stdout).toContain("cms docs list");
    expect(top.stdout).toContain("cms docs show <topic>");
    expect(top.stdout).toContain("cms article lint <id>");
    expect(top.stdout).toContain("--version");

    expect((await cms("docs", "list", "--help")).stdout).toContain("Usage: cms docs list");
    expect((await cms("docs", "show", "--help")).stdout).toContain("Usage: cms docs show <topic>");

    const links: [string[], string][] = [
      [["article", "list"], "article"],
      [["article", "get"], "article"],
      [["article", "create"], "article"],
      [["article", "update"], "article"],
      [["article", "lint"], "article"],
      [["image", "upload"], "image"],
      [["doctor"], "error-handling"],
      [["auth", "login"], "authentication"],
      [["auth", "status"], "authentication"],
      [["auth", "logout"], "authentication"],
    ];
    for (const [argv, topic] of links) {
      const help = await cms(...argv, "--help");
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain(`Details: cms docs show ${topic}`);
    }

    expectNoConnection();
  });

  it("prints the version and a docs pointer, in text and as JSON, without connecting", async () => {
    const { cms, expectNoConnection } = setup({
      env: { CMS_API_URL: "http://cms.example.com" },
    });

    const expected = "cms 0.1.0\nDocs: cms docs list / cms docs show <topic>\n";
    expect(await cms("--version")).toEqual({ exitCode: 0, stdout: expected, stderr: "" });
    expect(await cms("-V")).toEqual({ exitCode: 0, stdout: expected, stderr: "" });

    const json = await cms("--version", "--json");
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({ data: { version: "0.1.0" } });

    expectNoConnection();
  });
});
