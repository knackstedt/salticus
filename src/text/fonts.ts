// ============================================================================
// fonts.ts — font registry for the editor text pipeline.
//
// Each face is identified by a canonical key "family:weight:style" and has a
// file path (for the cosmic-text rasterizer) plus raw bytes (for harfbuzz
// shaping). Bundled fonts live in assets/fonts/.
// ============================================================================

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { FaceDef } from "./run-cache";

const FONTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../assets/fonts");

// Packaging side effect: the bundler's asset scan stages the pattern's
// static-prefix subtree into dd-assets/, and import.meta.url is rewritten
// into that tree — so this bare call is what makes FONTS_DIR resolve in
// packaged builds. Return value intentionally unused.
if (typeof import.meta.glob === "function") import.meta.glob("../../assets/fonts/*.ttf");

export type FontStyle = "normal" | "italic";
export type FontFamily = "inter" | "jetbrains" | "hand";

/** Face key used for emoji/fallback runs — glyphs missing from the primary
 *  face get re-shaped against this one. */
export const EMOJI_FACE = "emoji:400:normal";

const FACE_FILES: Record<FontFamily, Partial<Record<number, Partial<Record<FontStyle, string>>>>> = {
  inter: {
    400: { normal: "Inter-Regular.ttf", italic: "Inter-Italic.ttf" },
    500: { normal: "Inter-Medium.ttf", italic: "Inter-MediumItalic.ttf" },
    600: { normal: "Inter-SemiBold.ttf", italic: "Inter-SemiBoldItalic.ttf" },
    700: { normal: "Inter-Bold.ttf", italic: "Inter-BoldItalic.ttf" },
  },
  jetbrains: {
    400: { normal: "JetBrainsMono-Regular.ttf", italic: "JetBrainsMono-Italic.ttf" },
    500: { normal: "JetBrainsMono-Medium.ttf", italic: "JetBrainsMono-MediumItalic.ttf" },
    700: { normal: "JetBrainsMono-Bold.ttf", italic: "JetBrainsMono-BoldItalic.ttf" },
  },
  // Hand-drawn face for the whiteboard (Shantell Sans, OFL — stands in for
  // Excalidraw's Virgil). Static wght=400/700 instances of the variable
  // fonts — the shaper/rasterizer never applies variation coordinates, so a
  // bare variable file renders at its default (wght 300) for every face.
  hand: {
    400: { normal: "ShantellSans-Regular.ttf", italic: "ShantellSans-Italic.ttf" },
    700: { normal: "ShantellSans-Bold.ttf", italic: "ShantellSans-BoldItalic.ttf" },
  },
};

export function faceKey(family: FontFamily, weight: number, style: FontStyle = "normal"): string {
  return `${family}:${weight}:${style}`;
}

/** Nearest available weight for a family. */
export function resolveWeight(family: FontFamily, weight: number): number {
  const weights = Object.keys(FACE_FILES[family]).map(Number).sort((a, b) => a - b);
  let best = weights[0]!;
  weights.forEach(w => { if (Math.abs(w - weight) < Math.abs(best - weight)) best = w; });
  return best;
}

