// Only what the CMS uses. Loading all of @cloudflare/workers-types would replace
// DOM globals such as Response and Element for the browser code in this project.
declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    constructor(ctx: DurableObjectContext, env: Env);
    protected readonly ctx: DurableObjectContext;
    protected readonly env: Env;
  }

  interface DurableObjectContext {
    storage: {
      sql: { exec(query: string, ...params: unknown[]): { toArray(): unknown[] } };
    };
  }
}
