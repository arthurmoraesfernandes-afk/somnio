import fs from "node:fs";
import path from "node:path";

import { validVendorValue, vendorSettingsFor, type AgentProfile, type VendorSettingValue, type VendorSettingsSpec, type VendorSettingsState } from "@somnio/protocol";

import { harnessSpecs } from "./harness.js";
import { tomlValue } from "./profile.js";

/**
 * Reads and writes the settings Somnio offers for each vendor CLI (VENDOR_SETTINGS): keys in the
 * CLI's own settings file, in its current home, and variables in the agent's environment. Only
 * the keys being changed are touched; the rest of the file stays as the user or the CLI left it.
 */

/** The CLI's user settings file named by the spec, in the home the CLI runs from. */
export function settingsFile(spec: VendorSettingsSpec, profile: AgentProfile, env: Record<string, string | undefined>): string | undefined {
  return harnessSpecs(profile, env, undefined).find((s) => s.kind === "settings" && s.scope === "user" && !s.folder && path.basename(s.path) === spec.file)?.path;
}

export interface ReadResult {
  values: Record<string, VendorSettingValue>;
  error?: string;
}

/** The catalog keys present in the settings file. */
export function readFileValues(spec: VendorSettingsSpec, file: string | undefined): ReadResult {
  const values: Record<string, VendorSettingValue> = {};
  if (!file) return { values };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return { values };
    return { values, error: String(e?.message ?? e) };
  }
  const keys = spec.settings.filter((s) => !s.env).map((s) => s.key);
  try {
    const doc = parseDoc(spec, text);
    for (const k of keys) {
      const v = doc.get(k);
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") values[k] = v;
    }
    return { values };
  } catch (e: any) {
    return { values, error: `Can't read ${path.basename(file)}: ${String(e?.message ?? e)}` };
  }
}

/** Sets (or, with null, removes) catalog keys in the settings file. Refuses a file it can't parse. */
export function writeFileValues(spec: VendorSettingsSpec, file: string, changes: Record<string, VendorSettingValue | null>): void {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
  }
  const doc = parseDoc(spec, text);
  for (const [k, v] of Object.entries(changes)) doc.set(k, v);
  const out = doc.text();
  if (out === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, file);
}

/** Checks a change set against the catalog: known keys, fixed values. Returns the file and env parts. */
export function splitChanges(spec: VendorSettingsSpec, changes: Record<string, unknown>): { file: Record<string, VendorSettingValue | null>; env: Record<string, string | null> } {
  const file: Record<string, VendorSettingValue | null> = {};
  const env: Record<string, string | null> = {};
  if (!changes || typeof changes !== "object") throw new Error("Invalid settings");
  for (const [k, v] of Object.entries(changes)) {
    const s = spec.settings.find((x) => x.key === k);
    if (!s) throw new Error(`Unknown setting ${k}`);
    if (v !== null && !validVendorValue(s, v)) throw new Error(`Invalid value for ${s.label}`);
    if (s.env) env[k] = v === null ? null : String(v);
    else file[k] = v as VendorSettingValue | null;
  }
  return { file, env };
}

/** The whole state the settings page shows. */
export function readState(profile: AgentProfile, cliEnv: Record<string, string | undefined>, inheritedEnv: Record<string, string | undefined>): VendorSettingsState {
  const spec = vendorSettingsFor(profile);
  if (!spec) return { vendor: "", values: {}, inherited: {} };
  const file = settingsFile(spec, profile, cliEnv);
  const r = readFileValues(spec, file);
  const values = { ...r.values };
  const inherited: Record<string, string> = {};
  for (const s of spec.settings) {
    if (!s.env) continue;
    const own = profile.env[s.key];
    if (own !== undefined && own !== "") values[s.key] = own;
    const up = inheritedEnv[s.key];
    if (typeof up === "string" && up !== "") inherited[s.key] = up;
  }
  return { vendor: spec.vendor, file, fileError: r.error, values, inherited };
}

// ---------------------------------------------------------------------------------------------
// Documents: one small editor per format.

interface Doc {
  get(key: string): unknown;
  set(key: string, value: VendorSettingValue | null): void;
  text(): string;
}

