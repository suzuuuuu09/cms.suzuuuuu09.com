import { resolve } from "node:path";
import { defineConfig } from "vite-plus";

// A config of its own: `pnpm test` must not pick up these exhaustive runs.
export default defineConfig({
  // Without this the cache lands in a node_modules next to the skill.
  cacheDir: resolve(import.meta.dirname, "../../../node_modules/.vite-draft-publication"),
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "../../../apps/cms/src") },
  },
  test: {
    root: import.meta.dirname,
    include: ["interleavings.test.ts"],
    environment: "node",
    testTimeout: 600_000,
  },
});
