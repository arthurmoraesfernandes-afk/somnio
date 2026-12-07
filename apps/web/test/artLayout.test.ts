import { describe, expect, it } from "vitest";
import { clampRatio, guessRatio } from "../src/artLayout";

describe("art card ratios", () => {
  it("reads aspect options in every provider's spelling", () => {
    expect(guessRatio({ kind: "image", options: { aspect_ratio: "16:9" } })).toBeCloseTo(16 / 9);
    expect(guessRatio({ kind: "image", options: { aspectRatio: "9:16" } })).toBeCloseTo(9 / 16);
    expect(guessRatio({ kind: "image", options: { size: "1536x1024" } })).toBeCloseTo(1.5);
  });
  it("falls back per kind and ignores values that are not ratios", () => {
    expect(guessRatio({ kind: "image", options: { size: "auto", resolution: "720p" } })).toBe(1);
    expect(guessRatio({ kind: "video" })).toBeCloseTo(16 / 9);
  });
  it("clamps extremes", () => {
    expect(clampRatio(10)).toBe(3);
    expect(clampRatio(0)).toBe(1);
    expect(clampRatio(0.1)).toBeCloseTo(1 / 3);
  });
});