function parseDoc(spec: VendorSettingsSpec, text: string): Doc {
  if (spec.format === "json") return jsonDoc(text, !!spec.flat);
  if (spec.format === "toml") return tomlDoc(text);
  return yamlDoc(text);
}

function jsonDoc(text: string, flat: boolean): Doc {
  const root: Record<string, any> = text.trim() ? JSON.parse(text) : {};
  if (!root || typeof root !== "object" || Array.isArray(root)) throw new Error("not a JSON object");
  const parts = (k: string) => (flat ? [k] : k.split("."));
  return {
    get(key) {
      let cur: any = root;
      for (const p of parts(key)) {
        if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, p)) return undefined;
        cur = cur[p];
      }
      return cur;
    },
    set(key, value) {
      const ps = parts(key);
      const chain: Record<string, any>[] = [root];
      let cur: Record<string, any> = root;
      for (const p of ps.slice(0, -1)) {
        if (!cur[p] || typeof cur[p] !== "object" || Array.isArray(cur[p])) {
          if (value === null) return;
          if (Object.hasOwn(cur, p)) throw new Error(`${p} is not an object`);
          cur[p] = {};
        }
        cur = cur[p];
        chain.push(cur);
      }
      const leaf = ps[ps.length - 1]!;
      if (value === null) {
        delete cur[leaf];
        // Drop the objects this left empty.
        for (let i = chain.length - 1; i > 0 && !Object.keys(chain[i]!).length; i--) delete chain[i - 1]![ps[i - 1]!];
      } else cur[leaf] = value;
    },
    text: () => (Object.keys(root).length || text.trim() ? `${JSON.stringify(root, null, 2)}\n` : ""),
  };
}

const BARE = /^[A-Za-z0-9_-]+$/;
const quoteKey = (k: string) => (BARE.test(k) ? k : JSON.stringify(k));
const scalar = (v: VendorSettingValue) => (typeof v === "string" ? JSON.stringify(v) : String(v));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A TOML table header's name, without spaces or quotes ("[ a . \"b\" ]" -> "a.b"); arrays of tables give null. */
function headerName(line: string): string | null | undefined {
  const t = line.trim();
  if (t.startsWith("[[")) return null;
  if (!t.startsWith("[")) return undefined;
  const m = /^\[([^\]]*)\]\s*(#.*)?$/.exec(t);
  if (!m) return null;
  return m[1]!
    .split(".")
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
    .join(".");
}

/**
 * Edits scalar keys of a TOML file line by line, so comments, order and every other table stay as
 * they are. A key is found as `leaf = …` under `[table]`, or as a dotted key under a parent table.
 */
