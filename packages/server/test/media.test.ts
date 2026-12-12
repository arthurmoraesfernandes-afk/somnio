import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Attachment } from "@somnio/protocol";

import { claudeBlock, claudeMedia } from "../src/drivers/claude.js";
import { claudeSettingsLayers } from "../src/drivers/claudeDefaults.js";
import { codexImage } from "../src/drivers/codex.js";
import { imageFileNames } from "../src/cloud-images.js";
import { ATTACHMENTS_DIR, deliverMedia, forTranscript, needsFallback, safeName } from "../src/media.js";
import { resolveCommand } from "../src/proc.js";
import { SessionManager } from "../src/sessions.js";
import { transcribe } from "../src/voice.js";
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

describe("large local files, sent by their path", () => {
  const onDisk = (name: string, bytes: Buffer) => {
    const file = path.join(tmp(), name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const png = Buffer.from(PNG, "base64");

  it("reads a file the session takes natively, so its block is never empty", async () => {
    const file = onDisk("big.png", png);
    const att: Attachment = { mediaType: "image/png", data: "", name: "big.png", path: file, size: png.length };
    expect(needsFallback([att], { image: true })).toBe(true);
    const m = await deliverMedia([att], { image: true }, { cwd: tmp(), env });
    expect(m.native).toHaveLength(1);
    expect(m.native[0]!.data).toBe(PNG);
    expect(m.shown[0]!.via).toBe("native");
    expect(claudeBlock(m.native[0]!)).toMatchObject({ type: "image", source: { data: PNG } });
  });

  it("leaves an image on disk for a CLI that opens it itself (Codex localImage)", async () => {
    const file = onDisk("big.png", png);
    const att: Attachment = { mediaType: "image/png", data: "", name: "big.png", path: file };
    const m = await deliverMedia([att], { image: true, imagePath: true }, { cwd: tmp(), env });
    expect(m.native).toEqual([att]);
    expect(codexImage(m.native[0]!)).toEqual({ type: "localImage", path: file });
    expect(codexImage(image)).toEqual({ type: "image", url: `data:image/png;base64,${PNG}` });
  });

  it("keeps a local Claude image within what one image block holds", async () => {
    const support = claudeMedia({});
    // 10 MB (decimal, as the docs mean it) once base64-encoded; 5 MB on Bedrock.
    expect(support.limit?.image).toBe(7_500_000);
    expect(claudeMedia({ CLAUDE_CODE_USE_BEDROCK: "1" }).limit?.image).toBe(3_750_000);
    // 7.4 MiB is under 10 MiB encoded but over 10 MB: it no longer goes as a block the API refuses.
    expect(Math.ceil((7.4 * 1024 * 1024) / 3) * 4).toBeGreaterThan(10_000_000);
    expect(7.4 * 1024 * 1024).toBeGreaterThan(support.limit!.image!);
    // An 8 MB screenshot (over 10 MB as base64) is saved for the agent to open, not sent as a block it would refuse.
    const big = { mediaType: "image/png", data: Buffer.alloc(8 * 1024 * 1024, 1).toString("base64"), name: "huge.png" };
    const small = { mediaType: "image/png", data: PNG, name: "small.png" };
    const m = await deliverMedia([big, small], support, { cwd: tmp(), env: {} });
    expect(m.native.map((a) => a.name)).toEqual(["small.png"]);
    expect(m.note).toContain("huge.png");
  });

  it("reads Bedrock from Claude Code's settings files, which override the environment", () => {
    const conf = tmp();
    const cwd = tmp();
    const layers = () => claudeSettingsLayers({ CLAUDE_CONFIG_DIR: conf }, cwd, undefined, "linux");
    expect(claudeMedia({}, layers()).limit?.image).toBe(7_500_000);
    // Somnio's home for Claude (CLAUDE_CONFIG_DIR) holds the user settings.
    fs.writeFileSync(path.join(conf, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
    expect(claudeMedia({}, layers()).limit?.image).toBe(3_750_000);
    // A project's local settings win over the user's, and both over the shell.
    fs.mkdirSync(path.join(cwd, ".claude"));
    fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "" } }));
    expect(claudeMedia({ CLAUDE_CODE_USE_BEDROCK: "1" }, layers()).limit?.image).toBe(7_500_000);
    fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "true" } }));
    expect(claudeMedia({ CLAUDE_CODE_USE_BEDROCK: "0" }, layers()).limit?.image).toBe(3_750_000);
  });

  it("saves a file above the vendor's limit instead of sending it natively", async () => {
    const cwd = tmp();
    const file = onDisk("book.pdf", Buffer.alloc(4096, 1));
    // The size the client states is not trusted: the file on disk is measured.
    const att: Attachment = { mediaType: "application/pdf", data: "", name: "book.pdf", path: file, size: 10 };
    const support = { image: true, pdf: true, limit: { pdf: 1024, image: 16 } };
    const m = await deliverMedia([att, image], support, { cwd, env });
    expect(m.native).toEqual([]);
    expect(m.shown.map((a) => [a.via, a.data])).toEqual([["file", ""], ["file", PNG]]);
    expect(m.note).toMatch(/PDF "book\.pdf": saved at \.somnio\/attachments\/.*book\.pdf/);
    expect(fs.readFileSync(path.join(cwd, m.shown[0]!.placed!)).length).toBe(4096);
    // Under the limit it goes as a document, read from disk.
    const ok = await deliverMedia([att], { pdf: true }, { cwd, env });
    expect(Buffer.from(ok.native[0]!.data, "base64").length).toBe(4096);
  });

  it("turns an unreadable file into an error on the attachment; the rest of the message still goes", async () => {
    const missing: Attachment = { mediaType: "image/png", data: "", name: "gone.png", path: path.join(tmp(), "gone.png") };
    const gone: Attachment = { mediaType: "audio/wav", data: "", name: "gone.wav", path: path.join(tmp(), "gone.wav") };
    const m = await deliverMedia([missing, image, gone], { image: true }, { cwd: tmp(), env, transcribe: async () => "x" });
    expect(m.native).toEqual([image]);
    expect(m.shown[0]!.error).toMatch(/not attached/);
    expect(m.shown[2]!.error).toBeTruthy();
    expect(m.note).toContain('"gone.png": could not be delivered');
  });

  it("hands a driver that places files the path, never the bytes", async () => {
    const file = onDisk("data.bin", Buffer.alloc(2048, 7));
    const att: Attachment = { mediaType: "application/octet-stream", data: "", name: "data.bin", path: file };
    const m = await deliverMedia([att], { file: true }, { cwd: tmp(), env });
    expect(m.native).toEqual([att]);
  });

  it("stops at once when cancelled", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(deliverMedia([voice], {}, { cwd: tmp(), env, signal: abort.signal })).rejects.toThrow("Cancelled");
  });

  it("keeps images to show in the transcript and drops other data", () => {
    expect(forTranscript(image)).toBe(image);
    expect(forTranscript(voice)).toMatchObject({ data: "", size: Buffer.from(voice.data, "base64").length });
  });
});

