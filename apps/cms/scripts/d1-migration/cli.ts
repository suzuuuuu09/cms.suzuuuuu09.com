import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { readStoreMode } from "@/server/d1/database";
import { GitHubError } from "@/server/github/gateway";
import { createHttpGitHubGateway } from "@/server/github/http-gateway";
import { createCfDatabase, createCfExecutor } from "./cf-database";
import {
  checkRefs,
  importDrafts,
  type ManifestStore,
  MigrationError,
  type MigrationManifest,
  verifyMigration,
  writeBack,
} from "./migration";

const VALID_COMMANDS = [
  "import",
  "verify-import",
  "check-refs",
  "write-back",
  "verify-write-back",
] as const;

type Command = (typeof VALID_COMMANDS)[number];

const USAGE =
  "使い方: node apps/cms/scripts/d1-migration/run.mjs <import|verify-import|check-refs|write-back|verify-write-back> --database <D1のID> --repo <owner/name> --manifest <絶対パス>";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

function isCommand(value: string): value is Command {
  return (VALID_COMMANDS as readonly string[]).includes(value);
}

function failUsage(): never {
  console.error(USAGE);
  process.exit(2);
}

function parseRepo(raw: string): { owner: string; repo: string } {
  const parts = raw.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || /\s/.test(raw)) {
    failUsage();
  }
  return { owner: parts[0], repo: parts[1] };
}

function assertOutsideRepo(manifestPath: string): string {
  if (!isAbsolute(manifestPath)) {
    throw new MigrationError("--manifest には絶対パスを指定してください。");
  }

  const parentDir = dirname(manifestPath);
  if (!existsSync(parentDir)) {
    throw new MigrationError("--manifest の親フォルダが存在しません。");
  }

  const parentReal = realpathSync(parentDir);
  const repoReal = realpathSync(REPO_ROOT);
  const rel = relative(repoReal, parentReal);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new MigrationError("--manifest はリポジトリの外に置いてください。");
  }

  return parentReal;
}

function createFileManifestStore(manifestPath: string, parentReal: string): ManifestStore {
  return {
    async read(): Promise<unknown | null> {
      let text: string;
      try {
        text = readFileSync(manifestPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw new MigrationError("manifestファイルを読み取れませんでした。");
      }
      return JSON.parse(text) as unknown;
    },
    async write(manifest: MigrationManifest): Promise<void> {
      const tempPath = join(parentReal, `.manifest-${process.pid}-${randomUUID()}.tmp`);
      try {
        writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        renameSync(tempPath, manifestPath);
      } catch {
        try {
          rmSync(tempPath, { force: true });
        } catch {}
        throw new MigrationError("manifestファイルを書き込めませんでした。");
      }
    },
  };
}

function findCfBinary(): string {
  const pnpmDir = join(REPO_ROOT, "node_modules", ".pnpm");
  let entries: string[];
  try {
    entries = readdirSync(pnpmDir);
  } catch {
    throw new MigrationError("node_modules/.pnpm を読めませんでした。");
  }

  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith("cf@")) {
      continue;
    }
    const candidate = join(pnpmDir, entry, "node_modules", "cf", "bin", "cf");
    if (existsSync(candidate)) {
      matches.push(candidate);
    }
  }

  if (matches.length !== 1) {
    throw new MigrationError(
      `cf実行ファイルがちょうど1つ見つかりませんでした（${matches.length}件）。`,
    );
  }
  return matches[0]!;
}

function readGitHubToken(): Promise<string> {
  return new Promise((resolveToken, reject) => {
    execFile("gh", ["auth", "token"], { encoding: "utf8" }, (error, stdout) => {
      if (error) {
        reject(new MigrationError("GitHubトークンを取得できませんでした。"));
        return;
      }
      const token = stdout.trim();
      if (!token) {
        reject(new MigrationError("GitHubトークンが空でした。"));
        return;
      }
      resolveToken(token);
    });
  });
}

function formatError(error: unknown): string {
  if (error instanceof MigrationError) {
    return error.message;
  }
  if (error instanceof GitHubError) {
    return `${error.kind}: ${error.message}`;
  }
  if (error instanceof CmsApiHttpError) {
    if (error.cause instanceof MigrationError) {
      return error.cause.message;
    }
    return `${error.name}: ${error.code}`;
  }
  return error instanceof Error ? error.name : "Error";
}

function printCounts(
  label: string,
  counts: {
    drafts: number;
    closed: number;
    versions: number;
    totalBytes: number;
    maxBytes: number;
    oversized: number;
  },
) {
  console.log(
    `${label}: 下書き=${counts.drafts} 履歴=${counts.closed} 版=${counts.versions} 合計バイト=${counts.totalBytes} 最大バイト=${counts.maxBytes} 500KB超=${counts.oversized}`,
  );
}

async function main() {
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));

  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      strict: true,
      options: {
        database: { type: "string" },
        repo: { type: "string" },
        manifest: { type: "string" },
      },
    });
  } catch {
    failUsage();
  }

  const command = parsed.positionals[0];
  const databaseId = parsed.values.database;
  const repoRaw = parsed.values.repo;
  const manifestPath = parsed.values.manifest;

  if (
    parsed.positionals.length !== 1 ||
    !command ||
    !isCommand(command) ||
    !databaseId ||
    !repoRaw ||
    !manifestPath
  ) {
    failUsage();
  }

  const { owner, repo } = parseRepo(repoRaw);
  const parentReal = assertOutsideRepo(manifestPath);
  const cfPath = findCfBinary();
  const token = await readGitHubToken();

  const github = createHttpGitHubGateway({ owner, repo, token });
  const db = createCfDatabase(createCfExecutor(cfPath, databaseId));
  const manifest = createFileManifestStore(manifestPath, parentReal);
  const mode = await readStoreMode(db);

  console.log(`対象: リポジトリ=${repoRaw} データベース=${databaseId} mode=${mode}`);

  const deps = {
    github,
    db,
    manifest,
    databaseId,
    repository: repoRaw,
    onProgress(done: number, total: number) {
      console.log(`進捗: ${done}/${total}`);
    },
  };

  if (command === "import") {
    const result = await importDrafts(deps);
    printCounts("取り込み完了", result);
    console.log(`無視したref=${result.ignoredRefs}`);
    return;
  }

  if (command === "verify-import" || command === "verify-write-back") {
    const result = await verifyMigration(deps, {
      after: command === "verify-import" ? "import" : "write-back",
    });
    printCounts("GitHub", result.github);
    printCounts("D1", result.d1);
    console.log(
      `結果: ${result.matched ? "一致" : "不一致"} 不一致=${result.mismatched} 無視したref=${result.ignoredRefs}`,
    );
    if (!result.matched) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "check-refs") {
    const result = await checkRefs(deps);
    console.log(`結果: ${result.matched ? "一致" : "不一致"} 差分ref=${result.mismatched}`);
    if (!result.matched) {
      process.exitCode = 1;
    }
    return;
  }

  const result = await writeBack(deps);
  console.log(
    `書き戻し完了: 書いた版=${result.writtenVersions} 更新したライフサイクル=${result.updatedLifecycles} 変更なし=${result.unchangedLifecycles}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(formatError(error));
  process.exitCode = 1;
}
