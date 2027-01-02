import { CmsApiHttpError } from "@cms/api-contract/schemas";

export type StoreMode = "github" | "frozen" | "d1";

export interface DraftsQueryResult<T = unknown> {
  results: T[];
  meta: { changes: number };
}

export interface DraftsPreparedStatement {
  bind(...values: unknown[]): DraftsPreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<DraftsQueryResult<T>>;
  run(): Promise<DraftsQueryResult>;
}

export interface DraftsDatabase {
  prepare(query: string): DraftsPreparedStatement;
  batch<T = unknown>(statements: DraftsPreparedStatement[]): Promise<DraftsQueryResult<T>[]>;
}

export function draftsUnavailableError(
  message = "Draft storage is not available right now.",
  cause?: unknown,
): CmsApiHttpError {
  return new CmsApiHttpError(503, "UPSTREAM_UNAVAILABLE", message, {
    hint: "Retry later. Unsynced changes stay on this device.",
    ...(cause !== undefined ? { cause } : {}),
  });
}

export async function queryD1<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw draftsUnavailableError("Draft storage is not available right now.", error);
  }
}

export function draftsDatabaseFromEnv(env: Record<string, unknown>): DraftsDatabase {
  const candidate = env.DRAFTS_DB;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as Partial<DraftsDatabase>).prepare === "function" &&
    typeof (candidate as Partial<DraftsDatabase>).batch === "function"
  ) {
    return candidate as DraftsDatabase;
  }

  throw new CmsApiHttpError(500, "UPSTREAM_MISCONFIGURED", "DRAFTS_DB binding is not configured.", {
    hint: "Check the D1 database binding configuration for the CMS Worker.",
  });
}

function isStoreMode(value: unknown): value is StoreMode {
  return value === "github" || value === "frozen" || value === "d1";
}

export async function readStoreMode(db: DraftsDatabase): Promise<StoreMode> {
  let row: { mode?: unknown } | null;
  try {
    row = await db.prepare("SELECT mode FROM store_state WHERE id = 1").first<{ mode?: unknown }>();
  } catch (error) {
    throw draftsUnavailableError("Draft storage mode could not be read.", error);
  }

  if (!row || !isStoreMode(row.mode)) {
    throw draftsUnavailableError("Draft storage mode is missing or invalid.");
  }
  return row.mode;
}
