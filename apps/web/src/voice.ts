/** Microphone capture for dictation: a live transcript while you speak, and 16 kHz mono WAV (what every engine accepts) at the end. */

const RATE = 16000;

/** Encode mono float samples as 16-bit PCM WAV. */
export function encodeWav(samples: Float32Array, rate = RATE): Uint8Array {
  const out = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const str = (o: number, s: string) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  out.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true); // PCM
  out.setUint16(22, 1, true); // mono
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  str(36, "data");
  out.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Uint8Array(out.buffer);
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Linear resampling to 16 kHz: plenty for speech, and works whatever rate the sound card runs at. */
export function resample(input: Float32Array, from: number, to = RATE): Float32Array {
  if (from === to) return input.slice();
  const out = new Float32Array(Math.floor((input.length * to) / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = (input[j] ?? 0) * (1 - f) + (input[j + 1] ?? input[j] ?? 0) * f;
  }
  return out;
}

const rms = (a: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / (a.length || 1));
};

/** Audio frames (16 kHz) and their loudness, from which the live transcript cuts its pieces. */
export class Tape {
  private frames: Float32Array[] = [];
  private loud: number[] = [];
  length = 0;
  private floor = Infinity;

  push(frame: Float32Array) {
    this.frames.push(frame);
    const level = rms(frame);
    this.loud.push(level);
    this.floor = Math.min(this.floor, Math.max(level, 0.001));
    this.length += frame.length;
  }

  /** Samples [from, to) as one array. */
  slice(from: number, to = this.length): Float32Array {
    const out = new Float32Array(Math.max(0, to - from));
    let at = 0;
    for (const f of this.frames) {
      const a = Math.max(from - at, 0);
      const b = Math.min(to - at, f.length);
      if (b > a) out.set(f.subarray(a, b), at + a - from);
      at += f.length;
      if (at >= to) break;
    }
    return out;
  }

  /** Whether the samples [from, to) hold no speech: every frame near the room's noise floor. */
  quiet(from: number, to = this.length): boolean {
    // Clamped: a recording that opens with speech must not take that speech for the noise floor.
    const gate = Math.min(Math.max(this.floor * 3, 0.01), 0.03);
    let at = 0;
    for (let i = 0; i < this.frames.length; i++) {
      const len = this.frames[i]!.length;
      if (at + len > from && at < to && this.loud[i]! > gate) return false;
      at += len;
    }
    return true;
  }
}

/**
 * Live dictation: the transcript so far, revised while you speak. The audio since the last pause
 * is sent again every time the previous request answers and at least `step` more audio came in,
 * so the newest words get rewritten as more context arrives. A pause after a few seconds of speech
 * (or a long stretch without one) fixes that piece and starts the next, so each request stays
 * short. Stop sends nothing live: the whole recording is transcribed once more for the final text.
 */
export class LiveTranscript {
  private tape = new Tape();
  private start = 0;
  private sentTo = 0;
  private busy = false;
  private done: string[] = [];
  private live = "";
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly transcribe: (wavBase64: string) => Promise<string>,
    private readonly onText: (text: string) => void,
    private readonly opts = { step: RATE * 0.8, pause: RATE * 0.6, minPiece: RATE * 4, maxPiece: RATE * 25 }
  ) {}

  get text(): string {
    return [...this.done, this.live].filter(Boolean).join(" ");
  }

  get samples(): number {
    return this.tape.length;
  }

  push(frame: Float32Array) {
    if (this.stopped) return;
    this.tape.push(frame);
    void this.tick();
  }

  /** The whole recording as WAV (base64), or null when it holds no sound; live updates stop. */
  stop(): string | null {
    this.stopped = true;
    if (!this.tape.length || this.tape.quiet(0)) return null;
    return toBase64(encodeWav(this.tape.slice(0)));
  }

  private async tick() {
    const end = this.tape.length;
    if (this.busy || this.stopped || this.failures >= 3 || end - this.sentTo < this.opts.step) return;
    if (this.tape.quiet(this.start, end)) {
      // Nothing said since the last piece: nothing to send (and no "Thank you." from a whisper).
      this.sentTo = end;
      if (!this.live) this.start = end;
      return;
    }
    this.busy = true;
    this.sentTo = end;
    try {
      const text = (await this.transcribe(toBase64(encodeWav(this.tape.slice(this.start, end))))).trim();
      if (this.stopped) return;
      this.failures = 0;
      this.live = text;
      const piece = end - this.start;
      const paused = piece >= this.opts.minPiece && this.tape.quiet(end - this.opts.pause, end);
      if (paused || piece >= this.opts.maxPiece) {
        if (text) this.done.push(text);
        this.live = "";
        this.start = end;
      }
      this.onText(this.text);
    } catch {
      this.failures++;
    } finally {
      this.busy = false;
    }
    void this.tick();
  }
}

export interface Listening {
  live: LiveTranscript;
  /** Stop the microphone; the whole recording as WAV (base64), or null when nothing was said. */
  stop(): string | null;
  cancel(): void;
}

/** Opens the microphone and feeds a LiveTranscript with 16 kHz frames as they come in. */
export async function listen(transcribe: (wavBase64: string) => Promise<string>, onText: (text: string) => void): Promise<Listening> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const ctx = new AudioContext();
  // A slow permission prompt can use up the click's activation and leave the context suspended.
  await ctx.resume().catch(() => undefined);
  const src = ctx.createMediaStreamSource(stream);
  // ScriptProcessor: deprecated, but needs no worklet module file and runs in every Chromium.
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  const live = new LiveTranscript(transcribe, onText);
  node.onaudioprocess = (e) => live.push(resample(e.inputBuffer.getChannelData(0), ctx.sampleRate));
  src.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);
  const release = () => {
    node.onaudioprocess = null;
    src.disconnect();
    node.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close();
  };
  return {
    live,
    stop: () => {
      release();
      return live.stop();
    },
    cancel: () => {
      live.stop();
      release();
    },
  };
}
