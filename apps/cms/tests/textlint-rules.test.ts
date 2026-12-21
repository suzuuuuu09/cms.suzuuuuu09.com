import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { TextlintKernel } from "@textlint/kernel";
import { moduleInterop } from "@textlint/module-interop";
import { describe, expect, it } from "vite-plus/test";

// Runs the two rules added in ADR-106 with the committed dictionary. The other
// rules need the generated worker, so they are left out here.
const cmsRequire = createRequire(new URL("../package.json", import.meta.url));
const dictionary = readFileSync(
  new URL("../../../packages/api-contract/src/textlint/prh.yml", import.meta.url),
  "utf8",
);

async function lint(text: string): Promise<string[]> {
  const result = await new TextlintKernel().lintText(text, {
    ext: ".md",
    plugins: [
      {
        pluginId: "markdown",
        plugin: moduleInterop(cmsRequire("@textlint/textlint-plugin-markdown")),
      },
    ],
    rules: [
      {
        ruleId: "ja-no-space-between-full-width",
        rule: moduleInterop(cmsRequire("textlint-rule-ja-no-space-between-full-width")),
      },
      {
        ruleId: "prh",
        rule: moduleInterop(cmsRequire("textlint-rule-prh")),
        options: { ruleContents: [dictionary] },
      },
    ],
  });
  return result.messages.map(
    ({ ruleId, message, line, column }) => `${line}:${column} ${ruleId} ${message}`,
  );
}

describe("spaces between full-width characters", () => {
  it("warns about a space between Japanese words but not inside a katakana compound", async () => {
    const messages = await lint("ピンを クリックします。\n\nデータ ベースを使います。");

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("1:4 ja-no-space-between-full-width");
  });
});

describe("spelling dictionary", () => {
  it.each([
    ["githubを使う", "github => GitHub"],
    ["MacOSを使う", "MacOS => macOS"],
    ["Mac Bookを使う", "Mac Book => MacBook"],
    ["nextjsを使う", "nextjs => Next.js"],
    ["VSCodeを使う", "VSCode => VS Code"],
    ["TailwindCSSを使う", "TailwindCSS => Tailwind CSS"],
    ["Mediapipeを使う", "Mediapipe => MediaPipe"],
    ["I use github.", "github => GitHub"],
  ])("warns about %j", async (text, expected) => {
    const messages = await lint(text);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`prh ${expected}`);
  });

  it.each([
    "GitHub、macOS、MacBook、Next.js、VS Code、Tailwind CSS、MediaPipeを使う",
    "https://github.com/owner/repo を見る",
    "https://github.com/ownerを見る",
    "github.com/owner と github.com を見る",
    "[github](https://github.com/owner)を見る",
    "![github](/assets/github.png)",
    "`github` を使う",
    "```sh\ngithub\n```",
    "@astrojs/rss と astro-icon と #react を使う",
  ])("does not warn about %j", async (text) => {
    expect(await lint(text)).toEqual([]);
  });
});
