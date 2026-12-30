import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { checkLocalTools, checkNode } from "../src/doctor";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cms-doctor-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true });
});

describe("local checks", () => {
  it.each([
    ["24.9.0", false],
    ["24.11.0", true],
    ["26.0.0", true],
  ])("compares Node.js %s by number", (version, ok) => {
    expect(checkNode(version).ok).toBe(ok);
  });

  it("tells a working tool from a failing one and missing files", async () => {
    const cloudflared = join(dir, "cloudflared");
    await writeFile(cloudflared, "#!/bin/sh\necho 'cloudflared version 1'\n");
    await chmod(cloudflared, 0o755);
    const bun = join(dir, "bun");
    await writeFile(bun, "#!/bin/sh\nexit 1\n");
    await chmod(bun, 0o755);

    const checks = await checkLocalTools({ PATH: dir, HOME: dir });

    expect(checks).toContainEqual({
      name: "cloudflared",
      ok: true,
      detail: "cloudflared version 1",
    });
    expect(checks).toContainEqual(
      expect.objectContaining({ name: "bun", ok: false, hint: expect.any(String) }),
    );
    expect(checks).toContainEqual(
      expect.objectContaining({ name: "textlint", ok: false, hint: expect.any(String) }),
    );
  });
});
