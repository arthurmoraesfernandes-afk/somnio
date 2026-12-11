/**
 * The link agents write in Markdown to point at a Somnio session: `[Title](somnio://session/<id>)`.
 * Somnio renders it with the session's agent icon and current title, and a click opens the session
 * (top-level, nested, closed, history or cloud) without leaving the app.
 */

const PREFIX = "somnio://session/";

/** The href for a session id. */
export function sessionHref(id: string): string {
  return PREFIX + encodeURIComponent(id);
}

/** A ready-made Markdown link, `[Title](somnio://session/<id>)`; brackets in the title are escaped. */
export function sessionLink(id: string, title?: string): string {
  const t = (title ?? "").replace(/[\r\n]+/g, " ").replace(/([\\[\]])/g, "\\$1").trim() || id;
  return `[${t}](${sessionHref(id)})`;
}

/** The session id a link's href names, or undefined when it is not a Somnio session link. */
export function parseSessionHref(href: string | undefined): string | undefined {
  if (!href || !href.toLowerCase().startsWith(PREFIX)) return undefined;
  const raw = href.slice(PREFIX.length).split(/[?#]/)[0]!.replace(/\/+$/, "");
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw) || undefined;
  } catch {
    return undefined;
  }
}

/** The one-line form to give agents (session context, Team brief). */
export const SESSION_LINK_FORM = "[Title](somnio://session/<session id>)";
