// Builds WebP containers chunk by chunk, so tests can place metadata exactly.
export const VP8X_FLAGS = { icc: 0x20, alpha: 0x10, exif: 0x08, xmp: 0x04, animation: 0x02 };

const encoder = new TextEncoder();

export function chunk(fourCc: string, payload: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  const bytes = new Uint8Array(8 + body.length + (body.length % 2));
  bytes.set(encoder.encode(fourCc));
  new DataView(bytes.buffer).setUint32(4, body.length, true);
  bytes.set(body, 8);
  return bytes;
}

export function vp8x(flags: number): Uint8Array<ArrayBuffer> {
  return chunk("VP8X", Uint8Array.of(flags, 0, 0, 0, 9, 0, 0, 9, 0, 0));
}

export function webp(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const size = chunks.reduce((sum, { length }) => sum + length, 0);
  const bytes = new Uint8Array(12 + size);
  bytes.set(encoder.encode("RIFF"));
  new DataView(bytes.buffer).setUint32(4, 4 + size, true);
  bytes.set(encoder.encode("WEBP"), 8);
  let offset = 12;
  for (const item of chunks) {
    bytes.set(item, offset);
    offset += item.length;
  }
  return bytes;
}

/** A TIFF block with an orientation tag, followed by text standing in for a GPS position. */
export function exif({
  orientation = 1,
  littleEndian = true,
  prefix = "",
}: { orientation?: number; littleEndian?: boolean; prefix?: string } = {}) {
  const head = encoder.encode(prefix);
  const place = encoder.encode("GPS-SECRET");
  const bytes = new Uint8Array(head.length + 26 + place.length);
  bytes.set(head);
  const tiff = new DataView(bytes.buffer, head.length);
  tiff.setUint16(0, littleEndian ? 0x4949 : 0x4d4d);
  tiff.setUint16(2, 42, littleEndian);
  tiff.setUint32(4, 8, littleEndian);
  tiff.setUint16(8, 1, littleEndian);
  tiff.setUint16(10, 0x0112, littleEndian);
  tiff.setUint16(12, 3, littleEndian);
  tiff.setUint32(14, 1, littleEndian);
  tiff.setUint16(18, orientation, littleEndian);
  bytes.set(place, head.length + 26);
  return chunk("EXIF", bytes);
}

export const PIXELS = chunk("VP8L", "pixels!");
