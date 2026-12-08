import { defineConfig } from "void/config";
import { themeHeadScript } from "./src/lib/theme";

export default defineConfig({
  sourceDir: "src",
  target: "cloudflare",
  cloudflare: {
    name: "cms-web",
    // Cloudflare Access protects only the custom domains below (ADR-062).
    workers_dev: false,
    // preview_urls stays off because it follows workers_dev. Writing it here makes Void rewrite
    // the domains on every deploy, which the CI token is not allowed to do (ADR-062).
    routes: [
      { pattern: "cms.suzuuuuu09.com", custom_domain: true },
      { pattern: "cms-cli.suzuuuuu09.com", custom_domain: true },
    ],
  },
  head: {
    title: "cms.suzuuuuu09.com",
    meta: [
      { charset: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, interactive-widget=resizes-content",
      },
    ],
    script: [{ innerHTML: themeHeadScript }],
    htmlAttrs: { lang: "ja" },
  },
});
