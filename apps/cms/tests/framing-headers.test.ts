import { describe, expect, it } from "vite-plus/test";
import voidConfig from "../void.config";

// Void adds routing.headers outside the Worker, so the config is the only
// place a unit test can see them. CI checks the built page's real response.
describe("framing protection (#129)", () => {
  it("forbids other sites from framing any page", () => {
    expect(voidConfig.routing?.headers?.["/*"]).toContain("X-Frame-Options: DENY");
  });

  it("sets no Content-Security-Policy, which would replace the stricter one on asset downloads", () => {
    const rules = Object.values(voidConfig.routing?.headers ?? {}).flat();
    expect(rules.filter((rule) => /^content-security-policy:/i.test(String(rule)))).toEqual([]);
  });
});
