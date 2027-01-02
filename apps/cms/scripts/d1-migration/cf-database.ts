import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type {
  DraftsDatabase,
  DraftsPreparedStatement,
  DraftsQueryResult,
} from "@/server/d1/database";
import { MigrationError } from "./migration";

const MAX_BUFFER_BYTES = 256 * 1024 * 1024;

export interface CfStatement {
  sql: string;
  params?: string[];
}

export type CfExecute = (statements: CfStatement[]) => Promise<unknown>;

const cfResultSchema = z.object({
  results: z.array(z.unknown()),
  success: z.boolean(),
  meta: z.object({ changes: z.number() }),
});

const cfResponseSchema = z.array(cfResultSchema);

const activeTempDirs = new Set<string>();
let cleanupRegistered = false;

function registerExitCleanup() {
  if (cleanupRegistered) {
    return;
  }
  cleanupRegistered = true;
  process.on("exit", () => {
    for (const dir of activeTempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    activeTempDirs.clear();
  });
}

function assertStringParams(values: unknown[]): string[] {
  for (const value of values) {
    if (typeof value !== "string") {
      throw new Error("cf D1 REST requires all bound parameters to be strings.");
    }
  }
  return values as string[];
}

function toCfStatement(query: string, params: string[]): CfStatement {
  return params.length > 0 ? { sql: query, params } : { sql: query };
}

function parseCfResults<T>(raw: unknown, expectedCount: number): DraftsQueryResult<T>[] {
  const parsed = cfResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Unexpected response shape from cf D1 query.");
  }
  if (parsed.data.length !== expectedCount) {
    throw new Error("cf D1 query returned an unexpected number of results.");
  }
  for (const entry of parsed.data) {
    if (!entry.success) {
      throw new Error("cf D1 query reported an unsuccessful statement.");
    }
  }
  return parsed.data.map((entry) => ({
    results: entry.results as T[],
    meta: { changes: entry.meta.changes },
  }));
}

interface InternalStatement extends DraftsPreparedStatement {
  readonly query: string;
  readonly params: string[];
}

export function createCfDatabase(execute: CfExecute): DraftsDatabase {
  function makeStatement(query: string, params: string[]): InternalStatement {
    return {
      query,
      params,
      bind(...values: unknown[]): DraftsPreparedStatement {
        return makeStatement(query, assertStringParams(values));
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        const raw = await execute([toCfStatement(query, params)]);
        const [result] = parseCfResults<T>(raw, 1);
        return result?.results[0] ?? null;
      },
      async all<T = Record<string, unknown>>(): Promise<DraftsQueryResult<T>> {
        const raw = await execute([toCfStatement(query, params)]);
        const [result] = parseCfResults<T>(raw, 1);
        return result!;
      },
      async run(): Promise<DraftsQueryResult> {
        const raw = await execute([toCfStatement(query, params)]);
        const [result] = parseCfResults(raw, 1);
        return result!;
      },
    };
  }

  return {
    prepare(query: string): DraftsPreparedStatement {
      return makeStatement(query, []);
    },
    async batch<T = unknown>(
      statements: DraftsPreparedStatement[],
    ): Promise<DraftsQueryResult<T>[]> {
      if (statements.length === 0) {
        return [];
      }
      const cfStatements = statements.map((statement) => {
        const internal = statement as InternalStatement;
        return toCfStatement(internal.query, assertStringParams(internal.params));
      });
      const raw = await execute(cfStatements);
      return parseCfResults<T>(raw, statements.length);
    },
  };
}

export function createCfExecutor(cfPath: string, databaseId: string): CfExecute {
  registerExitCleanup();

  return async (statements: CfStatement[]): Promise<unknown> => {
    const dir = mkdtempSync(join(tmpdir(), "cms-d1-migration-"));
    chmodSync(dir, 0o700);
    activeTempDirs.add(dir);

    const filePath = join(dir, "batch.json");
    try {
      writeFileSync(filePath, JSON.stringify(statements), { encoding: "utf8", mode: 0o600 });

      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          process.execPath,
          [cfPath, "d1", "query", databaseId, "--batch", `@${filePath}`],
          { maxBuffer: MAX_BUFFER_BYTES, encoding: "utf8" },
          (error, out) => {
            if (error) {
              const code =
                typeof (error as { code?: unknown }).code === "number"
                  ? (error as { code: number }).code
                  : null;
              reject(
                new MigrationError(
                  code !== null
                    ? `cf d1 query が失敗しました（終了コード: ${code}）。`
                    : "cf d1 query が失敗しました。",
                ),
              );
              return;
            }
            resolve(out);
          },
        );
      });

      try {
        return JSON.parse(stdout) as unknown;
      } catch {
        throw new MigrationError("cf d1 query の応答をJSONとして解析できませんでした。");
      }
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
      activeTempDirs.delete(dir);
    }
  };
}