function tomlDoc(input: string): Doc {
  const lines = input ? input.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const eol = input.includes("\r\n") ? "\r\n" : "\n";

  /** Each line's table (undefined inside arrays of tables, which are never edited). */
  const tables = (): (string | undefined)[] => {
    const out: (string | undefined)[] = [];
    let cur: string | undefined = "";
    for (const l of lines) {
      const h = headerName(l);
      if (h !== undefined) cur = h ?? undefined;
      out.push(h === undefined ? cur : undefined);
    }
    return out;
  };
  const find = (key: string): { index: number; raw: string } | null => {
    const t = tables();
    for (let i = 0; i < lines.length; i++) {
      const table = t[i];
      if (table === undefined) continue;
      const prefix = table ? `${table}.` : "";
      if (!key.startsWith(prefix)) continue;
      const rel = key.slice(prefix.length);
      const re = new RegExp(`^\\s*${rel.split(".").map((p) => `(?:${escapeRe(p)}|"${escapeRe(p)}")`).join("\\s*\\.\\s*")}\\s*=(.*)$`);
      const m = re.exec(lines[i]!);
      if (m) return { index: i, raw: m[1]! };
    }
    return null;
  };
  const valueOf = (raw: string): unknown => {
    // A trailing comment ends the value unless it is inside a string.
    const v = raw.trim();
    try {
      return tomlValue(v);
    } catch {
      const cut = v.replace(/\s+#[^"']*$/, "");
      return tomlValue(cut);
    }
  };

  return {
    get(key) {
      const f = find(key);
      if (!f) return undefined;
      try {
        return valueOf(f.raw);
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      const f = find(key);
      if (f) {
        try {
          valueOf(f.raw);
        } catch {
          throw new Error(`${key} spans several lines; edit it in the harness editor`);
        }
        if (value === null) lines.splice(f.index, 1);
        else {
          const indent = /^\s*/.exec(lines[f.index]!)![0];
          const name = lines[f.index]!.slice(indent.length).split("=")[0]!.trimEnd();
          lines[f.index] = `${indent}${name} = ${scalar(value)}`;
        }
        return;
      }
      if (value === null) return;
      const parts = key.split(".");
      const table = parts.slice(0, -1).join(".");
      const line = `${quoteKey(parts[parts.length - 1]!)} = ${scalar(value)}`;
      const t = tables();
      if (!table) {
        // Top-level keys go before the first table.
        const first = lines.findIndex((l) => headerName(l) !== undefined);
        let at = first < 0 ? lines.length : first;
        while (at > 0 && !lines[at - 1]!.trim()) at--;
        lines.splice(at, 0, line);
        return;
      }
      // The table may already exist without a header: as an inline table (refused, like multi-line
      // values) or through dotted keys under a parent (the new key joins them as a dotted key).
      // Adding a [table] header in either case would make the file invalid TOML.
      for (let i = 0; i < lines.length; i++) {
        const owner = t[i];
        if (owner === undefined) continue;
        const m = /^\s*([A-Za-z0-9_"'. -]+?)\s*=/.exec(lines[i]!);
        if (!m) continue;
        const lhs = m[1]!
          .split(".")
          .map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
          .join(".");
        const full = owner ? `${owner}.${lhs}` : lhs;
        if (table === full || table.startsWith(`${full}.`)) throw new Error(`${full} is an inline table; edit it in the harness editor`);
        if (full.startsWith(`${table}.`) && owner.length < table.length && (owner === "" || table.startsWith(`${owner}.`))) {
          const rel = key.slice(owner ? owner.length + 1 : 0);
          const indent = /^\s*/.exec(lines[i]!)![0];
          lines.splice(i + 1, 0, `${indent}${rel.split(".").map(quoteKey).join(".")} = ${scalar(value)}`);
          return;
        }
      }
      const headerAt = lines.findIndex((l, i) => headerName(l) === table && t[i] === undefined);
      if (headerAt >= 0) {
        let end = headerAt + 1;
        while (end < lines.length && headerName(lines[end]!) === undefined) end++;
        while (end > headerAt + 1 && !lines[end - 1]!.trim()) end--;
        lines.splice(end, 0, line);
        return;
      }
      if (lines.length && lines[lines.length - 1]!.trim()) lines.push("");
      lines.push(`[${table.split(".").map(quoteKey).join(".")}]`, line);
    },
    text: () => (lines.length ? lines.join(eol) + eol : ""),
  };
}

/** Top-level `KEY: value` lines of a YAML file (goose's config.yaml); nested blocks are left alone. */
function yamlDoc(input: string): Doc {
  const lines = input ? input.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const eol = input.includes("\r\n") ? "\r\n" : "\n";
  const find = (key: string) => {
    const re = new RegExp(`^(?:${escapeRe(key)}|"${escapeRe(key)}"|'${escapeRe(key)}'):(?:\\s+(.*))?$`);
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]!);
      if (m) return { index: i, raw: (m[1] ?? "").replace(/\s+#.*$/, "").trim() };
    }
    return null;
  };
  const parse = (raw: string): unknown => {
    if (!raw) return undefined;
    if (/^"/.test(raw)) return JSON.parse(raw);
    if (/^'.*'$/.test(raw)) return raw.slice(1, -1).replace(/''/g, "'");
    if (/^(true|false)$/i.test(raw)) return raw.toLowerCase() === "true";
    if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
    return raw;
  };
  return {
    get: (key) => {
      const f = find(key);
      return f ? parse(f.raw) : undefined;
    },
    set(key, value) {
      const f = find(key);
      if (f && !f.raw && lines[f.index + 1]?.startsWith(" ")) throw new Error(`${key} is a block; edit it in the harness editor`);
      const line = `${key}: ${value === null ? "" : scalar(value)}`;
      if (f) {
        if (value === null) lines.splice(f.index, 1);
        else lines[f.index] = line;
      } else if (value !== null) lines.push(line);
    },
    text: () => (lines.length ? lines.join(eol) + eol : ""),
  };
}
