import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { login, readAccessToken } from "../src/auth";

const ORIGIN = "https://cms-cli.example.com";

let fakeBinDir: string;
let originalPath: string | undefined;

beforeEach(async () => {
  fakeBinDir = await mkdtemp(join(tmpdir(), "cms-cli-auth-"));
  originalPath = process.env.PATH;
  process.env.PATH = fakeBinDir;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(fakeBinDir, { recursive: true, force: true });
});

async function installFakeCloudflared(...lines: string[]) {
  const argsFile = join(fakeBinDir, "args");
  await writeFile(
    join(fakeBinDir, "cloudflared"),
    ["#!/bin/sh", `printf '%s\\n' "$@" > '${argsFile}'`, ...lines, ""].join("\n"),
    { mode: 0o755 },
  );
  return {
    readArgs: async () => (await readFile(argsFile, "utf8")).trim().split("\n"),
  };
}

describe("readAccessToken", () => {
  const signal = new AbortController().signal;

  it("returns the token cloudflared prints for the CMS, without the newline", async () => {
    const { readArgs } = await installFakeCloudflared("echo stored-token");

    expect(await readAccessToken(ORIGIN, signal)).toBe("stored-token");
    expect(await readArgs()).toEqual(["access", "token", `--app=${ORIGIN}`]);
  });

  it.each([
    [
      "it says there is no token",
      ["echo 'Unable to find token for provided application.' >&2", "exit 1"],
    ],
    ["it prints nothing", ["exit 0"]],
  ])("asks for a login when %s", async (_case, lines) => {
    await installFakeCloudflared(...lines);

    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("does not ask for a login when cloudflared fails for another reason", async () => {
    await installFakeCloudflared("echo 'connection refused' >&2", "exit 1");

    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("does not take the output of a failed run as a token", async () => {
    await installFakeCloudflared("echo partial", "exit 1");

    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("says cloudflared is missing when it is not on PATH", async () => {
    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({
      code: "CLOUDFLARED_NOT_FOUND",
    });
  });

  it("rejects with the abort reason so the caller can report the timeout", async () => {
    await installFakeCloudflared("echo stored-token");
    const reason = new Error("deadline");

    await expect(readAccessToken(ORIGIN, AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});

describe("login", () => {
  const signal = new AbortController().signal;

  it("opens the CMS login quietly, since cloudflared otherwise prints the token", async () => {
    const { readArgs } = await installFakeCloudflared("exit 0");

    await expect(login(ORIGIN, signal)).resolves.toBeUndefined();
    expect(await readArgs()).toEqual(["access", "login", "--quiet", ORIGIN]);
  });

  it("fails when cloudflared exits with an error", async () => {
    await installFakeCloudflared("exit 1");

    await expect(login(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("says cloudflared is missing when it is not on PATH", async () => {
    await expect(login(ORIGIN, signal)).rejects.toMatchObject({ code: "CLOUDFLARED_NOT_FOUND" });
  });
});
