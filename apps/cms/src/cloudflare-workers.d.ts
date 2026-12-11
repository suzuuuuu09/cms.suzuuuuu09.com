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
      // Mirrors DurableObjectStorage in @cloudflare/workers-types; the asset
      // index migration must run inside it to stay atomic (ADR-092).
      transactionSync<T>(closure: () => T): T;
    };
  }
}
