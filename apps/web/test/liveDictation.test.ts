import { describe, expect, it } from "vitest";

import { LiveTranscript, resample, Tape } from "../src/voice";

const RATE = 16000;
const frame = (loud: boolean, n = 4000) => Float32Array.from({ length: n }, (_, i) => (loud ? 0.3 * Math.sin(i / 3) : 0.0005));
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("live dictation", () => {
  it("resamples to 16 kHz", () => {
    expect(resample(new Float32Array(48000), 48000).length).toBe(16000);
    expect(Array.from(resample(Float32Array.from([0, 1, 0, 1]), 32000, 16000))).toEqual([0, 0]);
  });

  it("tells speech from the room's noise", () => {
    const t = new Tape();
    t.push(frame(false));
    t.push(frame(true));
    expect(t.quiet(0, 4000)).toBe(true);
    expect(t.quiet(0)).toBe(false);
    expect(t.slice(3990, 4010).length).toBe(20);
  });

  it("revises the newest words and fixes a piece at a pause", async () => {
    const sent: number[] = [];
    const shown: string[] = [];
    let n = 0;
    const live = new LiveTranscript(
      async (wav) => {
        sent.push(wav.length);
        return `piece ${++n}`;
      },
      (t) => shown.push(t),
      { step: RATE * 0.5, pause: RATE * 0.5, minPiece: RATE * 2, maxPiece: RATE * 25 }
    );
    // Silence first: nothing is sent.
    for (let i = 0; i < 4; i++) live.push(frame(false));
    await tick();
    expect(sent).toHaveLength(0);
    // Speech: the growing piece is sent again as it grows.
    for (let i = 0; i < 8; i++) {
      live.push(frame(true));
      await tick();
    }
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[1]!).toBeGreaterThan(sent[0]!);
    // A pause after enough speech fixes the piece; the next one starts fresh.
    for (let i = 0; i < 4; i++) {
      live.push(frame(false));
      await tick();
    }
    const fixed = live.text;
    for (let i = 0; i < 4; i++) {
      live.push(frame(true));
      await tick();
    }
    expect(live.text.startsWith(fixed + " ")).toBe(true);
    expect(shown.at(-1)).toBe(live.text);
    expect(live.stop()).toMatch(/^UklGR/);
    // Nothing arrives after Stop.
    const before = shown.length;
    live.push(frame(true));
    await tick();
    expect(shown.length).toBe(before);
  });

  it("returns nothing for a silent recording", () => {
    const live = new LiveTranscript(async () => "x", () => undefined);
    live.push(frame(false));
    expect(live.stop()).toBeNull();
  });
});
