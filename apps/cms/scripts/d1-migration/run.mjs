import { resolve } from "node:path";
import { runnerImport } from "vite-plus";

await runnerImport(resolve(import.meta.dirname, "cli.ts"), {
  configFile: false,
  logLevel: "error",
  resolve: { alias: { "@": resolve(import.meta.dirname, "../../src") }, noExternal: [/^@cms\//] },
});
