import { createRequire } from "node:module";
import { textlintConfigOverride } from "@cms/api-contract/schemas";
import { TextlintKernel } from "@textlint/kernel";
import { moduleInterop } from "@textlint/module-interop";
import { describe, expect, it } from "vite-plus/test";

const cmsRequire = createRequire(new URL("../package.json", import.meta.url));
const japanesePreset = moduleInterop(cmsRequire("textlint-rule-preset-japanese"));

async function warnedColumns(text: string, allow: string[]): Promise<number[]> {
  const result = await new TextlintKernel().lintText(text, {
    ext: ".md",
    plugins: [
      {
        pluginId: "markdown",
        plugin: moduleInterop(cmsRequire("@textlint/textlint-plugin-markdown")),
      },
    ],
    rules: [{ ruleId: "no-doubled-joshi", rule: japanesePreset.rules["no-doubled-joshi"] }],
    filterRules: [
      {
        ruleId: "allowlist",
        rule: moduleInterop(cmsRequire("textlint-filter-rule-allowlist")),
        options: textlintConfigOverride({ rules: {}, allow })?.filters?.allowlist,
      },
    ],
  });
  return result.messages.map(({ column }) => column);
}

describe("allowed phrases", () => {
  it("does not warn inside an allowed phrase", async () => {
    expect(await warnedColumns("可もなく不可もなくでした。", ["可もなく不可もなく"])).toEqual([]);
    expect(await warnedColumns("可もなく不可もなくでした。", [])).toEqual([7]);
  });

  it("still warns about other repeated も, even in the same article", async () => {
    expect(
      await warnedColumns("彼も犬も来た。可もなく不可もなくでした。", ["可もなく不可もなく"]),
    ).toEqual([4]);
  });

  it("keeps leaving out wiki links once phrases are added", async () => {
    expect(await warnedColumns("[[彼も犬も来た]]", ["可もなく不可もなく"])).toEqual([]);
  });
});
