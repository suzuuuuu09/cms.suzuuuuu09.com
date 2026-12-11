// In-memory stand-in for the private asset bucket. It reproduces only what
// the Workers binding promises (ADR-068, ADR-069): a conditional put with
// `etagDoesNotMatch: "*"` fails with `null` when the key exists, `head`
// returns stored custom metadata, `get` returns the body as a fresh stream
// with its stored content type and etag, and nothing is overwritten by a
// lost race. Reads are recorded so a test can count what a request spent
// (ADR-069 allows a download exactly one `get` and no `head`).
import type {
  AssetBucket,
  AssetObjectBody,
  AssetObjectHead,
  AssetPutOptions,
} from "@/server/r2/asset-upload";
import type { R2Write, ReservationResult } from "@/server/r2/write-ledger";
import { sha256Hex } from "./test-utils";

interface StoredObject {
  body: Uint8Array | string;
  customMetadata?: Record<string, string>;
  contentType?: string;
  etag: string;
  uploaded?: Date;
}

export interface RecordedPut {
  key: string;
  value: Uint8Array | string | ReadableStream<Uint8Array>;
  options: AssetPutOptions;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** One-chunk stream of the given bytes, as a request body would arrive (ADR-080). */
export function streamOfBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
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
  /** Every key a `get` was asked for, hit or miss, in call order. */
  readonly gets: string[] = [];
  /** Every key a `head` was asked for, hit or miss, in call order. */
  readonly heads: string[] = [];
  /** Runs when a `get` misses, so a test can store what a parallel writer stored. */
  onGetMiss: ((key: string) => void) | undefined;
  /** Every key `delete` was asked for, in call order (ADR-072). */
  readonly deletes: string[] = [];
  /** Every `list` call's options, in call order (ADR-072). */
  readonly listCalls: Array<{ prefix?: string; cursor?: string }> = [];
  /** Page size `list` walks with; cursors are offsets encoded as strings. */
  listPageSize = 1000;
  etagSequence = 0;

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

  etagOf(key: string): string | undefined {
    return this.objects.get(key)?.etag;
  }

  private nextEtag(): string {
    this.etagSequence += 1;
    // httpEtag arrives quoted on a real binding, ready for the ETag header.
    return `"fake-etag-${this.etagSequence}"`;
  }

  /**
   * Stores without a condition, to set up a collision the upload must not
   * overwrite, or a body a download test reads back.
   */
  seed(
    key: string,
    body: Uint8Array | string,
    customMetadata?: Record<string, string>,
    contentType?: string,
    uploaded?: Date,
  ): void {
    this.objects.set(key, { body, customMetadata, contentType, etag: this.nextEtag(), uploaded });
  }

  async head(key: string): Promise<AssetObjectHead | null> {
    this.heads.push(key);
    const stored = this.objects.get(key);
    return stored ? { customMetadata: stored.customMetadata } : null;
  }

  async get(key: string): Promise<AssetObjectBody | null> {
    this.gets.push(key);
    const stored = this.objects.get(key);
    if (!stored) {
      this.onGetMiss?.(key);
      return null;
    }
    const body = stored.body;
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body.slice();
    return {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      size: bytes.byteLength,
      httpMetadata: stored.contentType ? { contentType: stored.contentType } : undefined,
      customMetadata: stored.customMetadata,
      httpEtag: stored.etag,
      text: async () => (typeof body === "string" ? body : new TextDecoder().decode(body)),
    };
  }

  async put(
    key: string,
    value: Uint8Array | string | ReadableStream<Uint8Array>,
    options: AssetPutOptions,
  ): Promise<unknown | null> {
    this.puts.push({ key, value, options });
    if (options.onlyIf.etagDoesNotMatch === "*" && this.objects.has(key)) {
      return null;
    }
    // A streamed body is consumed whole, as R2 would, and a declared
    // `sha256` mismatch throws exactly like workerd does (measured in
    // ADR-080's Miniflare check), rather than storing anything.
    const body = value instanceof ReadableStream ? await readStreamBytes(value) : value;
    if (options.sha256 !== undefined) {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      const actual = await sha256Hex(bytes);
      if (actual !== options.sha256) {
        throw new Error(
          `put: The SHA-256 checksum you specified did not match what we received.\nYou provided a SHA-256 checksum with value: ${options.sha256}\nActual SHA-256 was: ${actual} (10037)`,
        );
      }
    }
    this.objects.set(key, {
      body,
      customMetadata: options.customMetadata,
      contentType: options.httpMetadata?.contentType,
      etag: this.nextEtag(),
    });
    return { key };
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.objects.delete(key);
  }

  async list(options?: { prefix?: string; cursor?: string }) {
    this.listCalls.push({ prefix: options?.prefix, cursor: options?.cursor });
    const prefix = options?.prefix ?? "";
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const offset = options?.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
    const pageKeys = keys.slice(offset, offset + this.listPageSize);
    const end = offset + pageKeys.length;
    const truncated = end < keys.length;
    return {
      objects: pageKeys.map((key) => {
        const stored = this.objects.get(key) as StoredObject;
        return {
          key,
          size:
            typeof stored.body === "string"
              ? new TextEncoder().encode(stored.body).byteLength
              : stored.body.byteLength,
          uploaded: stored.uploaded ?? new Date(0),
          httpMetadata: stored.contentType ? { contentType: stored.contentType } : undefined,
        };
      }),
      truncated,
      cursor: truncated ? String(end) : undefined,
    };
  }
}

export interface FakeReserve {
  calls: R2Write[];
  /** Every reservation id a release was asked to give back, in call order (ADR-096). */
  released: number[];
  reserveR2Write: (write: R2Write) => Promise<ReservationResult>;
  releaseReservedBytes: (reservationId: number) => Promise<void>;
}

/**
 * A reservation stand-in that records every write it was asked to allow.
 * Successful reservations get sequential ids from 1, like the ledger's rowid;
 * pass `releaseError` to make releasing throw, for the paths that must keep
 * the original upload error instead (ADR-096).
 */
export function fakeReserve(
  result: ReservationResult | Error = { ok: true, reservationId: 1 },
  releaseError?: Error,
): FakeReserve {
  const calls: R2Write[] = [];
  const released: number[] = [];
  let nextReservationId = 1;
  return {
    calls,
    released,
    reserveR2Write: async (write) => {
      calls.push(write);
      if (result instanceof Error) {
        throw result;
      }
      if (!result.ok) {
        return result;
      }
      const reservationId = nextReservationId;
      nextReservationId += 1;
      return { ok: true, reservationId };
    },
    releaseReservedBytes: async (reservationId) => {
      released.push(reservationId);
      if (releaseError) {
        throw releaseError;
      }
    },
  };
}
