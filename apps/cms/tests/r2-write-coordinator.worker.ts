import { WriteCoordinatorObject } from "../src/server/r2/write-coordinator";
import type { SweepResult } from "../src/server/r2/public-copies";

export class TestWriteCoordinator extends WriteCoordinatorObject {
  private finishedSweeps = 0;

  override async alarm(): Promise<void> {
    await super.alarm();
    this.finishedSweeps += 1;
  }

  async countFinishedSweeps(): Promise<number> {
    return this.finishedSweeps;
  }

  async nextSweepAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async sweepSoon(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + 500);
  }

  async markUnusedSince(key: string, unusedSince: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE public_copies SET unused_since = ? WHERE key = ?",
      unusedSince,
      key,
    );
  }
}

interface Env {
  COORDINATOR: {
    idFromName(name: string): unknown;
    get(
      id: unknown,
    ): Pick<
      TestWriteCoordinator,
      | "reserve"
      | "protectPublicCopies"
      | "trackPublicCopy"
      | "beginPublicCopySweep"
      | "finishPublicCopySweep"
      | "nextSweepAt"
      | "countFinishedSweeps"
      | "sweepSoon"
      | "markUnusedSince"
    >;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const coordinator = env.COORDINATOR.get(env.COORDINATOR.idFromName("account"));

    if (url.pathname === "/public-copies") {
      const payload = (await request.json()) as
        | { action: "protect"; keys: string[] }
        | { action: "track"; key: string }
        | { action: "beginSweep"; limit: number }
        | { action: "finishSweep"; results: SweepResult[] }
        | { action: "nextSweepAt" }
        | { action: "countFinishedSweeps" }
        | { action: "sweepSoon" }
        | { action: "markUnusedSince"; key: string; unusedSince: number };
      switch (payload.action) {
        case "protect":
          return Response.json(await coordinator.protectPublicCopies(payload.keys));
        case "track":
          await coordinator.trackPublicCopy(payload.key);
          return Response.json({ ok: true });
        case "beginSweep":
          return Response.json(await coordinator.beginPublicCopySweep(payload.limit));
        case "finishSweep":
          await coordinator.finishPublicCopySweep(payload.results);
          return Response.json({ ok: true });
        case "nextSweepAt":
          return Response.json(await coordinator.nextSweepAt());
        case "countFinishedSweeps":
          return Response.json(await coordinator.countFinishedSweeps());
        case "sweepSoon":
          await coordinator.sweepSoon();
          return Response.json({ ok: true });
        case "markUnusedSince":
          await coordinator.markUnusedSince(payload.key, payload.unusedSince);
          return Response.json({ ok: true });
      }
    }

    const raw = (await request.json()) as {
      bytes: number | "NaN";
      classAOperations: number | "NaN";
    };
    const write = {
      bytes: raw.bytes === "NaN" ? Number.NaN : raw.bytes,
      classAOperations: raw.classAOperations === "NaN" ? Number.NaN : raw.classAOperations,
    };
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
