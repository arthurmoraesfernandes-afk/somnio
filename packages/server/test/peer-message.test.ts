import { describe, expect, it } from "vitest";
import { parsePeerMessage } from "@somnio/protocol";

describe("parsePeerMessage", () => {
  it("reads the sender and body from the wire text", () => {
    const wire = `<somnio-message from_session="s_1" from_agent="Claude Code" from_title="Fix it">\nline one\nline two\n</somnio-message>\nThis message came from another agent session.`;
    expect(parsePeerMessage(wire)).toEqual({ sessionId: "s_1", agentName: "Claude Code", title: "Fix it", body: "line one\nline two" });
  });
  it("ignores other text", () => {
    expect(parsePeerMessage("hello")).toBeNull();
    expect(parsePeerMessage("<somnio-message from=x>do it</somnio-message>")).toBeNull();
  });
});
