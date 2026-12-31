import { useEffect, useSyncExternalStore } from "react";

export type ThemePref = "system" | "light" | "dark";
const listeners = new Set<() => void>();
const media = window.matchMedia("(prefers-color-scheme: dark)");
media.addEventListener("change", () => listeners.forEach((l) => l()));

export function getThemePref(): ThemePref {
  return (localStorage.getItem("lit:theme") as ThemePref) ?? "system";
}
export function setThemePref(p: ThemePref) {
  localStorage.setItem("lit:theme", p);
  listeners.forEach((l) => l());
}
/** Accent colors (the styles are in styles.css). Blue is the default. Saved on this device. */
export const ACCENTS = [
  { value: "blue", label: "Blue", color: "#2783de" },
  { value: "forest", label: "Forest", color: "#0b764d" },
  { value: "teal", label: "Teal", color: "#007781" },
  { value: "indigo", label: "Indigo", color: "#525dcc" },
  { value: "plum", label: "Plum", color: "#98397e" },
  { value: "terracotta", label: "Terracotta", color: "#b84a27" },
  { value: "graphite", label: "Graphite", color: "#57585b" },
] as const;
export type Accent = (typeof ACCENTS)[number]["value"];
const ACCENT_KEY = "lit:accent";

export function getAccent(): Accent {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(ACCENT_KEY);
  } catch { /* Storage unavailable: the default. */ }
  return ACCENTS.find((a) => a.value === saved)?.value ?? "blue";
}
export function setAccent(accent: Accent) {
  try {
    if (accent === "blue") localStorage.removeItem(ACCENT_KEY);
    else localStorage.setItem(ACCENT_KEY, accent);
  } catch { /* Still applied to this window. */ }
  applyAccent(accent);
}
function applyAccent(accent = getAccent()) {
  if (accent === "blue") delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = accent;
}
// Other windows and tabs on this device follow a change.
window.addEventListener("storage", (e) => {
  if (e.key === ACCENT_KEY || e.key === null) applyAccent();
});

export function resolvedTheme(): "light" | "dark" {
  const p = getThemePref();
  return p === "system" ? (media.matches ? "dark" : "light") : p;
}

export function useResolvedTheme() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    resolvedTheme,
  );
}

/** Applies the theme class to <html>. */
export function useTheme() {
  const t = useResolvedTheme();
  useEffect(() => {
    document.documentElement.dataset.theme = t;
    document.documentElement.dataset.mantineColorScheme = t;
    const color = getComputedStyle(document.documentElement).getPropertyValue("--lit-bg").trim();
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach(meta => {
      meta.content = color;
    });
  }, [t]);
  return t;
}
