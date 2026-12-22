import { describe, expect, it } from "vite-plus/test";
import { stripWebpMetadata } from "../src/webp";
import { chunk, exif, PIXELS, vp8x, VP8X_FLAGS as FLAGS, webp } from "./webp-fixture";

const ICC = chunk("ICCP", "profile");
const XMP = chunk("XMP ", "<x:xmpmeta/>");

describe("stripWebpMetadata (ADR-113)", () => {
  it("removes EXIF and XMP, keeping the colour profile and the pixels byte for byte", () => {
    const photo = webp(vp8x(FLAGS.icc | FLAGS.exif | FLAGS.xmp), ICC, PIXELS, exif(), XMP);

    expect(stripWebpMetadata(photo)).toEqual(webp(vp8x(FLAGS.icc), ICC, PIXELS));
  });

  it("keeps every frame of an animation", () => {
    const frames = [chunk("ANIM", "loop.."), chunk("ANMF", "frame 1"), chunk("ANMF", "frame 2")];
    const animated = webp(vp8x(FLAGS.animation | FLAGS.exif), ...frames, exif());

    expect(stripWebpMetadata(animated)).toEqual(webp(vp8x(FLAGS.animation), ...frames));
  });

  it("returns a file without metadata as it is", () => {
    const plain = webp(PIXELS);

    expect(stripWebpMetadata(plain)).toBe(plain);
  });

  it("does not change the bytes it was given", () => {
    const photo = webp(vp8x(FLAGS.exif), PIXELS, exif());
    const before = photo.slice();

    stripWebpMetadata(photo);

    expect(photo).toEqual(before);
  });

  it("removes metadata the header does not announce, and data after the container", () => {
    const hidden = webp(PIXELS, exif());
    const trailing = new Uint8Array([...webp(PIXELS), ...exif()]);

    expect(stripWebpMetadata(hidden)).toEqual(webp(PIXELS));
    expect(stripWebpMetadata(trailing)).toEqual(webp(PIXELS));
  });

  it.each([
    ["little endian", { orientation: 6 }],
    ["big endian", { orientation: 6, littleEndian: false }],
    ["with the JPEG prefix", { orientation: 8, prefix: "Exif\0\0" }],
  ])("refuses an image that EXIF rotates (%s)", (_name, options) => {
    expect(stripWebpMetadata(webp(vp8x(FLAGS.exif), PIXELS, exif(options)))).toBeNull();
  });

  it("refuses EXIF it cannot read, since it may rotate the image", () => {
    expect(stripWebpMetadata(webp(vp8x(FLAGS.exif), PIXELS, chunk("EXIF", "II")))).toBeNull();
    expect(stripWebpMetadata(webp(vp8x(FLAGS.exif), PIXELS, chunk("EXIF", "garbage!")))).toBeNull();
  });

  it("refuses what is not a complete WebP container", () => {
    const photo = webp(vp8x(FLAGS.exif), PIXELS, exif());

    expect(stripWebpMetadata(new Uint8Array())).toBeNull();
    expect(stripWebpMetadata(new TextEncoder().encode("not a webp at all"))).toBeNull();
    expect(stripWebpMetadata(photo.slice(0, -4))).toBeNull();
    expect(stripWebpMetadata(webp())).toBeNull();
    expect(stripWebpMetadata(webp(PIXELS, PIXELS.slice(0, 6)))).toBeNull();
  });
});
