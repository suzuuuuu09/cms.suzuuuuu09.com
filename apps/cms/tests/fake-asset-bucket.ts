// In-memory stand-in for the private asset bucket. It reproduces only what
// the Workers binding promises (ADR-068): a conditional put with
// `etagDoesNotMatch: "*"` fails with `null` when the key exists, `head`
// returns stored custom metadata, and nothing is overwritten by a lost race.
import type {
  AssetBucket,
  AssetObjectBody,
  AssetObjectHead,
  AssetPutOptions,
} from "@/server/r2/asset-upload";
import type { R2Write, ReservationResult } from "@/server/r2/write-ledger";

interface StoredObject {
  body: Uint8Array | string;
  customMetadata?: Record<string, string>;
  contentType?: string;
}

export interface RecordedPut {
  key: string;
  value: Uint8Array | string;
  options: AssetPutOptions;
}

/** Bytes with a WebP signature in front of a distinguishing payload. */
export function webpBytes(payload: string): Uint8Array<ArrayBuffer> {
  const head = new TextEncoder().encode("RIFF----WEBP");
  const tail = new TextEncoder().encode(payload);
  const bytes = new Uint8Array(head.byteLength + tail.byteLength);
  bytes.set(head);
  bytes.set(tail, head.byteLength);
  return bytes;
}

export class FakeAssetBucket implements AssetBucket {
  readonly objects = new Map<string, StoredObject>();
  readonly puts: RecordedPut[] = [];
  /** Runs when a `get` misses, so a test can store what a parallel writer stored. */
  onGetMiss: ((key: string) => void) | undefined;

  bodyText(key: string): string | undefined {
    const stored = this.objects.get(key);
    if (!stored) {
      return undefined;
    }
    return typeof stored.body === "string" ? stored.body : new TextDecoder().decode(stored.body);
  }

  customMetadataOf(key: string): Record<string, string> | undefined {
    return this.objects.get(key)?.customMetadata;
  }

  /** Stores without a condition, to set up a collision the upload must not overwrite. */
  seed(key: string, body: Uint8Array | string, customMetadata?: Record<string, string>): void {
    this.objects.set(key, { body, customMetadata });
  }

  async head(key: string): Promise<AssetObjectHead | null> {
    const stored = this.objects.get(key);
    return stored ? { customMetadata: stored.customMetadata } : null;
  }

  async get(key: string): Promise<AssetObjectBody | null> {
    const stored = this.objects.get(key);
    if (!stored) {
      this.onGetMiss?.(key);
      return null;
    }
    const body = stored.body;
    return {
      text: async () => (typeof body === "string" ? body : new TextDecoder().decode(body)),
    };
  }

  async put(
    key: string,
    value: Uint8Array | string,
    options: AssetPutOptions,
  ): Promise<unknown | null> {
    this.puts.push({ key, value, options });
    if (options.onlyIf.etagDoesNotMatch === "*" && this.objects.has(key)) {
      return null;
    }
    this.objects.set(key, {
      body: value,
      customMetadata: options.customMetadata,
      contentType: options.httpMetadata?.contentType,
    });
    return { key };
  }
}

export interface FakeReserve {
  calls: R2Write[];
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
}

/** A reservation stand-in that records every write it was asked to allow. */
export function fakeReserve(result: ReservationResult | Error = { ok: true }): FakeReserve {
  const calls: R2Write[] = [];
  return {
    calls,
    reserveR2Write: async (write) => {
      calls.push(write);
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  };
}
