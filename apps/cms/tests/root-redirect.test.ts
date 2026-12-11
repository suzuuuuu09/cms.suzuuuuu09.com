import { existsSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import voidConfig from "../void.config";

// ADR-086 Decision 1: the root used to serve the Phase 0 PoC page, whose
// "Publish (Web Only)" button published without the editor's confirmation
// dialog. The PoC page is deleted and "/" redirects to the editor instead.
// Void evaluates routing.redirects before the Worker, so the redirect is
// the observable behavior; the config is its only declaration.
describe("root redirect (ADR-086)", () => {
  it("redirects / to /edit", () => {
    const destination = voidConfig.routing?.redirects?.["/"] as string | { to: string } | undefined;
    const to = typeof destination === "string" ? destination : destination?.to;
    expect(to).toBe("/edit");
  });

  it("leaves no PoC page at the root to serve its publish button", () => {
    expect(existsSync(new URL("../src/pages/index.tsx", import.meta.url))).toBe(false);
  });
});
