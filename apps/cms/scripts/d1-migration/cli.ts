import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readStoreMode } from "@/server/d1/database";
import { createHttpGitHubGateway } from "@/server/github/http-gateway";
import { createCfDatabase, createCfExecutor } from "./cf-database";
import {
  assertNotExisting,
  assertOutsideRepo,
  formatError,
  writeNewPrivateFile,
} from "./cli-guards";
import { exportDump } from "./export";
import {
  checkRefs,
  importDrafts,
  type ManifestStore,
  MigrationError,
  type MigrationManifest,
  verifyMigration,
  writeBack,
} from "./migration";
import { readDump, restoreDump } from "./restore";
import { readBackup, restoreBackup } from "./restore-backup";

const VALID_COMMANDS = [
  "import",
  "verify-import",
  "check-refs",
  "write-back",
  "verify-write-back",
] as const;

type Command = (typeof VALID_COMMANDS)[number];

const USAGE =
  "使い方: node apps/cms/scripts/d1-migration/run.mjs <import|verify-import|check-refs|write-back|verify-write-back> --database <D1のID> --repo <owner/name> --manifest <絶対パス>\n" +
  "        node apps/cms/scripts/d1-migration/run.mjs export --database <D1のID> --dump <新しいSQLファイルの絶対パス>\n" +
  "        node apps/cms/scripts/d1-migration/run.mjs restore --database <空のD1のID> --dump <書き出したSQLファイル>\n" +
  "        node apps/cms/scripts/d1-migration/run.mjs restore-backup --database <空のD1のID> --backup <バックアップのブランチを取り出したフォルダ> [--allow-partial]";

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

function assertNotProductionDatabase(databaseId: string) {
  const config = readFileSync(join(REPO_ROOT, "apps/cms/void.config.ts"), "utf8");
  if (config.toLowerCase().includes(databaseId.trim().toLowerCase())) {
    throw new MigrationError(
      "本番のCMSにつながっているデータベースには復元できません。何も変更していません。",
    );
  }
}

async function exportToFile(databaseId: string, requestedPath: string) {
  const parentReal = assertOutsideRepo(requestedPath, REPO_ROOT, "--dump");
  const dumpPath = join(parentReal, basename(requestedPath));
  assertNotExisting(dumpPath);

  const db = createCfDatabase(createCfExecutor(findCfBinary(), databaseId));
  console.log(`書き出し元: データベース=${databaseId}`);

  const schema = readFileSync(join(REPO_ROOT, "apps/cms/sql/d1-schema.sql"), "utf8");
  const { sql, summary } = await exportDump(db, schema);
  writeNewPrivateFile(dumpPath, sql);
  console.log(
    `書き出し完了（全件一致）: 版=${summary.versions} 下書き=${summary.drafts} jobs=${summary.jobs}`,
  );
}

async function restore(databaseId: string, dumpPath: string) {
  assertNotProductionDatabase(databaseId);

  let sql: string;
  try {
    sql = readFileSync(dumpPath, "utf8");
  } catch {
    throw new MigrationError("書き出したファイルを読み取れませんでした。");
  }

  const dump = readDump(sql);
  const db = createCfDatabase(createCfExecutor(findCfBinary(), databaseId));
  console.log(`復元先: データベース=${databaseId} mode=${await readStoreMode(db)}`);

  const result = await restoreDump(db, dump, (done, total) => {
    console.log(`進捗: ${done}/${total}`);
  });
  console.log(
    `復元完了（全件一致）: 版=${result.versions} 下書き=${result.drafts} jobs=${result.jobs}`,
  );
}

async function restoreFromBackup(databaseId: string, backupDir: string, allowPartial: boolean) {
  assertNotProductionDatabase(databaseId);

  const backup = readBackup(backupDir);
  const db = createCfDatabase(createCfExecutor(findCfBinary(), databaseId));
  console.log(`復元先: データベース=${databaseId} バックアップの日時=${backup.createdAt}`);

  const result = await restoreBackup(db, backup, { allowPartial }, (done, total) => {
    console.log(`進捗: ${done}/${total}`);
  });
  const label =
    backup.pending === 0
      ? "復元完了（全件一致）"
      : "一部だけ復元しました（バックアップにある分は一致）";
  console.log(
    `${label}: 下書き=${result.drafts} 版=${result.versions} バックアップに入っていなかった件数=${backup.pending}`,
  );
}

async function main() {
  process.on("SIGHUP", () => process.exit(129));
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
        dump: { type: "string" },
        backup: { type: "string" },
        "allow-partial": { type: "boolean" },
      },
    });
  } catch {
    failUsage();
  }

  const command = parsed.positionals[0];
  const databaseId = parsed.values.database;
  const repoRaw = parsed.values.repo;
  const manifestPath = parsed.values.manifest;
  const dumpPath = parsed.values.dump;
  const backupDir = parsed.values.backup;
  const allowPartial = parsed.values["allow-partial"] ?? false;

  if (command === "export" || command === "restore") {
    if (
      parsed.positionals.length !== 1 ||
      !databaseId ||
      !dumpPath ||
      repoRaw !== undefined ||
      manifestPath !== undefined ||
      backupDir !== undefined ||
      parsed.values["allow-partial"] !== undefined
    ) {
      failUsage();
    }
    await (command === "export" ? exportToFile : restore)(databaseId, dumpPath);
    return;
  }

  if (command === "restore-backup") {
    if (
      parsed.positionals.length !== 1 ||
      !databaseId ||
      !backupDir ||
      repoRaw !== undefined ||
      manifestPath !== undefined ||
      dumpPath !== undefined
    ) {
      failUsage();
    }
    await restoreFromBackup(databaseId, backupDir, allowPartial);
    return;
  }

  if (
    parsed.positionals.length !== 1 ||
    !command ||
    !isCommand(command) ||
    !databaseId ||
    !repoRaw ||
    !manifestPath ||
    dumpPath !== undefined ||
    backupDir !== undefined ||
    parsed.values["allow-partial"] !== undefined
  ) {
    failUsage();
  }

  const { owner, repo } = parseRepo(repoRaw);
  const parentReal = assertOutsideRepo(manifestPath, REPO_ROOT);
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
    onWait(seconds: number) {
      console.log(`GitHubの制限または障害のため、${seconds}秒待ってからやり直します。`);
    },
    onTargetUnchecked() {
      console.log(
        "注意: 一覧のファイルがないため、対象を確かめていません。上のリポジトリとデータベースが正しいか確かめてください。",
      );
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
