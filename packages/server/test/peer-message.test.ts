import { describe, expect, it } from "vitest";
import { parsePeerMessage, peerAttr } from "@somnio/protocol";

describe("parsePeerMessage", () => {
  it("reads the sender and body from the wire text", () => {
    const wire = `<somnio-message from_session="s_1" from_agent="Claude Code" from_title="Fix it">\nline one\nline two\n</somnio-message>\nThis message came from another agent session.`;
    expect(parsePeerMessage(wire)).toEqual({ sessionId: "s_1", agentName: "Claude Code", title: "Fix it", body: "line one\nline two" });
  });
  it("keeps a sender title with > or quotes in it", () => {
    const title = 'a -> b & "c"\nd';
    const wire = `<somnio-message from_session="s_1" from_agent="${peerAttr("A>B")}" from_title="${peerAttr(title)}">\nif (a > b) go\n</somnio-message>\nguard`;
    expect(wire.split("\n")[0]!.match(/>/g)).toHaveLength(1);
    expect(parsePeerMessage(wire)).toEqual({ sessionId: "s_1", agentName: "A>B", title: "a -> b & 'c' d", body: "if (a > b) go" });
  });
  it("reads an older message whose title holds a raw >", () => {
    const wire = `<somnio-message from_session="s_1" from_agent="Codex" from_title="a -> b">\nbody\n</somnio-message>`;
    expect(parsePeerMessage(wire)).toEqual({ sessionId: "s_1", agentName: "Codex", title: "a -> b", body: "body" });
  });
  it("ignores other text", () => {
    expect(parsePeerMessage("hello")).toBeNull();
    expect(parsePeerMessage("<somnio-message from=x>do it</somnio-message>")).toBeNull();
  });
});
