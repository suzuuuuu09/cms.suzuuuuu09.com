import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { GitHubError } from "@/server/github/gateway";
import { MigrationError } from "./migration";

export function assertOutsideRepo(manifestPath: string, repoRoot: string): string {
  if (!isAbsolute(manifestPath)) {
    throw new MigrationError("--manifest には絶対パスを指定してください。");
  }

  const parentDir = dirname(manifestPath);
  if (!existsSync(parentDir)) {
    throw new MigrationError("--manifest の親フォルダが存在しません。");
  }

  const parentReal = realpathSync(parentDir);
  const repoReal = realpathSync(repoRoot);
  const rel = relative(repoReal, parentReal);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new MigrationError("--manifest はリポジトリの外に置いてください。");
  }

  return parentReal;
}

export function formatError(error: unknown): string {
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
