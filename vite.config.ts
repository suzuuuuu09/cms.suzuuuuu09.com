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
  test: {
    include: ["packages/*/tests/**/*.test.ts", "apps/*/tests/**/*.test.ts"],
    environment: "node",
  },
});
