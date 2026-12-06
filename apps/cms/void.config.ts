import { defineConfig } from "void/config";
import { themeHeadScript } from "./src/lib/theme";

export default defineConfig({
  sourceDir: "src",
  target: "cloudflare",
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