describe("the order and fate of messages with attachments", () => {
  let mgr: SessionManager | undefined;
  afterEach(async () => {
    await mgr?.shutdown();
    mgr = undefined;
  });
  /** A session of the fake agent whose transcription waits until release() is called. */
  const setup = async (audio = false) => {
    const store = tempStore();
    store.saveAgent({ id: "fake", name: "Fake", driver: "acp", command: process.execPath, args: [path.join(fixtures, "fake-acp.mjs")], env: audio ? { FAKE_ACP_AUDIO: "1" } : {}, enabled: true });
    const m = (mgr = new SessionManager(store));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    let signal: AbortSignal | undefined;
    m.transcribeAudio = async (_audio, sig) => {
      asked++;
      signal = sig;
      await gate;
      return "deploy on friday";
    };
    const s = await m.create({ agentId: "fake", cwd: tmp() });
    await waitFor(async () => (await m.open(s.id)).summary.status === "idle");
    return { m, id: s.id, release, asked: () => asked, signal: () => signal };
  };
  const items = async (m: SessionManager, id: string) => (await m.open(id)).items;
  const replies = async (m: SessionManager, id: string) => (await items(m, id)).filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text);

  it("sends a path-only image with its bytes", async () => {
    const { m, id } = await setup();
    const file = path.join(tmp(), "big.png");
    fs.writeFileSync(file, Buffer.from(PNG, "base64"));
    await m.send(id, "sizes?", [{ mediaType: "image/png", data: "", name: "big.png", path: file }]);
    await waitFor(async () => (await replies(m, id)).some((t) => t.startsWith("sizes:")));
    expect(await replies(m, id)).toContain(`sizes: image:${PNG.length}`);
  });

  it("keeps a follow-up behind a message whose attachment is still being transcribed", async () => {
    const { m, id, release, asked } = await setup();
    await m.send(id, "blocks? one", [voice]);
    await m.send(id, "blocks? two");
    await waitFor(() => asked() === 1);
    await new Promise((r) => setTimeout(r, 150));
    // Neither went yet: the second waits its turn.
    expect(await replies(m, id)).toEqual([]);
    release();
    await waitFor(async () => (await replies(m, id)).length === 2);
    const got = await replies(m, id);
    expect(got[0]).toMatch(/^blocks: text \| blocks\? one\n\n<attachments>/);
    expect(got[1]).toBe("blocks: text | blocks? two");
  });

  it("does not send a message stopped while its attachment was being prepared", async () => {
    const { m, id, release, asked } = await setup();
    await m.send(id, "blocks? one", [voice]);
    await m.send(id, "blocks? two");
    await waitFor(() => asked() === 1);
    await m.interrupt(id);
    release();
    await waitFor(async () => (await items(m, id)).filter((i) => i.type === "notice" && i.text === "Stopped before the message was sent").length === 2);
    await waitFor(async () => (await m.open(id)).summary.status === "idle");
    await new Promise((r) => setTimeout(r, 150));
    expect(await replies(m, id)).toEqual([]);
    // The session goes on: the next message is sent as usual.
    await m.send(id, "blocks? three");
    await waitFor(async () => (await replies(m, id)).length === 1);
    expect(await replies(m, id)).toEqual(["blocks: text | blocks? three"]);
  });

  it("cancels a transcription under way when the person stops", async () => {
    const { m, id, asked, signal } = await setup();
    await m.send(id, "blocks? one", [voice]);
    await waitFor(() => asked() === 1);
    expect(signal()?.aborted).toBe(false);
    // Never released: Stop alone ends the wait, and the engine is told to stop.
    await m.interrupt(id);
    expect(signal()?.aborted).toBe(true);
    await waitFor(async () => (await items(m, id)).some((i) => i.type === "notice" && i.text === "Stopped before the message was sent"));
    await waitFor(async () => (await m.open(id)).summary.status === "idle");
    expect(await replies(m, id)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("stops a local speech engine when its transcription is cancelled", async () => {
    const dir = tmp();
    const engine = path.join(dir, "slow-whisper");
    fs.writeFileSync(engine, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 200);
    await expect(transcribe(Buffer.from("RIFF0000WAVE").toString("base64"), engine, { PATH: process.env.PATH ?? "" }, undefined, false, [], stop.signal)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("says so when the driver was replaced before the message could go", async () => {
    const { m, id, release, asked } = await setup();
    await m.send(id, "blocks? one", [voice]);
    await waitFor(() => asked() === 1);
    await m.close(id);
    release();
    await waitFor(async () => (await items(m, id)).some((i) => i.type === "notice" && i.text === "Message not sent: the session restarted"));
    expect(await replies(m, id)).toEqual([]);
  });

  it("drops the data of sent attachments from the transcript when no fallback ran", async () => {
    const { m, id } = await setup(true);
    await m.send(id, "blocks?", [voice, image]);
    await waitFor(async () => (await replies(m, id)).length === 1);
    expect(await replies(m, id)).toEqual(["blocks: audio:audio/wav image:image/png text | blocks?"]);
    const user = (await waitFor(async () => {
      const u = (await items(m, id)).find((i) => i.type === "user") as { images: Attachment[] };
      return u.images[0]!.via ? u : undefined;
    })) as { images: Attachment[] };
    expect(user.images.map((a) => [a.via, a.data])).toEqual([
      ["native", ""],
      ["native", PNG],
    ]);
    expect(user.images[0]!.size).toBe(Buffer.from(voice.data, "base64").length);
  });
});
