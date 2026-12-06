/** The outcome as shown: without the closing verdict lines, and the dissent shown on its own. */
export function shownSummary(text: string, dissent?: string): string {
  let t = text.replace(/\n?[#*_\s]*VERDICT[*_\s]*[:=][^\n]*(\n[#*_\s]*SCORE[*_\s]*[:=][^\n]*)?\s*$/i, "");
  if (dissent) t = t.replace(/(?:^|\n)\s*(?:#+\s*)?\**DISSENT\**\s*:?\**[\s\S]*$/i, "");
  return t.trim();
}
