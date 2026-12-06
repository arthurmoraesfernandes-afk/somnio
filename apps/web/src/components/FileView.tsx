import { Copy, ExternalLink, FileText, FolderOpen, X } from "lucide-react";
import { useEffect, useState } from "react";

import type { FileContent } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, toast } from "../store";
import { IconButton, baseName } from "./ui";
import { Markdown } from "./Transcript";

/** highlight.js names for extensions whose name it doesn't know as an alias. */
const LANG: Record<string, string> = { mjs: "js", cjs: "js", jsx: "js", tsx: "ts", mts: "ts", cts: "ts", yml: "yaml", htm: "xml", html: "xml", svg: "xml", vue: "xml", toml: "ini", cfg: "ini", env: "ini", ps1: "powershell", h: "c", hpp: "cpp", cc: "cpp", kt: "kotlin", rs: "rust", py: "python", rb: "ruby", sh: "bash", zsh: "bash", jsonl: "json", lock: "json" };

const ext = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1]?.toLowerCase() ?? "";

/** The file as a fenced block: a fence longer than any backtick run inside, so the content can't close it. */
function fenced(content: string, lang: string): string {
  const longest = (content.match(/`+/g) ?? []).reduce((max, m) => Math.max(max, m.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${content.replace(/\n$/, "")}\n${fence}`;
}

/** A file beside the transcript: rendered for markdown, highlighted for code. */
/** `rev` changes when the session moves on (an agent may have edited the file): the file is read again in place. */
export function FileView({ path, cwd, rev, onClose }: { path: string; cwd?: string; rev?: number; onClose: () => void }) {
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    rpc.call("files.read", { path, cwd }).then(
      (f) => {
        if (!live) return;
        setFile(f);
        setError(null);
      },
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [path, cwd, rev]);

  const shown = file?.path ?? path;
  const e = ext(shown);
  return (
    <aside className="file-view">
      <header className="file-head">
        <FileText size={14} />
        <span className="file-name" title={shown}>
          {baseName(shown)}
        </span>
        <div className="grow" />
        <IconButton icon={Copy} label="Copy path" size={14} onClick={() => void navigator.clipboard.writeText(shown).then(() => toast(shown))} />
        <IconButton icon={FolderOpen} label="Show in folder" size={14} onClick={() => act(rpc.call("files.open", { path: shown, cwd, reveal: true }))} />
        <IconButton icon={ExternalLink} label="Open" size={14} onClick={() => act(rpc.call("files.open", { path: shown, cwd }))} />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <div className="file-body">
        {error && <div className="notice error">{error}</div>}
        {file && file.binary && (
          <div className="file-binary">
            <FileText size={28} strokeWidth={1.4} />
          </div>
        )}
        {file && !file.binary && (e === "md" || e === "markdown" || e === "mdx" ? <Markdown text={file.content} /> : <Markdown text={fenced(file.content, LANG[e] ?? e)} />)}
        {file?.truncated && <div className="file-more">…</div>}
      </div>
    </aside>
  );
}
