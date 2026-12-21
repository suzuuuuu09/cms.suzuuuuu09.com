// Void resolves cronsDir under `sourceDir` (`src/crons`), unlike `durable-objects/`.
import { defineScheduled } from "void";
import { runPublicCopySweep } from "../server/api-app";

// 19:00 UTC is 04:00 JST.
export const cron = "0 19 * * *";

export default defineScheduled(async (_controller, env) => {
  await runPublicCopySweep(env as unknown as Record<string, unknown>);
});
