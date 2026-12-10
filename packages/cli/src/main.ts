#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { buffer } from "node:stream/consumers";
import { login, logout, readAccessToken } from "./auth";
import { createBunImageConverter } from "./bun-image";
import { runCli } from "./cli";
import { createTextlintLinter } from "./textlint";

const argv = process.argv.slice(2);
const runningUnderBun = (globalThis as { Bun?: unknown }).Bun !== undefined;
const isImageUpload = argv[0] === "image" && argv[1] === "upload";

// Only `image upload` needs Bun (ADR-077); the rest of the CLI stays on Node.
if (!runningUnderBun && isImageUpload) {
  const result = spawnSync("bun", [process.argv[1] ?? "", ...argv], { stdio: "inherit" });
  if (result.error) {
    const message = "画像の変換には Bun が必要です。";
    const hint = "Bun をインストールするか、`bun` で CLI を実行してください。";
    if (argv.includes("--json")) {
      process.stderr.write(
        `${JSON.stringify({
          error: { code: "BUN_REQUIRED", message, hint, details: undefined },
        })}\n`,
      );
    } else {
      process.stderr.write(`BUN_REQUIRED: ${message}\n${hint}\n`);
    }
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
} else {
  // Not process.exit(), which can cut off output that is still going into a pipe.
  process.exitCode = await runCli(argv, {
    env: process.env,
    fetch,
    readToken: readAccessToken,
    login,
    logout,
    readStdin: () => buffer(process.stdin),
    // Resolved lazily per lint call, so other commands start fine without
    // the generated worker files (ADR-081).
    lintText: createTextlintLinter(process.env),
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...(runningUnderBun ? { convertImage: createBunImageConverter() } : {}),
  });
}
