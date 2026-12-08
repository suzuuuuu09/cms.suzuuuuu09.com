import { z } from "zod";

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const REQUEST_TIMEOUT_MS = 10_000;

// Covers any billing month without knowing the day it starts, and is the longest range allowed.
const USAGE_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

// Listed instead of the Class A ones, so that an operation Cloudflare adds later counts as Class A.
const CLASS_B_AND_FREE_OPERATIONS = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
  "DeleteObject",
  "DeleteBucket",
  "AbortMultipartUpload",
]);

// Without `bucketName`, `max` is the largest bucket rather than the account's total.
const USAGE_QUERY = `query ($accountTag: string!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      storage: r2StorageAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $from, datetime_leq: $to }
      ) {
        dimensions { bucketName }
        max { payloadSize metadataSize }
      }
      operations: r2OperationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $from, datetime_leq: $to }
      ) {
        dimensions { actionType }
        sum { requests }
      }
    }
  }
}`;

const amount = z.number().nonnegative();

const usageResponseSchema = z.object({
  errors: z.array(z.unknown()).max(0).nullish(),
  data: z.object({
    viewer: z.object({
      accounts: z.tuple([
        z.object({
          // The account already has buckets, so an empty list means the figures are missing.
          storage: z
            .array(z.object({ max: z.object({ payloadSize: amount, metadataSize: amount }) }))
            .min(1),
          operations: z.array(
            z.object({
              dimensions: z.object({ actionType: z.string() }),
              sum: z.object({ requests: amount }),
            }),
          ),
        }),
      ]),
    }),
  }),
});

export interface R2UsageConfig {
  accountId: string;
  /** Needs only "Account Analytics: Read". */
  apiToken: string;
}

export interface R2Usage {
  storageBytes: number;
  classAOperations: number;
}

/** The whole account's usage over the last 31 days. Throws unless the figures are complete. */
export async function readR2Usage(
  config: R2UsageConfig,
  now: number,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<R2Usage> {
  const response = await fetchImpl(GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: USAGE_QUERY,
      variables: {
        accountTag: config.accountId,
        from: new Date(now - USAGE_WINDOW_MS).toISOString(),
        to: new Date(now).toISOString(),
      },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`R2 usage -> ${response.status}`);
  }

  const { data } = usageResponseSchema.parse(await response.json());
  const [{ storage, operations }] = data.viewer.accounts;

  return {
    storageBytes: storage.reduce((total, { max }) => total + max.payloadSize + max.metadataSize, 0),
    classAOperations: operations
      .filter(({ dimensions }) => !CLASS_B_AND_FREE_OPERATIONS.has(dimensions.actionType))
      .reduce((total, { sum }) => total + sum.requests, 0),
  };
}
