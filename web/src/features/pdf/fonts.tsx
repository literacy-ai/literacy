import { Font, Image } from "@react-pdf/renderer";
import regular from "@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff?url";
import bold from "@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff?url";
import italic from "@fontsource/noto-sans/files/noto-sans-latin-400-italic.woff?url";
import boldItalic from "@fontsource/noto-sans/files/noto-sans-latin-700-italic.woff?url";
import extended from "@fontsource/noto-sans/files/noto-sans-latin-ext-400-normal.woff?url";
import extendedBold from "@fontsource/noto-sans/files/noto-sans-latin-ext-700-normal.woff?url";
import hebrew from "@fontsource/noto-sans-hebrew/files/noto-sans-hebrew-hebrew-400-normal.woff?url";
import hebrewBold from "@fontsource/noto-sans-hebrew/files/noto-sans-hebrew-hebrew-700-normal.woff?url";

const url = (path: string) => new URL(path, self.location.href).href;
function register(family: string, normal: string, strong: string, slant = normal, both = strong) {
  Font.register({ family, fonts: [
    { src: url(normal) },
    { src: url(strong), fontWeight: 700 },
    { src: url(slant), fontStyle: "italic" },
    { src: url(both), fontStyle: "italic", fontWeight: 700 },
  ] });
  return family;
}

export const fonts = [
  register("Noto", regular, bold, italic, boldItalic),
  register("Extended", extended, extendedBold),
  register("Hebrew", hebrew, hebrewBold),
];

// Links, hashes and long filenames may have no break points at all. Allow
// wrapping without adding visible hyphens to a copied identifier.
Font.registerHyphenationCallback((word, fallback) => {
  if (word.length < 12 || !word.trim()) return fallback(word);
  return (word.match(/.{1,6}/gsu) ?? [word]).map(string => ({ string, hyphen: null }));
});

export function direction(value: string) {
  const first = value.match(/\p{L}/u)?.[0] ?? "";
  return /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(first) ? "rtl" : "ltr";
}

// Let the local browser draw emoji and scripts outside the embedded fonts.
// No text, even a single emoji, should be sent to a font or image service.
const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const extra = /([^\u0000-\u024f\u0300-\u036f\u0590-\u05ff\u1e00-\u1eff\u2000-\u206f\u20a0-\u20cf\u2212]+)/gu;
export function glyphs(text: string, size = 11) {
  if (!words || typeof OffscreenCanvas === "undefined" || !text.match(extra)) return text;
  return text.split(extra).map((part, i) => {
    if (i % 2 === 0) return part;
    const pieces = words.segment(part);
    return Array.from(pieces, ({ segment, index }) => {
      const canvas = new OffscreenCanvas(1, 56);
      const ctx = canvas.getContext("2d");
      if (!ctx) return segment;
      ctx.font = "40px sans-serif";
      canvas.width = Math.min(4096, Math.ceil(ctx.measureText(segment).width) + 2);
      ctx.font = "40px sans-serif";
      ctx.fillStyle = "#242424";
      ctx.fillText(segment, 1, 43);
      return <Image key={index} src={() => canvas.convertToBlob()} style={{ width: canvas.width * size / 44, height: size * 1.2 }} />;
    });
  });
}
