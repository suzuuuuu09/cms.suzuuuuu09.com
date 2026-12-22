// Removes what a photo says about where and when it was taken from a WebP that
// goes up without being re-encoded (ADR-113). The pixels are not touched.

const CONTAINER_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const METADATA_CHUNKS = new Set(["EXIF", "XMP "]);
const VP8X_METADATA_FLAGS = 0x08 | 0x04;

const ORIENTATION_TAG = 0x0112;
const TIFF_SHORT = 3;

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function textAt(bytes: Uint8Array, offset: number, length = 4): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

interface Chunk {
  name: string;
  payload: Uint8Array;
  /** The header, the payload and its padding. */
  bytes: Uint8Array;
}

/** `null` when the bytes are not a complete WebP container. */
function readChunks(bytes: Uint8Array): Chunk[] | null {
  if (
    bytes.length < CONTAINER_HEADER_BYTES ||
    textAt(bytes, 0) !== "RIFF" ||
    textAt(bytes, 8) !== "WEBP"
  ) {
    return null;
  }

  const view = viewOf(bytes);
  const end = 8 + view.getUint32(4, true);
  if (end > bytes.length) {
    return null;
  }

  const chunks: Chunk[] = [];
  let offset = CONTAINER_HEADER_BYTES;
  while (offset < end) {
    const start = offset + CHUNK_HEADER_BYTES;
    if (start > end) {
      return null;
    }
    const size = view.getUint32(offset + 4, true);
    if (start + size > end) {
      return null;
    }

    const next = Math.min(start + size + (size % 2), end);
    chunks.push({
      name: textAt(bytes, offset),
      payload: bytes.subarray(start, start + size),
      bytes: bytes.subarray(offset, next),
    });
    offset = next;
  }
  return chunks.length > 0 ? chunks : null;
}

/** False only when the EXIF block says for sure that the image is shown as stored. */
function mayRotate(exif: Uint8Array): boolean {
  // Some writers keep the prefix that JPEG files put before the TIFF block.
  const tiff = textAt(exif, 0, 6) === "Exif\0\0" ? exif.subarray(6) : exif;
  const view = viewOf(tiff);

  try {
    const byteOrder = textAt(tiff, 0, 2);
    const littleEndian = byteOrder === "II";
    if ((!littleEndian && byteOrder !== "MM") || view.getUint16(2, littleEndian) !== 42) {
      return true;
    }

    const directory = view.getUint32(4, littleEndian);
    const entries = view.getUint16(directory, littleEndian);
    for (let index = 0; index < entries; index += 1) {
      const entry = directory + 2 + index * 12;
      if (view.getUint16(entry, littleEndian) === ORIENTATION_TAG) {
        return (
          view.getUint16(entry + 2, littleEndian) !== TIFF_SHORT ||
          view.getUint16(entry + 8, littleEndian) !== 1
        );
      }
    }
    return false;
  } catch {
    // DataView throws past the end: the block is cut short.
    return true;
  }
}

/**
 * The same image without EXIF and XMP, or the given bytes when there is none.
 * The colour profile stays, because dropping it changes the colours.
 *
 * `null` when the original cannot go up safely: the container is unreadable, or
 * EXIF may rotate the image and dropping it would turn the picture.
 */
export function stripWebpMetadata(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> | null {
  const chunks = readChunks(bytes);
  if (!chunks || chunks.some(({ name, payload }) => name === "EXIF" && mayRotate(payload))) {
    return null;
  }

  const kept = chunks.filter(({ name }) => !METADATA_CHUNKS.has(name));
  const size = kept.reduce((sum, chunk) => sum + chunk.bytes.length, CONTAINER_HEADER_BYTES);
  // Anything past the container is dropped too, since it could hold the same data.
  if (size === bytes.length) {
    return bytes;
  }

  const stripped = new Uint8Array(size);
  stripped.set(bytes.subarray(0, CONTAINER_HEADER_BYTES));
  viewOf(stripped).setUint32(4, size - 8, true);
  let offset = CONTAINER_HEADER_BYTES;
  for (const chunk of kept) {
    stripped.set(chunk.bytes, offset);
    if (chunk.name === "VP8X" && chunk.payload.length > 0) {
      const flags = offset + CHUNK_HEADER_BYTES;
      stripped[flags] = (stripped[flags] ?? 0) & ~VP8X_METADATA_FLAGS;
    }
    offset += chunk.bytes.length;
  }
  return stripped;
}
