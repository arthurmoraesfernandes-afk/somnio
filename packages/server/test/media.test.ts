import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Attachment } from "@somnio/protocol";

import { claudeBlock } from "../src/drivers/claude.js";
import { imageFileNames } from "../src/cloud-images.js";
import { ATTACHMENTS_DIR, deliverMedia, needsFallback, safeName } from "../src/media.js";
import { resolveCommand } from "../src/proc.js";
import { SessionManager } from "../src/sessions.js";
import { fixtures, tempStore, waitFor } from "./helpers.js";

/** A short 16 kHz mono WAV of a tone: real audio every engine and ffmpeg accept. */
function wav(seconds = 0.2): string {
  const n = Math.floor(16000 * seconds);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), 44 + i * 2);
  return b.toString("base64");
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "somnio-media-test-"));
const env = { ...process.env } as Record<string, string>;
const image: Attachment = { mediaType: "image/png", data: PNG, name: "dot.png" };
const voice: Attachment = { mediaType: "audio/wav", data: wav(), name: "note.wav" };
const pdf: Attachment = { mediaType: "application/pdf", data: Buffer.from("%PDF-1.4 fake").toString("base64"), name: "spec.pdf" };
const text: Attachment = { mediaType: "text/plain", data: Buffer.from("hello file").toString("base64"), name: "../notes.txt" };

describe("deliverMedia", () => {
  it("passes what the session takes natively and marks it", async () => {
    const m = await deliverMedia([image, pdf], { image: true, pdf: true }, { cwd: tmp(), env });
    expect(m.native).toEqual([image, pdf]);
    expect(m.note).toBe("");
    expect(m.shown.map((a) => a.via)).toEqual(["native", "native"]);
    // The transcript keeps an image's data, not a PDF's.
    expect(m.shown[0]!.data).toBe(PNG);
    expect(m.shown[1]).toMatchObject({ data: "", size: 13 });
  });

  it("transcribes a voice note the session can't hear and keeps the file in the session's folder", async () => {
    const cwd = tmp();
    const heard: string[] = [];
    const m = await deliverMedia([voice], { image: true }, { cwd, env, transcribe: async (a) => (heard.push(a), "ship the build") });
    expect(heard).toHaveLength(1);
    expect(m.native).toEqual([]);
    expect(m.shown[0]).toMatchObject({ via: "transcript", transcript: "ship the build", data: "" });
    const placed = m.shown[0]!.placed!;
    expect(placed.startsWith(ATTACHMENTS_DIR.split(path.sep).join("/"))).toBe(true);
    expect(fs.readFileSync(path.join(cwd, placed)).toString("base64")).toBe(voice.data);
    // git ignores the folder.
    expect(fs.readFileSync(path.join(cwd, ATTACHMENTS_DIR, ".gitignore"), "utf8")).toBe("*\n");
    expect(m.note).toContain('Voice note "note.wav"');
    expect(m.note).toContain('its speech: "ship the build"');
    expect(m.note).toContain(`file: ${placed}`);
  });

  it("sends audio as it is to a session that hears it", async () => {
    let asked = false;
    const m = await deliverMedia([voice], { audio: true }, { cwd: tmp(), env, transcribe: async () => ((asked = true), "x") });
    expect(asked).toBe(false);
    expect(m.native).toEqual([voice]);
    expect(needsFallback([voice], { audio: true })).toBe(false);
    expect(needsFallback([voice], { image: true })).toBe(true);
  });

  it("still delivers the file when transcription fails, and says so", async () => {
    const m = await deliverMedia([voice], {}, { cwd: tmp(), env, transcribe: async () => Promise.reject(new Error("no engine")) });
    expect(m.shown[0]).toMatchObject({ via: "file", error: expect.stringContaining("no engine") });
    expect(m.note).toContain("file: .somnio/attachments/");
  });

  it("saves other files with a safe name and points the agent at them", async () => {
    const cwd = tmp();
    const m = await deliverMedia([pdf, text, image], {}, { cwd, env });
    expect(m.native).toEqual([]);
    expect(m.shown.map((a) => a.via)).toEqual(["file", "file", "file"]);
    expect(m.shown[1]!.placed).toMatch(/notes\.txt$/);
    expect(fs.readFileSync(path.join(cwd, m.shown[1]!.placed!), "utf8")).toBe("hello file");
    expect(m.note).toContain('PDF "spec.pdf": saved at .somnio/attachments/');
    expect(m.note).toContain('Image "dot.png"');
  });

  it("points at a local file inside the session's folder instead of copying it", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "big.bin"), "x");
    const m = await deliverMedia([{ mediaType: "application/octet-stream", data: "", path: path.join(cwd, "big.bin"), name: "big.bin" }], {}, { cwd, env });
    expect(m.shown[0]!.placed).toBe("big.bin");
  });

  it("hands raw files to a driver that places them itself, after the text fallbacks", async () => {
    const m = await deliverMedia([voice, pdf, image], { file: true }, { cwd: tmp(), env, transcribe: async () => "hi" });
    expect(m.native).toEqual([voice, pdf, image]);
    expect(m.shown.map((a) => a.via)).toEqual(["transcript", "file", "file"]);
    expect(m.note).toContain('its speech: "hi"; file attached');
    expect(m.note).not.toContain("spec.pdf");
    expect(needsFallback([pdf, image], { file: true })).toBe(false);
  });

  it.skipIf(!resolveCommand("ffmpeg", env))("sends a video as key frames and its speech", async () => {
    const dir = tmp();
    const file = path.join(dir, "clip.mp4");
    execFileSync(resolveCommand("ffmpeg", env)!, ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=5:duration=7", "-f", "lavfi", "-i", "sine=frequency=440:duration=7", "-shortest", "-pix_fmt", "yuv420p", file]);
    const video: Attachment = { mediaType: "video/mp4", data: fs.readFileSync(file).toString("base64"), name: "clip.mp4" };
    const m = await deliverMedia([video], { image: true }, { cwd: dir, env, transcribe: async () => "hello there" });
    expect(m.native.length).toBe(2);
    expect(m.native.every((a) => a.mediaType === "image/jpeg" && a.data.length > 100)).toBe(true);
    expect(m.shown[0]).toMatchObject({ via: "frames", transcript: "hello there" });
    expect(m.note).toContain("2 frames from it attached as images");
  });
});

