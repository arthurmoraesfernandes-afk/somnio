import { describe, expect, it } from "vitest";

import { recall } from "../src/promptHistory";

describe("recall", () => {
  const h = ["one", "two", "three"];
  it("walks back from the newest prompt and forward to an empty composer", () => {
    expect(recall(h, null, "up")).toEqual({ idx: 2, text: "three" });
    expect(recall(h, 2, "up")).toEqual({ idx: 1, text: "two" });
    expect(recall(h, 0, "up")).toBeNull();
    expect(recall(h, 1, "down")).toEqual({ idx: 2, text: "three" });
    expect(recall(h, 2, "down")).toEqual({ idx: null, text: "" });
    expect(recall(h, null, "down")).toBeNull();
    expect(recall([], null, "up")).toBeNull();
  });
});
