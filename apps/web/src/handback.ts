import { useEffect, useState } from "react";

/**
 * Focus handbacks (the server's sessions.handback): a finished turn's answer retold in plain prose
 * of at most ~500 words, the goal, what was done and what is pending. Asked for once per turn and
 * answer and kept here, bounded; short answers are shown as they are and never asked for.
 */

type Handback = { text: string; engine: string } | null;

/** The server's own floor (packages/server/src/handback.ts): shorter answers get no handback. */
export const HANDBACK_MIN_WORDS = 150;
const MAX = 500;

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const cache = new Map<string, Handback>();
const asking = new Map<string, Promise<Handback>>();

/** Whether an answer is long enough to get a handback. */
export const wantsHandback = (text: string) => words(text) >= HANDBACK_MIN_WORDS;

/** The handback for a turn's answer, asked for once; null while there is none (or none to make). */
export function askHandback(call: (p: { id: string; turn: string; text: string }) => Promise<Handback>, sessionId: string, turn: string, text: string): Promise<Handback> {
  const key = `${sessionId}\0${turn}\0${text}`;
  if (cache.has(key)) return Promise.resolve(cache.get(key)!);
  let p = asking.get(key);
  if (!p) {
    p = call({ id: sessionId, turn, text })
      .catch(() => null)
      .then((h) => {
        cache.set(key, h);
        while (cache.size > MAX) cache.delete(cache.keys().next().value!);
        return h;
      })
      .finally(() => asking.delete(key));
    asking.set(key, p);
  }
  return p;
}

/** A known handback for a turn's answer, without asking. */
export const knownHandback = (sessionId: string, turn: string, text: string): Handback => cache.get(`${sessionId}\0${turn}\0${text}`) ?? null;

/** The handback for a Focus turn's answer: asked for when the turn is shown, null until it comes (or when there is none). */
export function useHandback(call: Parameters<typeof askHandback>[0], sessionId: string, turn: string | undefined, text: string): Handback {
  const [h, setH] = useState<Handback>(() => (turn ? knownHandback(sessionId, turn, text) : null));
  useEffect(() => {
    if (!turn || !wantsHandback(text)) {
      setH(null);
      return;
    }
    let live = true;
    setH(knownHandback(sessionId, turn, text));
    void askHandback(call, sessionId, turn, text).then((got) => live && setH(got));
    return () => {
      live = false;
    };
  }, [call, sessionId, turn, text]);
  return h;
}
