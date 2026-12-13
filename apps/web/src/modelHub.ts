import { blendedPrice, tokenCount, type ModelInfo, type ModelPrices } from "@somnio/protocol";

/** The hub list's filters: search text, chips and dropdowns. */
export interface HubFilter {
  text?: string;
  vendor?: string;
  /** Input modalities a model must take ("image", "audio", "video", "file"). */
  inputs?: string[];
  /** Output modalities a model must make. */
  outputs?: string[];
  /** Blended price ceiling in USD per million tokens; 0 means free only. */
  maxPrice?: number;
  /** Context window floor in tokens. */
  minContext?: number;
  openWeights?: boolean;
  reasoning?: boolean;
  tools?: boolean;
  /** Only models this agent runs. */
  agent?: string;
}

export type HubSort = "name" | "price" | "context" | "released" | "intelligence";

const has = (list: string[] | undefined, want: string[] | undefined) => !want?.length || want.every((w) => list?.includes(w));

/** The Artificial Analysis Intelligence Index, where a source gives it. */
export function intelligence(m: ModelInfo): number | undefined {
  return m.benchmarks.find((b) => /artificial analysis intelligence index/i.test(b.name))?.score;
}

export function filterModels(models: ModelInfo[], f: HubFilter): ModelInfo[] {
  const words = (f.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((m) => {
    if (f.vendor && m.vendor !== f.vendor) return false;
    if (!has(m.inputModalities?.value, f.inputs)) return false;
    if (!has(m.outputModalities?.value, f.outputs)) return false;
    if (f.maxPrice !== undefined) {
      const p = blendedPrice(m.pricing?.value);
      // Unknown prices don't pass a price filter: nothing is guessed.
      if (p === undefined || p > f.maxPrice) return false;
    }
    if (f.minContext !== undefined && !((m.contextWindow?.value ?? 0) >= f.minContext)) return false;
    if (f.openWeights && m.openWeights?.value !== true) return false;
    if (f.reasoning && m.reasoning?.value !== true) return false;
    if (f.tools && m.tools?.value !== true) return false;
    if (f.agent && !m.runners.some((r) => r.agent === f.agent)) return false;
    if (words.length) {
      const hay = [m.name, m.key, m.vendor, m.family, ...m.ids, ...m.aliases, ...m.runners.map((r) => r.model)].join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** Sorted copy; models a sort knows nothing about go last, by name. */
export function sortModels(models: ModelInfo[], sort: HubSort): ModelInfo[] {
  const byName = (a: ModelInfo, b: ModelInfo) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const metric = (m: ModelInfo): number | undefined => {
    switch (sort) {
      case "price":
        return blendedPrice(m.pricing?.value);
      case "context":
        return m.contextWindow?.value === undefined ? undefined : -m.contextWindow.value;
      case "released":
        return m.released ? -Date.parse(m.released.value) : undefined;
      case "intelligence": {
        const i = intelligence(m);
        return i === undefined ? undefined : -i;
      }
      default:
        return undefined;
    }
  };
  if (sort === "name") return [...models].sort((a, b) => a.vendor.localeCompare(b.vendor) || byName(a, b));
  return [...models].sort((a, b) => {
    const x = metric(a);
    const y = metric(b);
    if (x === undefined || Number.isNaN(x)) return y === undefined || Number.isNaN(y) ? byName(a, b) : 1;
    if (y === undefined || Number.isNaN(y)) return -1;
    return x - y || byName(a, b);
  });
}

/** "$3", "$0.15", "free". */
export function usd(n: number | undefined): string {
  if (n === undefined) return "";
  if (n === 0) return "free";
  if (n >= 100) return `$${Math.round(n)}`;
  if (n >= 1) return `$${Number(n.toFixed(2))}`;
  return `$${Number(n.toPrecision(2))}`;
}

/** "$3 / $15" input/output per million tokens. */
export function priceLine(p: ModelPrices | undefined): string {
  if (!p || (p.input === undefined && p.output === undefined)) return "";
  if (p.input === 0 && p.output === 0) return "free";
  return `${usd(p.input) || "?"} / ${usd(p.output) || "?"}`;
}

export const tokens = (n: number | undefined): string => tokenCount(n);

export const PRICE_STEPS = [0, 1, 5, 15];
export const CONTEXT_STEPS = [32_000, 128_000, 200_000, 400_000, 1_000_000];
