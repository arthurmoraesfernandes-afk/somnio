import { describe, expect, it, vi } from "vitest";

vi.mock("../src/store", () => ({ getState: () => ({}), openSession: () => undefined }));
vi.mock("../src/rpc", () => ({ rpc: { on: () => () => undefined } }));
vi.mock("../src/desktop", () => ({ desktop: undefined }));

const { notable } = await import("../src/notify");

describe("notifications", () => {
  const live = { live: true, kind: "top" as const };
  it("tells when a turn ends, fails or needs an answer", () => {
    expect(notable("running", { ...live, status: "idle" })).toBe("done");
    expect(notable("running", { ...live, status: "error" })).toBe("error");
    expect(notable("running", { ...live, status: "awaiting" })).toBe("ask");
  });
  it("stays quiet otherwise", () => {
    expect(notable(undefined, { ...live, status: "awaiting" })).toBeNull();
    expect(notable("idle", { ...live, status: "idle" })).toBeNull();
    expect(notable("starting", { ...live, status: "idle" })).toBe("done");
    expect(notable("history", { ...live, status: "idle" })).toBeNull();
    expect(notable("running", { live: false, kind: "top", status: "idle" })).toBeNull();
    expect(notable("running", { live: true, kind: "subagent", status: "idle" })).toBeNull();
  });
});
