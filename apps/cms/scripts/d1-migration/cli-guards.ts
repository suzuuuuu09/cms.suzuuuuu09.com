import { randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { GitHubError } from "@/server/github/gateway";
import { MigrationError } from "./migration";

export function assertOutsideRepo(path: string, repoRoot: string, option = "--manifest"): string {
  if (!isAbsolute(path)) {
    throw new MigrationError(`${option} には絶対パスを指定してください。`);
  }

  if (path.endsWith("/") || path.endsWith(sep)) {
    throw new MigrationError(`${option} にはファイル名まで指定してください。`);
  }

  const parentDir = dirname(path);
  if (!existsSync(parentDir)) {
    throw new MigrationError(`${option} の親フォルダが存在しません。`);
  }

  const parentReal = realpathSync(parentDir);
  const repoReal = realpathSync(repoRoot);
  const rel = relative(repoReal, parentReal);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new MigrationError(`${option} はリポジトリの外に置いてください。`);
  }

  return parentReal;
}

export function assertNotExisting(path: string) {
  if (existsSync(path)) {
    throw new MigrationError("同じ名前のファイルが既にあります。上書きしません。");
  }
}

export function writeNewPrivateFile(path: string, text: string) {
  const tempPath = join(dirname(path), `.d1-export-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, text, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    if (readFileSync(tempPath, "utf8") !== text) {
      throw new MigrationError("書いたファイルの内容が一致しませんでした。");
    }
    linkSync(tempPath, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      assertNotExisting(path);
    }
    throw error instanceof MigrationError
      ? error
      : new MigrationError("ファイルを書き込めませんでした。");
  } finally {
    rmSync(tempPath, { force: true });
  }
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
