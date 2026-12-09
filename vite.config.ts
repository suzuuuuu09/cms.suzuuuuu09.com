import { resolve } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    ignorePatterns: [
      "**/dist/**",
      "**/.void/**",
      "**/.cloudflare/**",
      "**/.void-wrangler.jsonc",
      "**/.wrangler/**",
      "**/node_modules/**",
      ".dev-keys/**",
    ],
  },
  fmt: {
    ignorePatterns: [
      "**/dist/**",
      "**/.void/**",
      "**/.cloudflare/**",
      "**/.void-wrangler.jsonc",
      "**/.wrangler/**",
      "**/node_modules/**",
      ".dev-keys/**",
      "pnpm-lock.yaml",
      "**/*.md",
    ],
  },
  resolve: {
    alias: {
      // Mirrors apps/cms/vite.config.ts so tests can import CMS components that use "@/".
      "@": resolve(import.meta.dirname, "apps/cms/src"),
    },
  },
  test: {
    include: [
      "packages/*/tests/**/*.test.ts",
      "apps/*/tests/**/*.test.ts",
      "apps/*/tests/**/*.test.tsx",
    ],
    environment: "node",
    server: {
      deps: {
        // @atomic-editor/editor ships extensionless relative ESM imports that only
        // bundlers resolve, so Node's loader must not import it directly.
        inline: ["@atomic-editor/editor"],
      },
    },
  },
});
