import type { NotifySound } from "@somnio/protocol";

/** Notes of each sound Somnio plays itself: frequency (Hz), start and length (s). */
const NOTES: Record<Exclude<NotifySound, "system" | "none">, [number, number, number][]> = {
  chime: [
    [880, 0, 0.18],
    [1318.5, 0.12, 0.32],
  ],
  ping: [[1567.98, 0, 0.22]],
  soft: [[523.25, 0, 0.35]],
};

let ctx: AudioContext | undefined;

/** Plays a notification sound through the page's audio; "system" and "none" play nothing here. */
export function playSound(sound: NotifySound): void {
  if (sound === "system" || sound === "none") return;
  const Ctx = typeof window === "undefined" ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctx) return;
  try {
    ctx ??= new Ctx();
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const t0 = ctx.currentTime + 0.01;
    for (const [freq, start, len] of NOTES[sound]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + start);
      gain.gain.exponentialRampToValueAtTime(0.18, t0 + start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + len);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + start);
      osc.stop(t0 + start + len + 0.02);
    }
  } catch {
    // No audio device: stay silent.
  }
}
