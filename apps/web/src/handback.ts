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

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
/** As the server counts: scripts without spaces count two characters as a word. */
const words = (s: string) => s.replace(CJK, " ").split(/\s+/).filter(Boolean).length + Math.ceil((s.match(CJK)?.length ?? 0) / 2);
/** How long "none to make" holds before the turn is asked for again (helpers turned on meanwhile, say). */
export const NONE_MS = 5 * 60_000;
/** Handbacks by session, turn and answer; a null (none to make) until `until`. */
const cache = new Map<string, { h: Handback; until?: number }>();
const asking = new Map<string, Promise<Handback>>();

/** Whether an answer is long enough to get a handback. */
export const wantsHandback = (text: string) => words(text) >= HANDBACK_MIN_WORDS;

function cached(key: string): { h: Handback } | undefined {
  const c = cache.get(key);
  if (!c) return undefined;
  if (c.until !== undefined && c.until <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return c;
}

/**
 * The handback for a turn's answer, asked for once; null while there is none. A failed call (no
 * connection, the server busy) is not kept, so the next showing asks again; "none to make" is kept
 * for NONE_MS.
 */
export function askHandback(call: (p: { id: string; turn: string; text: string }) => Promise<Handback>, sessionId: string, turn: string, text: string): Promise<Handback> {
  const key = `${sessionId}\0${turn}\0${text}`;
  const have = cached(key);
  if (have) return Promise.resolve(have.h);
  let p = asking.get(key);
  if (!p) {
    p = call({ id: sessionId, turn, text })
      .then(
        (h) => {
          cache.set(key, h ? { h } : { h, until: Date.now() + NONE_MS });
          while (cache.size > MAX) cache.delete(cache.keys().next().value!);
          return h;
        },
        () => null,
      )
      .finally(() => asking.delete(key));
    asking.set(key, p);
  }
  return p;
}

/** A known handback for a turn's answer, without asking. */
export const knownHandback = (sessionId: string, turn: string, text: string): Handback => cached(`${sessionId}\0${turn}\0${text}`)?.h ?? null;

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
