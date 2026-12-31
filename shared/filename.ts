// Filenames are display metadata only. Never use them as storage paths or
// to decide which viewer to open. Imports and link labels can include folders.
export function originalFilename(value: string): string | null {
  const name = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1)
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, "").trim();
  // Bound the encoded response header even for names supplied via API or archive.
  return name && name !== "." && name !== ".." && name.length <= 512 ? name : null;
}

// Inline links also have captions like "Read the report". Only treat text
// that looks like a filename as a rename.
export function linkFilename(label: string): string | null {
  const name = originalFilename(label);
  return name && /.+\.[^\s.]+$/.test(name) ? name : null;
}

// A display name can change the basename but must not disguise a file's type.
export function downloadFilename(label: unknown, original: string | null): string | null {
  const name = typeof label === "string" && originalFilename(label);
  if (!name) return original;
  const dot = original?.lastIndexOf(".") ?? -1;
  if (!original || dot <= 0) return name;
  const ext = original.slice(dot);
  if (name.toLowerCase().endsWith(ext.toLowerCase())) return name;
  return originalFilename(name + ext.toLowerCase()) ?? original;
}
