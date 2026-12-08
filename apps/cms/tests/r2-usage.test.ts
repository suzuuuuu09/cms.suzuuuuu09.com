import { describe, expect, it, vi } from "vite-plus/test";
import { readR2Usage } from "@/server/r2/usage";

const NOW = Date.UTC(2026, 11, 8);
const CONFIG = { accountId: "account", apiToken: "token" };

const bucket = (name: string, payloadSize: number, metadataSize: number) => ({
  dimensions: { bucketName: name },
  max: { payloadSize, metadataSize },
});

const operations = (actionType: string, requests: number) => ({
  dimensions: { actionType },
  sum: { requests },
});

function usageResponse(storage: unknown[], operationGroups: unknown[]) {
  return {
    data: { viewer: { accounts: [{ storage, operations: operationGroups }] } },
    errors: null,
  };
}

const read = (body: unknown, status = 200) =>
  readR2Usage(CONFIG, NOW, async () => Response.json(body, { status }));

describe("R2 usage", () => {
  it("adds up the storage of every bucket, including metadata", async () => {
    const usage = await read(
      usageResponse([bucket("public", 38_354_964, 23_828), bucket("other", 1_887_598, 29_516)], []),
    );

    expect(usage.storageBytes).toBe(40_295_906);
  });

  it("counts every operation not known to be cheaper as Class A", async () => {
    const usage = await read(
      usageResponse(
        [bucket("public", 1, 1)],
        [
          operations("PutObject", 22),
          operations("ListObjects", 4),
          operations("GetObject", 15_750),
          operations("HeadObject", 34),
          operations("DeleteObject", 1),
          operations("AddedByCloudflareLater", 3),
        ],
      ),
    );

    expect(usage.classAOperations).toBe(29);
  });

  it("asks for the last 31 days of the whole account", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json(usageResponse([bucket("public", 1, 1)], [])),
    );
    await readR2Usage(CONFIG, NOW, fetchImpl);

    const init = fetchImpl.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
    expect(JSON.parse(String(init?.body)).variables).toEqual({
      accountTag: "account",
      from: "2026-11-07T00:00:00.000Z",
      to: "2026-12-08T00:00:00.000Z",
    });
  });

  it.each([
    ["an HTTP error", usageResponse([bucket("public", 1, 1)], []), 500],
    [
      "a GraphQL error beside data",
      { ...usageResponse([bucket("public", 1, 1)], []), errors: [{ message: "partial" }] },
      200,
    ],
    ["no account", { data: { viewer: { accounts: [] } }, errors: null }, 200],
    ["no bucket, as the account has some", usageResponse([], []), 200],
    ["a missing size", usageResponse([{ dimensions: {}, max: {} }], []), 200],
  ])("fails instead of reporting low usage on %s", async (_case, body, status) => {
    await expect(read(body, status)).rejects.toThrow();
  });
});
