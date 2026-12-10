#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Regenerates packages/api-contract/src/textlint/textlint-presets.json from
// the installed preset packages. The settings schema (ADR-073) only accepts
// preset subrules listed there, so the list must follow the lockfile: when a
// preset dependency changes its rules, rerun this script, run
// `pnpm exec vp fmt` on the output (JSON.stringify layout differs from the
// formatter's), and commit the result. apps/cms/tests/textlint-presets.test.ts
// fails when the committed list drifts from the installed presets.

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEXTLINTRC_FILE = resolve(ROOT_DIR, "packages/api-contract/src/textlint/textlintrc.json");
const OUTPUT_FILE = resolve(ROOT_DIR, "packages/api-contract/src/textlint/textlint-presets.json");
const CMS_PACKAGE_FILE = resolve(ROOT_DIR, "apps/cms/package.json");

// The preset packages are devDependencies of apps/cms, not of the root, so
// resolution starts from the cms package (pnpm's strict node_modules would
// not find them from here).
const cmsRequire = createRequire(CMS_PACKAGE_FILE);

function presetSubrules(presetKey) {
  const packageName = `textlint-rule-${presetKey}`;
  const entryFile = cmsRequire.resolve(packageName);
  const loaded = cmsRequire(entryFile);
  // Presets ship in both shapes: plain CommonJS (exporting { rules }) and
  // __esModule CommonJS (exporting { default: { rules } }), the same split
  // the script-compiler patch unwraps in the generated worker.
  const preset = loaded && loaded.__esModule ? loaded.default : loaded;
  const rules = preset?.rules;
  if (!rules || typeof rules !== "object") {
    throw new Error(`${packageName} does not export a rules object; cannot list its subrules.`);
  }
  return Object.keys(rules).sort();
}

const textlintrc = JSON.parse(readFileSync(TEXTLINTRC_FILE, "utf8"));
const presets = {};
for (const key of Object.keys(textlintrc.rules ?? {})) {
  if (!key.startsWith("preset-")) {
    continue;
  }
  presets[key] = presetSubrules(key);
}

writeFileSync(OUTPUT_FILE, `${JSON.stringify(presets, null, 2)}\n`);
console.log(`Wrote ${Object.keys(presets).length} presets to ${OUTPUT_FILE}`);
