import type { Delivery, ImageAttachment } from "@somnio/protocol";

import { backendId } from "./rpc";

/** A message sent but not yet answered by the server. */
export interface OutboxEntry {
  /** Instance id of the backend the message was sent to. */
  backend: string;
  /** Enqueue order (time-based), so a replay sends messages in the order they were written. */
  seq: number;
  sessionId: string;
  clientId: string;
  text: string;
  images?: ImageAttachment[];
  /** Sent while a turn ran: queued for after it, or steering it. */
  delivery?: Delivery;
}

interface Row extends OutboxEntry {
  key: string;
}

/**
 * Unanswered sends, one IndexedDB record each, keyed by backend identity and client id: tabs never
 * rewrite each other's records, and a page connected to another backend never sees them.
 */
const STORE = "outbox";
let db: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("somnio", 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "key" }).createIndex("backend", "backend");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Storage unavailable"));
  });
  db.catch(() => (db = null));
  return db;
}

async function tx(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest | void): Promise<unknown> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = t.onabort = () => reject(t.error ?? new Error("Storage failed"));
  });
}

/** The identity (server.info instanceId) of the backend this page is connected to, once verified. */
let scope: string | null = null;
/** null forgets it (disconnected): the next connection must prove its identity again. */
export function setOutboxScope(instanceId: string | undefined | null): void {
  scope = instanceId === null ? null : instanceId || backendId;
}
export function outboxScope(): string | null {
  return scope;
}

/** Each record is bound to the backend it was written for; it is only ever sent to or cleared for that one. */
const keyOf = (backend: string, clientId: string) => `${backend}\n${clientId}`;

/** Resolves once the entry is committed; rejects (so the caller keeps the input) when it can't be. */
export async function outboxAdd(e: OutboxEntry): Promise<void> {
  const row: Row = { ...e, key: keyOf(e.backend, e.clientId) };
  await tx("readwrite", (s) => s.put(row));
}

/** False when the record could not be cleared (it may then be replayed by a later page). */
export async function outboxRemove(e: OutboxEntry): Promise<boolean> {
  return tx("readwrite", (s) => s.delete(keyOf(e.backend, e.clientId))).then(
    () => true,
    () => false
  );
}

/** Rejects when storage can't be read, so the caller can retry instead of silently skipping. */
export async function outboxList(backend: string): Promise<OutboxEntry[]> {
  const rows = (await tx("readonly", (s) => s.index("backend").getAll(backend))) as Row[];
  return rows
    .map(({ backend, seq, sessionId, clientId, text, images, delivery }) => ({ backend, seq: Number(seq) || 0, sessionId, clientId, text, images, ...(delivery ? { delivery } : {}) }))
    .sort((a, b) => a.seq - b.seq || a.clientId.localeCompare(b.clientId));
}

/** The server closes a socket on frames over 64 MiB; a message near that would reconnect forever. */
const MAX_FRAME_BYTES = 48 * 1024 * 1024;
/** Measured as the sessions.send frame's UTF-8 bytes on the wire, the unit the server limits. */
export function tooLarge(e: OutboxEntry): boolean {
  const frame = JSON.stringify({ id: Number.MAX_SAFE_INTEGER, method: "sessions.send", params: { id: e.sessionId, text: e.text, images: e.images, clientId: e.clientId, backend: e.backend, delivery: e.delivery } });
  return new Blob([frame]).size > MAX_FRAME_BYTES;
}
