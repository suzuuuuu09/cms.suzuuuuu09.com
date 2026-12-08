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
    const coordinator = env.COORDINATOR.get(env.COORDINATOR.idFromName("account"));
    return Response.json(await coordinator.reserve(await request.json()));
  },
};