describe("attachment helpers", () => {
  it("names files safely and builds Claude blocks", () => {
    expect(safeName("../../etc/pass wd", text, 0)).toBe("pass-wd.txt");
    expect(safeName(undefined, voice, 2)).toBe("audio-3.wav");
    expect(imageFileNames([image, pdf])).toEqual(["image-1.png", "2-spec.pdf"]);
    expect(claudeBlock(pdf)).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.data }, title: "spec.pdf" });
    expect(claudeBlock(image)).toMatchObject({ type: "image" });
  });
});

describe("attachments in a session", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });

  const setup = (audio: boolean, embedded = false) => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: { ...(audio ? { FAKE_ACP_AUDIO: "1" } : {}), ...(embedded ? { FAKE_ACP_EMBEDDED: "1" } : {}) }, enabled: true });
    mgr = new SessionManager(store);
    mgr.transcribeAudio = async () => "deploy on friday";
    return mgr;
  };
  const reply = async (m: SessionManager, id: string) =>
    (await waitFor(async () => (await m.open(id)).items.find((i) => i.type === "assistant" && i.text.startsWith("blocks:")))) as { text: string };

  it("sends audio as an ACP audio block when the agent takes audio", async () => {
    const m = setup(true);
    const s = await m.create({ agentId: "fake", cwd: tmp(), prompt: "blocks?", images: [voice, image] });
    expect((await reply(m, s.id)).text).toBe("blocks: audio:audio/wav image:image/png text | blocks?");
  });

  it("sends a voice note's transcript and file to an agent that can't hear, and the transcript shows how", async () => {
    const m = setup(false);
    const cwd = tmp();
    const s = await m.create({ agentId: "fake", cwd, prompt: "blocks?", images: [voice, pdf] });
    const r = await reply(m, s.id);
    expect(r.text).toMatch(/^blocks: text \| blocks\?\n\n<attachments>\n- Voice note "note\.wav"; its speech: "deploy on friday"; file: \.somnio\/attachments\/.*note\.wav\n- PDF "spec\.pdf": saved at \.somnio\/attachments\/.*spec\.pdf/);
    const user = (await m.open(s.id)).items.find((i) => i.type === "user") as { text: string; images: Attachment[] };
    // The transcript keeps what was typed, with each attachment marked.
    expect(user.text).toBe("blocks?");
    expect(user.images.map((a) => [a.via, a.data])).toEqual([
      ["transcript", ""],
      ["file", ""],
    ]);
    expect(fs.readdirSync(path.join(cwd, ATTACHMENTS_DIR)).filter((f) => f !== ".gitignore")).toHaveLength(2);
  });

  it("embeds PDFs and text files for an agent that takes embedded context, and saves them too", async () => {
    const m = setup(false, true);
    const cwd = tmp();
    const s = await m.create({ agentId: "fake", cwd, prompt: "blocks?", images: [pdf, text] });
    const r = await reply(m, s.id);
    expect(r.text).toMatch(/^blocks: resource:application\/pdf:blob:[\w-]+spec\.pdf resource:text\/plain:text:[\w-]+notes\.txt text \| blocks\?\n\n<attachments>\n- PDF "spec\.pdf": attached; also saved at \.somnio\/attachments\//);
    const user = (await m.open(s.id)).items.find((i) => i.type === "user") as { images: Attachment[] };
    expect(user.images.map((a) => a.via)).toEqual(["native", "native"]);
  });
});
