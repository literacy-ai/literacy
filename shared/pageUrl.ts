/** Titles are optional decoration. Only the ID identifies a page, even after a rename. */
export function pageHref(id: string, title?: string) {
  const base = `/p/${id}`;
  if (!title) return base;
  const words = title.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-/, "");
  const slug = Array.from(words).slice(0, 80).join("").replace(/-$/, "");
  return slug ? base + "/" + encodeURIComponent(slug) : base;
}

export function currentPageId(pathname: string): string | null {
  return /^\/p\/([a-z0-9]{1,64})(?:\/[^/?#]+)?\/?$/.exec(pathname)?.[1] ?? null;
}
