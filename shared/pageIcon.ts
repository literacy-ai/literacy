// The same page outline in React and in the editor’s DOM nodes.
export const pageIconPath = "M5.5 2.75h6l3.75 3.75v10.25a.5.5 0 0 1-.5.5h-9.25a.5.5 0 0 1-.5-.5V3.25a.5.5 0 0 1 .5-.5ZM11.25 2.75v4h4M7.5 10.5h5M7.5 13.25h5";

// The callout picker stores emoji text or a protected upload in the same
// field. Never load arbitrary URLs or print a storage key as the fallback.
export function calloutIcon(value: unknown) {
  if (typeof value !== "string" || !value) return { text: "" };
  // Visitors of a published page get its files from the page's own address (/p/<page>/f/<file>).
  if (/^(?:\/uploads|\/p\/[a-z0-9]{16}\/f)\/[a-z0-9]{16}(?:\.[a-z0-9_-]{1,32})?$/.test(value)) return { upload: value, text: "💡" };
  return { text: value === "#unavailable" || value.includes("/uploads/") ? "💡" : value };
}
