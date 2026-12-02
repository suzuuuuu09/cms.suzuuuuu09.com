import { defineHandler } from "void";
import { handleCmsApiRequest } from "../../server/api-app";

export default defineHandler((c) => {
  return handleCmsApiRequest(c.req.raw, (c.env ?? {}) as Record<string, unknown>, c.executionCtx);
});
