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

interface StoredObject {
  body: Uint8Array | string;
  customMetadata?: Record<string, string>;
  contentType?: string;
  etag: string;
  uploaded?: Date;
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
      httpMetadata: stored.contentType ? { contentType: stored.contentType } : undefined,
      httpEtag: stored.etag,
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
