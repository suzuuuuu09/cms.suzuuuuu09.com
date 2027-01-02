import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { GitHubError } from "@/server/github/gateway";
import {
  assertOutsideRepo,
  formatError,
  writeNewPrivateFile,
} from "../scripts/d1-migration/cli-guards";
import { MigrationError } from "../scripts/d1-migration/migration";

let root = "";
let repo = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "migration-guards-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, "docs"), { recursive: true });
  mkdirSync(join(root, "outside"));
  symlinkSync(join(repo, "docs"), join(root, "link-into-repo"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("assertOutsideRepo", () => {
  it("accepts an absolute path outside the repository", () => {
    expect(() => assertOutsideRepo(join(root, "outside", "m.json"), repo)).not.toThrow();
  });

  it("refuses paths that are relative, missing, or inside the repository", () => {
    const refused = [
      "m.json",
      join(root, "missing", "m.json"),
      join(repo, "m.json"),
      join(repo, "docs", "m.json"),
      join(root, "link-into-repo", "m.json"),
      `${join(root, "outside", "m.json")}/`,
    ];

    for (const path of refused) {
      expect(() => assertOutsideRepo(path, repo), path).toThrow(MigrationError);
    }
  });
});

describe("writeNewPrivateFile", () => {
  it("writes a file only its owner can read, and never replaces an existing one", () => {
    const folder = join(root, "outside");
    const path = join(folder, "dump.sql");

    writeNewPrivateFile(path, "本文\r\n");
    expect(() => writeNewPrivateFile(path, "別の本文")).toThrow("上書きしません");

    expect(readFileSync(path, "utf8")).toBe("本文\r\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(["dump.sql"]);
  });
});

describe("formatError", () => {
  it("shows only text that cannot carry an article name", () => {
    const secret = "blog/secret.md";

    expect(formatError(new Error(`'${secret}' is not readable`))).toBe("Error");
    expect(
      formatError(new CmsApiHttpError(409, "REVISION_CONFLICT", `${secret} has changed`)),
    ).toBe("CmsApiHttpError: REVISION_CONFLICT");
    expect(formatError(secret)).toBe("Error");
  });

  it("explains migration and GitHub failures, including one wrapped by the store", () => {
    const cause = new MigrationError("cf failed");

    expect(formatError(cause)).toBe("cf failed");
    expect(
      formatError(new CmsApiHttpError(503, "UPSTREAM_UNAVAILABLE", "unavailable", { cause })),
    ).toBe("cf failed");
    expect(formatError(new GitHubError("unavailable", "GET ref -> 502"))).toBe(
      "unavailable: GET ref -> 502",
    );
  });
});
