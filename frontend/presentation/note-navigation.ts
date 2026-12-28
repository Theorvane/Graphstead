import type { Citation } from "../contracts/wiki";

/** Copy portable identity, never a mutable or ambiguous display title as the target. */
export function citationLink(citation: Pick<Citation, "id" | "anchor" | "title">): string {
  const target = `id:${citation.id}${citation.anchor ? `#${citation.anchor}` : ""}`;
  // The existing wire parser bounds a wikilink payload to 252 characters.
  // Do not truncate identity/anchor, which would silently change the destination.
  if (target.length > 249) {
    throw Object.assign(new Error("Citation anchor is too long"), {
      code: "CITATION_ANCHOR_TOO_LONG",
    });
  }
  const label = citation.title.replace(/[\\\[\]]/g, "\\$&").replace(/[\r\n]/g, " ");
  const budget = 251 - target.length;
  let escaped = "";
  for (const part of label.match(/\\.|[^\\]/gu) || []) {
    if (escaped.length + part.length > budget) break;
    escaped += part;
  }
  return `[[${target}|${escaped}]]`;
}

export type LinkAction =
  | { kind: "note"; id: string; anchor: string | null }
  | { kind: "title"; title: string; anchor: string | null }
  | { kind: "unavailable" };

/** Classify a rendered link; null leaves external and in-page links to the browser.
 * Empty and fragment-only links must not be resolved: they would inherit the
 * page's own ?note=, which app navigation leaves behind on an earlier note. */
export function linkAction(href: string, base: string): LinkAction | null {
  if (href === "" || href === "#") return { kind: "unavailable" };
  if (href.startsWith("#")) return null;
  const url = new URL(href, base);
  if (url.origin !== new URL(base).origin) return null;
  const anchor = url.searchParams.get("anchor"),
    id = url.searchParams.get("note"),
    title = url.searchParams.get("title");
  if (id) return { kind: "note", id, anchor };
  return title ? { kind: "title", title, anchor } : null;
}

/** The server reports missing, hidden and ambiguous titles alike. Only notes
 * already visible to this user may distinguish an ambiguous title. */
export function unresolvedTitle(
  title: string,
  visible: readonly { title: string }[],
): "create" | "ambiguous" | "unavailable" {
  if (title.startsWith("id:")) return "unavailable";
  return visible.some((note) => note.title === title) ? "ambiguous" : "create";
}

/** 409 is a retryable race or revision conflict, never proof of lost access:
 * treating it as such would discard unsaved edits. */
export function accessFailure(error: unknown): boolean {
  return (
    error instanceof Error && "status" in error && [401, 403, 404].includes(Number(error.status))
  );
}

/** A 404 for another note says nothing about access to the open one. */
export function losesContext(error: unknown, targetId: string, openId?: string | null): boolean {
  if (!accessFailure(error)) return false;
  return targetId === openId || (error as { status?: unknown }).status !== 404;
}
