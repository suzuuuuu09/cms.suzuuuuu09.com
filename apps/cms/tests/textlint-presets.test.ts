import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TEXTLINT_INITIAL_RULES, TEXTLINT_PRESET_SUBRULES } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";

// The committed preset list (packages/api-contract/src/textlint/
// textlint-presets.json) is generated from the installed preset packages by
// scripts/generate-textlint-presets.mjs. This test fails when a preset
// dependency update changes its subrules without regenerating the list, so
// the settings schema cannot accept subrules the worker does not bundle.

const cmsRequire = createRequire(
  resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"),
);

function installedSubrules(presetKey: string): string[] {
  const loaded = cmsRequire(cmsRequire.resolve(`textlint-rule-${presetKey}`)) as {
    __esModule?: boolean;
    default?: { rules?: Record<string, unknown> };
    rules?: Record<string, unknown>;
  };
  const preset = loaded.__esModule ? loaded.default : loaded;
  if (!preset?.rules) {
    throw new Error(`textlint-rule-${presetKey} does not export rules`);
  }
  return Object.keys(preset.rules).sort();
}

describe("bundled textlint preset subrules", () => {
  it("matches the installed preset packages for every preset in the initial settings", () => {
    const presetKeys = Object.keys(TEXTLINT_INITIAL_RULES).filter((key) =>
      key.startsWith("preset-"),
    );

    expect(Object.keys(TEXTLINT_PRESET_SUBRULES).sort()).toEqual([...presetKeys].sort());
    for (const presetKey of presetKeys) {
      expect(TEXTLINT_PRESET_SUBRULES[presetKey], presetKey).toEqual(installedSubrules(presetKey));
    }
  });
});
