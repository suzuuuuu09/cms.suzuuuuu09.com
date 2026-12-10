import { DEFAULT_CMS_SETTINGS, type CmsSettings } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import { decideBunConversion } from "../src/bun-image";

const image: CmsSettings["image"] = DEFAULT_CMS_SETTINGS.image;

describe("decideBunConversion", () => {
  it("keeps a WebP that fits the long-edge limit unchanged", () => {
    expect(
      decideBunConversion({
        format: "webp",
        width: 800,
        height: 600,
        image,
        originalBytes: 10_000,
      }),
    ).toBe("original");
  });

  it("converts a WebP over the long-edge limit", () => {
    expect(
      decideBunConversion({
        format: "webp",
        width: 2_400,
        height: 1_200,
        image,
        originalBytes: 10_000,
      }),
    ).toBe("convert");
  });

  it("converts a non-WebP even when it fits", () => {
    expect(
      decideBunConversion({
        format: "png",
        width: 800,
        height: 600,
        image,
        originalBytes: 10_000,
      }),
    ).toBe("convert");
  });

  it("keeps the original WebP when a larger conversion is not allowed", () => {
    expect(
      decideBunConversion({
        format: "webp",
        width: 2_400,
        height: 1_200,
        image: { ...image, allowLargerOutput: false },
        originalBytes: 10_000,
        convertedBytes: 20_000,
      }),
    ).toBe("original");
  });

  it("uploads the conversion when it is not larger, even if larger output is disallowed", () => {
    expect(
      decideBunConversion({
        format: "webp",
        width: 2_400,
        height: 1_200,
        image: { ...image, allowLargerOutput: false },
        originalBytes: 10_000,
        convertedBytes: 5_000,
      }),
    ).toBe("convert");
  });

  it("uploads a larger conversion when larger output is allowed", () => {
    expect(
      decideBunConversion({
        format: "webp",
        width: 2_400,
        height: 1_200,
        image,
        originalBytes: 10_000,
        convertedBytes: 20_000,
      }),
    ).toBe("convert");
  });

  it("converts a non-WebP even when it grows and larger output is disallowed", () => {
    expect(
      decideBunConversion({
        format: "png",
        width: 2_400,
        height: 1_200,
        image: { ...image, allowLargerOutput: false },
        originalBytes: 10_000,
        convertedBytes: 20_000,
      }),
    ).toBe("convert");
  });
});
