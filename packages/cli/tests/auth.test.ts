import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { login, readAccessToken } from "../src/auth";

const ORIGIN = "https://cms-cli.example.com";

let dir: string;
let originalPath: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cms-cli-auth-"));
  originalPath = process.env.PATH;
  // Only the fake is reachable, so a test can never start the real cloudflared.
  process.env.PATH = dir;
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(dir, { recursive: true, force: true });
});

/** Puts a cloudflared on PATH that records its arguments, then runs the given shell lines. */
async function fakeCloudflared(...lines: string[]) {
  const argsFile = join(dir, "args");
  await writeFile(
    join(dir, "cloudflared"),
    ["#!/bin/sh", `printf '%s\\n' "$@" > '${argsFile}'`, ...lines, ""].join("\n"),
    { mode: 0o755 },
  );
  return async () => (await readFile(argsFile, "utf8")).trim().split("\n");
}

describe("readAccessToken", () => {
  const signal = new AbortController().signal;

  it("returns the token cloudflared prints for the CMS, without the newline", async () => {
    const args = await fakeCloudflared("echo stored-token");

    expect(await readAccessToken(ORIGIN, signal)).toBe("stored-token");
    expect(await args()).toEqual(["access", "token", `--app=${ORIGIN}`]);
  });

  it.each([
    [
      "it says there is no token",
      ["echo 'Unable to find token for provided application.' >&2", "exit 1"],
    ],
    ["it prints nothing", ["exit 0"]],
  ])("asks for a login when %s", async (_case, lines) => {
    await fakeCloudflared(...lines);

    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("does not ask for a login when cloudflared fails for another reason", async () => {
    // Printed output of a failed run is not a token either.
    await fakeCloudflared("echo partial", "echo 'connection refused' >&2", "exit 1");

    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("says cloudflared is missing when it is not on PATH", async () => {
    await expect(readAccessToken(ORIGIN, signal)).rejects.toMatchObject({
      code: "CLOUDFLARED_NOT_FOUND",
    });
  });

  it("rejects with the abort reason so the caller can report the timeout", async () => {
    await fakeCloudflared("echo stored-token");
    const reason = new Error("deadline");

    await expect(readAccessToken(ORIGIN, AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});

describe("login", () => {
  const signal = new AbortController().signal;

  it("opens the CMS login quietly, since cloudflared otherwise prints the token", async () => {
    const args = await fakeCloudflared("exit 0");

    await expect(login(ORIGIN, signal)).resolves.toBeUndefined();
    expect(await args()).toEqual(["access", "login", "--quiet", ORIGIN]);
  });

  it("fails when cloudflared exits with an error", async () => {
    await fakeCloudflared("exit 1");

    await expect(login(ORIGIN, signal)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("says cloudflared is missing when it is not on PATH", async () => {
    await expect(login(ORIGIN, signal)).rejects.toMatchObject({ code: "CLOUDFLARED_NOT_FOUND" });
  });
});
