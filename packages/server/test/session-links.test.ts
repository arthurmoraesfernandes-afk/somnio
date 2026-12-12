import { describe, expect, it } from "vitest";

import { parseSessionHref, sessionHref, sessionLink } from "@somnio/protocol";

describe("session links", () => {
  it("round-trips ids, including history ids with colons", () => {
    for (const id of ["s_mxjgg2ujf8d226", "h:claude:abc-123", "a b/c"]) {
      expect(parseSessionHref(sessionHref(id))).toBe(id);
      expect(sessionLink(id, "T")).toBe(`[T](${sessionHref(id)})`);
    }
    expect(sessionHref("s_1")).toBe("somnio://session/s_1");
  });

  it("escapes titles and rejects other hrefs", () => {
    expect(sessionLink("s_1", "Fix [a]\nb")).toBe("[Fix \\[a\\] b](somnio://session/s_1)");
    expect(sessionLink("s_1")).toBe("[s_1](somnio://session/s_1)");
    for (const h of [undefined, "", "https://x.com", "somnio://session/", "somnio://settings", "#s_1", "somnio://session/%E0%A4%A"]) expect(parseSessionHref(h)).toBeUndefined();
    expect(parseSessionHref("SOMNIO://session/s_1?x=1")).toBe("s_1");
  });
});
