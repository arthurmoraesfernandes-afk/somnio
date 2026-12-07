/**
 * Claude 5.x models write their progress updates between tool calls (the text a person watching
 * should see) as `thinking` blocks. The server tags each one in the block's signature, and Claude
 * Code reads that tag to show those blocks as the reply text they are (`narration_block_indexes`
 * on its SDK assistant frames). This reads the same tag: the signature is a base64 protobuf whose
 * field 2 > field 1 > field 8 holds the block kind, "narration" for a progress update.
 */

/** The bytes of the last length-delimited `field` in a protobuf message, or undefined. */
function field(buf: Uint8Array, want: number): Uint8Array | undefined {
  let at = 0;
  let found: Uint8Array | undefined;
  const varint = (): number | undefined => {
    let n = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (at >= buf.length) return undefined;
      const b = buf[at++]!;
      n += (b & 0x7f) * mul;
      if (b < 0x80) return n;
      mul *= 128;
    }
    return undefined;
  };
  while (at < buf.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const num = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      if (varint() === undefined) return undefined;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const len = varint();
      if (len === undefined || at + len > buf.length) return undefined;
      if (num === want) found = buf.subarray(at, at + len);
      at += len;
    } else return undefined;
    if (at > buf.length) return undefined;
  }
  return found;
}

/** Whether a thinking block's signature marks it as a progress update ("narration"). */
export function isNarrationSignature(signature: unknown): boolean {
  if (typeof signature !== "string" || !signature) return false;
  try {
    const outer = field(Buffer.from(signature, "base64"), 2);
    const inner = outer && field(outer, 1);
    const kind = inner && field(inner, 8);
    return !!kind && Buffer.from(kind).toString("utf8") === "narration";
  } catch {
    return false;
  }
}

/** Indexes of a message's content blocks that are progress updates: the CLI's own list, else the signature tag. */
export function narrationIndexes(content: any[], given?: unknown): Set<number> {
  const out = new Set<number>(Array.isArray(given) ? given.filter((n): n is number => Number.isInteger(n)) : []);
  content.forEach((b, i) => {
    if (b?.type === "thinking" && isNarrationSignature(b.signature)) out.add(i);
  });
  return out;
}
