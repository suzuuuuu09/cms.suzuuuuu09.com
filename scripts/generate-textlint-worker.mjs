import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Generates the textlint worker and copies the kuromoji dictionary into the
// given output directory (ADR-078 for the Web, ADR-081 for the CLI). Both
// builds run this script with the same arguments so the generated worker
// cannot drift between Web and CLI: the compiler resolves --output-dir
// against --cwd with path.join semantics, so it must be passed relative to
// apps/cms even when the output lives outside it (the CLI's dist/).
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cmsDir = join(repoRoot, "apps/cms");

const outputArg = process.argv[2];
if (outputArg === undefined || outputArg === "") {
  console.error("usage: node scripts/generate-textlint-worker.mjs <output-dir>");
  process.exit(2);
}
const outputDir = resolve(process.cwd(), outputArg);

// This script recursively deletes its output dir before generating, so it
// refuses anything but the two generated outputs it owns. The current
// callers pass exactly these paths, but a mistaken "." or "/" must never
// turn that deletion on the whole tree.
const ALLOWED_OUTPUT_DIRS = [
  resolve(cmsDir, "public/textlint"),
  resolve(repoRoot, "packages/cli/dist/textlint"),
];
if (!ALLOWED_OUTPUT_DIRS.includes(outputDir)) {
  console.error(
    `Refusing to generate into ${outputDir}: only ${ALLOWED_OUTPUT_DIRS.join(" and ")} are allowed.`,
  );
  process.exit(2);
}

const workerFile = join(outputDir, "textlint-worker.js");
const dictDir = join(outputDir, "kuromoji-dict");
const dictFile = join(dictDir, "kuromojin.dict");

// kuromojin is not a direct dependency; it arrives via
// textlint-rule-ja-no-abusage. Resolve through that package, following the
// pnpm symlink first (the facade in apps/cms/node_modules cannot see
// kuromojin). The dictionary is the single kuromojin.dict file shipped in
// kuromojin's dict/ directory (kuromojin 3.x format, selected by the .dict
// suffix in its loader), copied from the lockfile-pinned package instead of
// being fetched at runtime (the pnpm patch points KUROMOJIN_DIC_PATH at
// /textlint/kuromoji-dict/kuromojin.dict).
function kuromojiDictSource() {
  const abusagePackage = realpathSync(
    resolve(cmsDir, "node_modules/textlint-rule-ja-no-abusage/package.json"),
  );
  const kuromojinMain = createRequire(abusagePackage).resolve("kuromojin");
  return resolve(dirname(dirname(kuromojinMain)), "dict/kuromojin.dict");
}

function main() {
  const compilerBin = resolve(cmsDir, "node_modules/@textlint/script-compiler/bin/cmd.js");
  if (!existsSync(compilerBin)) {
    throw new Error(`script-compiler not found at ${compilerBin}; run \`pnpm install\` first.`);
  }

  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });

  try {
    execFileSync(
      process.execPath,
      [
        compilerBin,
        "--cwd",
        cmsDir,
        "--textlintrc",
        // The initial settings live in @cms/api-contract so the shared
        // settings schema and this worker generation read the same file.
        resolve(cmsDir, "../../packages/api-contract/src/textlint/textlintrc.json"),
        "--output-dir",
        relative(cmsDir, outputDir),
        // apps/cms/package.json has no homepage/version, which the
        // compiler requires as metadata (see its cli.js validation).
        "--metadataName",
        "@cms/web",
        "--metadataNamespace",
        "https://cms.suzuuuuu09.com",
        "--metadataHomepage",
        "https://cms.suzuuuuu09.com",
        "--metadataVersion",
        "0.0.0",
      ],
      { cwd: cmsDir, stdio: "inherit" },
    );
  } catch (error) {
    throw new Error("Generating the textlint worker failed.", { cause: error });
  }

  if (!existsSync(workerFile)) {
    throw new Error("Generating the textlint worker produced no output.");
  }

  let source;
  let sourceSize;
  try {
    source = kuromojiDictSource();
    sourceSize = statSync(source).size;
  } catch (error) {
    throw new Error("Locating the kuromoji dictionary in node_modules failed.", { cause: error });
  }
  mkdirSync(dictDir, { recursive: true });
  copyFileSync(source, dictFile);
  if (!existsSync(dictFile) || statSync(dictFile).size !== sourceSize) {
    throw new Error("Copying the kuromoji dictionary produced no usable output.");
  }

  console.log(`textlint worker: ${workerFile}`);
  console.log(`kuromoji dictionary: ${dictFile} (${sourceSize} bytes)`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
