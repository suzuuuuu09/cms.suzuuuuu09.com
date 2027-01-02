import { defineConfig } from "void/config";
import { themeHeadScript } from "./src/lib/theme";

export default defineConfig({
  sourceDir: "src",
  target: "cloudflare",
  routing: {
    redirects: {
      "/": "/edit",
    },
  },
  cloudflare: {
    name: "cms-web",
    // Cloudflare Access protects only the custom domains below (ADR-062).
    workers_dev: false,
    // Do not add preview_urls: Void would rewrite the domains on every deploy, which the CI token
    // is not allowed to do. Deploys keep the live setting, which must stay off (ADR-062).
    routes: [
      { pattern: "cms.suzuuuuu09.com", custom_domain: true },
      { pattern: "cms-cli.suzuuuuu09.com", custom_domain: true },
    ],
    r2_buckets: [
      { binding: "DRAFT_ASSETS", bucket_name: "cms-draft-assets" },
      // Publishing copies referenced assets into the same bucket the public-assets Worker serves at content.suzuuuuu09.com, so a published image is reachable there (ADR-083, ADR-084).
      { binding: "PUBLIC_ASSETS", bucket_name: "portfolio-content" },
    ],
    d1_databases: [
      {
        binding: "DRAFTS_DB",
        database_name: "cms-drafts",
        database_id: "b6d5cdb1-62bb-4aae-b7c3-4a2c95c39469",
      },
    ],
    // Link-title fetches (ADR-076) take user-given URLs; without this flag a URL on our own zone
    // goes straight to the origin and skips Access and the zone's security settings.
    compatibility_flags: ["nodejs_als", "global_fetch_strictly_public"],
  },
  head: {
    title: "cms.suzuuuuu09.com",
    meta: [
      { charset: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, interactive-widget=resizes-content",
      },
      { name: "theme-color", content: "#e9e4d8" },
    ],
    script: [{ innerHTML: themeHeadScript }],
    htmlAttrs: { lang: "ja" },
  },
});
