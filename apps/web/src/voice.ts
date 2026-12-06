/** Microphone capture for dictation: records, then hands back 16 kHz mono WAV (what every engine accepts). */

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

export interface Recording {
  /** Stop and get the WAV (base64), or null when nothing was captured. */
  stop(): Promise<string | null>;
  cancel(): void;
}

export async function record(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.start();
  const release = () => stream.getTracks().forEach((t) => t.stop());
  return {
    cancel: () => {
      if (rec.state !== "inactive") rec.stop();
      release();
    },
    stop: () =>
      new Promise((resolve, reject) => {
        rec.onstop = async () => {
          release();
          try {
            const blob = new Blob(chunks, { type: rec.mimeType });
            if (!blob.size) return resolve(null);
            // Closed right after: browsers allow only a few live AudioContexts per page.
            const ctx = new AudioContext();
            let decoded: AudioBuffer;
            try {
              decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
            } finally {
              void ctx.close();
            }
            // Resample to 16 kHz mono by rendering offline.
            const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * RATE), RATE);
            const src = off.createBufferSource();
            src.buffer = decoded;
            src.connect(off.destination);
            src.start();
            const pcm = (await off.startRendering()).getChannelData(0);
            resolve(pcm.length ? toBase64(encodeWav(pcm)) : null);
          } catch (e) {
            reject(e);
          }
        };
        rec.stop();
      }),
  };
}
