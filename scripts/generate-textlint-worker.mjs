import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cmsDir = join(repoRoot, "apps/cms");

const outputArg = process.argv[2];
if (outputArg === undefined || outputArg === "") {
  console.error("usage: node scripts/generate-textlint-worker.mjs <output-dir>");
  process.exit(2);
}
const outputDir = resolve(process.cwd(), outputArg);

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
        resolve(cmsDir, "../../packages/api-contract/src/textlint/textlintrc.json"),
        "--output-dir",
        // The compiler resolves --output-dir against --cwd with path.join
        // semantics, so it must be passed relative to apps/cms even when the
        // output lives outside it (the CLI's dist/).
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

  const dictFile = readdirSync(outputDir).find((name) => /^kuromojin\..+\.dict$/.test(name));
  if (dictFile === undefined) {
    throw new Error("Generating the textlint worker produced no kuromoji dictionary.");
  }

  console.log(`textlint worker: ${workerFile}`);
  console.log(`kuromoji dictionary: ${join(outputDir, dictFile)}`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
