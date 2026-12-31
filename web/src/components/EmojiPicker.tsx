import { useEffect, useMemo, useRef, useState } from "react";
import type { FrimousseEmojiData } from "@blocknote/core/emoji-data";
import { uploadFile } from "../lib/api";
import { toast } from "./Toast";
import { isPhone } from "../lib/phone";

// Keep the picker and search input immediately available while the emoji data loads.
async function loadEmojiData() {
  const { loadFrimousseData, searchEmojis } = await import("@blocknote/core/emoji-data");
  return { ...(await loadFrimousseData("en")), searchEmojis };
}

type EmojiData = Awaited<ReturnType<typeof loadEmojiData>>;
let cache: Promise<EmojiData> | null = null;
const RECENT_KEY = "lit:recent-emoji";
const SKIN_KEY = "lit:emoji-skin";
const TONES = ["none", "light", "medium-light", "medium", "medium-dark", "dark"] as const;
type Tone = (typeof TONES)[number];
/** The hand the skin-tone button shows, in each tone. */
const HANDS: Record<Tone, string> = {
  none: "✋",
  light: "✋🏻",
  "medium-light": "✋🏼",
  medium: "✋🏽",
  "medium-dark": "✋🏾",
  dark: "✋🏿",
};

/**
 * Icon picker: Emoji and Upload tabs with Remove on the right; under them a filter, Random
 * and the skin tone for people emoji.
 */
export function EmojiPicker({ onPick, onRemove, pageId }: { onPick: (emoji: string) => void; onRemove?: () => void; pageId?: string }) {
  const [data, setData] = useState<EmojiData | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState("");
  const [tab, setTab] = useState<"emoji" | "upload">("emoji");
  const [tone, setTone] = useState<Tone>(() => (TONES.includes(localStorage.getItem(SKIN_KEY) as Tone) ? (localStorage.getItem(SKIN_KEY) as Tone) : "none"));
  const [tones, setTones] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    cache ??= loadEmojiData();
    cache.then(setData, () => {
      cache = null;
      setFailed(true);
    });
  }, []);
  const recent: string[] = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");

  const groups = useMemo(() => {
    if (!data) return [];
    const skin = (e: FrimousseEmojiData["emojis"][number]) => (tone !== "none" && e.skins ? e.skins[tone] : e.emoji);
    if (q.trim()) {
      const emojis = data.searchEmojis(data.emojis, q).slice(0, 200).map(skin);
      return emojis.length ? [{ label: "Results", emojis }] : [];
    }
    const g = data.categories.map((c) => ({
      label: c.label,
      emojis: data.emojis.filter((e) => e.category === c.index && !e.countryFlag).map(skin),
    }));
    return recent.length ? [{ label: "Recent", emojis: recent }, ...g] : g;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, q, tone]);

  const pick = (e: string) => {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recent.filter((r) => r !== e)].slice(0, 20)));
    onPick(e);
  };

  return (
    <div className="lit-emoji-picker">
      <div className="lit-emoji-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "emoji"} className={`lit-emoji-tab ${tab === "emoji" ? "lit-active" : ""}`} onClick={() => setTab("emoji")}>
          Emoji
        </button>
        <button role="tab" aria-selected={tab === "upload"} className={`lit-emoji-tab ${tab === "upload" ? "lit-active" : ""}`} onClick={() => setTab("upload")}>
          Upload
        </button>
        <span style={{ flex: 1 }} />
        {onRemove && (
          <button className="lit-text-btn" onClick={onRemove}>
            Remove
          </button>
        )}
      </div>
      {tab === "upload" ? (
        <div className="lit-emoji-upload">
          <button className="lit-btn" onClick={() => fileRef.current?.click()}>
            Upload an image
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              try {
                onPick(await uploadFile(f, pageId));
              } catch (err) {
                toast((err as Error).message);
              }
            }}
          />
          <div className="lit-muted lit-small">Recommended size is 280 × 280 pixels</div>
        </div>
      ) : (
        <>
          <div className="lit-emoji-bar">
            <input className="lit-input lit-emoji-search" placeholder="Filter…" autoFocus={!isPhone()} value={q} onChange={(e) => {
              scrollRef.current?.scrollTo(0, 0);
              setQ(e.target.value);
            }} />
            <button
              className="lit-icon-btn lit-emoji-random"
              title="Random"
              aria-label="Random"
              disabled={!data}
              onClick={() => data && pick(data.emojis[Math.floor(Math.random() * data.emojis.length)].emoji)}
            >
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 6h3.5c3 0 4 8 7 8H17M14.5 11.5 17 14l-2.5 2.5M3 14h3.5c1.2 0 2-1.3 2.6-3M17 6h-3.5c-1.2 0-2 1.3-2.6 3M14.5 3.5 17 6l-2.5 2.5" />
              </svg>
            </button>
            <button
              className={`lit-icon-btn lit-emoji-tone ${tones ? "lit-active" : ""}`}
              title="Select skin tone"
              aria-label="Select skin tone"
              onClick={() => setTones((t) => !t)}
            >
              {HANDS[tone]}
            </button>
            {tones && (
              <div className="lit-emoji-tones" role="listbox" aria-label="Skin tone">
                {TONES.map((t) => (
                  <button
                    key={t}
                    role="option"
                    aria-selected={t === tone}
                    className={`lit-emoji-cell ${t === tone ? "lit-active" : ""}`}
                    onClick={() => {
                      setTone(t);
                      localStorage.setItem(SKIN_KEY, t);
                      setTones(false);
                    }}
                  >
                    {HANDS[t]}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="lit-emoji-scroll" ref={scrollRef}>
            {data && q.trim() && !groups.length && <div role="status" className="lit-muted" style={{ padding: 12 }}>No emoji found</div>}
            {!data && <div className="lit-muted" style={{ padding: 12 }}>{failed ? "Could not load emoji. Reopen to retry." : "Loading…"}</div>}
            {groups.map((g) => (
              <div key={g.label}>
                <div className="lit-emoji-group">{g.label}</div>
                <div className="lit-emoji-grid">
                  {g.emojis.map((e) => (
                    <button key={e} className="lit-emoji-cell" onClick={() => pick(e)}>
                      {e}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
