import { WriteCoordinatorObject } from "../src/server/r2/write-coordinator";

export { WriteCoordinatorObject };

interface Env {
  COORDINATOR: {
    idFromName(name: string): unknown;
    get(id: unknown): Pick<WriteCoordinatorObject, "reserve">;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const raw = (await request.json()) as {
      bytes: number | "NaN";
      classAOperations: number | "NaN";
    };
    const write = {
      bytes: raw.bytes === "NaN" ? Number.NaN : raw.bytes,
      classAOperations: raw.classAOperations === "NaN" ? Number.NaN : raw.classAOperations,
    };
    const coordinator = env.COORDINATOR.get(env.COORDINATOR.idFromName("account"));
    try {
      return Response.json(await coordinator.reserve(write));
    } catch (error) {
      return Response.json(
        {
          error: {
            name: error instanceof Error ? error.name : "Error",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        { status: 400 },
      );
    }
  },
};