// Fallback faces live in the system font dir (too large to bundle). Runs
// containing codepoints missing from the primary face are re-shaped against
// each fallback in order — wide-coverage text faces first, emoji last since
// it renders as monochrome silhouettes. First existing candidate path wins;
// missing faces are skipped entirely.
const WIN_FONTS = join(process.env.SystemRoot ?? "C:\\Windows", "Fonts");
export const FALLBACK_FACES: { key: string; candidates: string[] }[] = [
  {
    // Latin-ext, punctuation, currency, arrows, box drawing, combining marks.
    key: "noto-sans:400:normal",
    candidates: [
      "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
      "/usr/share/fonts/noto/NotoSans-Regular.ttf",
      join(WIN_FONTS, "segoeui.ttf"),
      join(WIN_FONTS, "arial.ttf"),
    ],
  },
  {
    // RTL/abjad scripts — shaped per-run by harfbuzz, so a contiguous missing
    // range stays in one face and contextual joining survives.
    key: "noto-hebrew:400:normal",
    candidates: [
      "/usr/share/fonts/truetype/noto/NotoSansHebrew-Regular.ttf",
      "/usr/share/fonts/truetype/noto/NotoRashiHebrew-Regular.ttf",
      join(WIN_FONTS, "segoeui.ttf"),
    ],
  },
  {
    key: "noto-naskh:400:normal",
    candidates: [
      "/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf",
      join(WIN_FONTS, "trado.ttf"),
      join(WIN_FONTS, "arial.ttf"),
    ],
  },
  {
    key: "noto-thai:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansThai-Regular.ttf"],
  },
  {
    key: "noto-lao:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansLao-Regular.ttf"],
  },
  {
    // Kaomoji brackets (༼ ༽) and friends.
    key: "noto-tibetan:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSerifTibetan-Regular.ttf"],
  },
  {
    // Indic + major world scripts. One face per script — small files, and
    // harfbuzz picks per-run so contextual shaping is preserved.
    key: "noto-devanagari:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf"],
  },
  {
    key: "noto-bengali:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansBengali-Regular.ttf"],
  },
  {
    key: "noto-tamil:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansTamil-Regular.ttf"],
  },
  {
    key: "noto-telugu:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansTelugu-Regular.ttf"],
  },
  {
    key: "noto-kannada:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansKannada-Regular.ttf"],
  },
  {
    key: "noto-malayalam:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansMalayalam-Regular.ttf"],
  },
  {
    key: "noto-gujarati:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansGujarati-Regular.ttf"],
  },
  {
    key: "noto-gurmukhi:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansGurmukhi-Regular.ttf"],
  },
  {
    key: "noto-sinhala:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansSinhala-Regular.ttf"],
  },
  {
    key: "noto-khmer:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansKhmer-Regular.ttf"],
  },
  {
    key: "noto-myanmar:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansMyanmar-Regular.ttf"],
  },
  {
    key: "noto-armenian:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansArmenian-Regular.ttf"],
  },
  {
    key: "noto-georgian:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansGeorgian-Regular.ttf"],
  },
  {
    key: "noto-ethiopic:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansEthiopic-Regular.ttf"],
  },
  {
    // Historic/European minority scripts that show up in torture tests.
    key: "noto-ogham:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansOgham-Regular.ttf"],
  },
  {
    key: "noto-runic:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansRunic-Regular.ttf"],
  },
  {
    key: "noto-cherokee:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansCherokee-Regular.ttf"],
  },
  {
    key: "noto-canadian:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansCanadianAboriginal-Regular.ttf"],
  },
  {
    // Math operators and alphanumeric symbols.
    key: "noto-math:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansMath-Regular.ttf"],
  },
  {
    // Dingbats, ornaments, enclosed alphanumerics, bracket pieces.
    key: "noto-symbols2:400:normal",
    candidates: ["/usr/share/fonts/truetype/noto/NotoSansSymbols2-Regular.ttf"],
  },
  {
    // CJK unified ideographs, kana, hangul, fullwidth forms.
    key: "noto-cjk:400:normal",
    candidates: [
      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
      join(WIN_FONTS, "msjh.ttc"),
      join(WIN_FONTS, "malgun.ttf"),
      join(WIN_FONTS, "YuGothR.ttc"),
      join(WIN_FONTS, "simsun.ttc"),
    ],
  },
  {
    // Android's catch-all: CJK Ext-B+, Deseret, and other historic scripts.
    key: "droid-fallback:400:normal",
    candidates: [
      "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
      join(WIN_FONTS, "seguisym.ttf"),
    ],
  },
  {
    key: EMOJI_FACE,
    candidates: [
      "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
      "/usr/share/fonts/noto/NotoColorEmoji.ttf",
      "/usr/share/fonts/opentype/noto/NotoColorEmoji.ttf",
      "/System/Library/Fonts/Apple Color Emoji.ttc",
      join(WIN_FONTS, "seguiemj.ttf"),
    ],
  },
];

/** Path of a bundled face key (family:weight:style), or null when the key
 *  is not one of the shipped static faces. Exporters use this to embed the
 *  exact fonts their vector text references. */
export function bundledFacePath(key: string): string | null {
  const [famRaw, weightRaw, styleRaw] = key.split(":");
  const fam = famRaw as FontFamily;
  const weight = Number(weightRaw);
  const style = styleRaw as FontStyle;
  const file = FACE_FILES[fam]?.[weight]?.[style];
  return file ? join(FONTS_DIR, file) : null;
}

/** Load registered faces (bytes for harfbuzz + path for ft_shim). Pass a
 *  key set to load only the faces an export actually uses; omit it for the
 *  normal full app registration. */
export async function loadFaces(keys?: Set<string>): Promise<FaceDef[]> {
  const defs: FaceDef[] = [];
  for (let fi = 0; fi < FALLBACK_FACES.length; fi++) {
    const fb = FALLBACK_FACES[fi]!;
    if (keys && !keys.has(fb.key)) continue;
    for (let pi = 0; pi < fb.candidates.length && !defs.some(d => d.key === fb.key); pi++) {
      try {
        const p = fb.candidates[pi]!;
        defs.push({
          key: fb.key, path: p,
          data: new Uint8Array(await readFile(p)),
          // Color-emoji bitmaps strike at a huge size — oversample then
          // downscale so glyphs land at text size.
          rasterScale: fb.key === EMOJI_FACE ? 4 : undefined,
        });
      } catch { /* try next candidate */ }
    }
  }
  const families = Object.keys(FACE_FILES) as FontFamily[];
  for (let fi = 0; fi < families.length; fi++) {
    const fam = families[fi]!;
    const weights = Object.keys(FACE_FILES[fam]).map(Number);
    for (let wi = 0; wi < weights.length; wi++) {
      const w = weights[wi]!;
      const styles = FACE_FILES[fam][w]!;
      const styleKeys = Object.keys(styles) as FontStyle[];
      for (let si = 0; si < styleKeys.length; si++) {
        const s = styleKeys[si]!;
        const key = faceKey(fam, w, s);
        if (keys && !keys.has(key)) continue;
        const file = styles[s]!;
        const path = join(FONTS_DIR, file);
        defs.push({
          key,
          path,
          data: new Uint8Array(await readFile(path)),
        });
      }
    }
  }
  return defs;
}
