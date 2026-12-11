/**
 * Text measurement for the catalogue layout, straight from the font files.
 *
 * Two numbers matter and they are different things:
 *   - advance width: how far the pen moves. pdf-lib places text with exactly
 *     this (plain glyph advances, no kerning), so layout and drawing agree.
 *   - ink box: where the glyphs actually put ink. Both brand fonts draw well
 *     outside their nominal size (New York caps reach 1.19em, parentheses
 *     1.34em), so "font size" is useless for deciding whether text clears a
 *     margin or a neighbour. Every fit/overlap decision uses the ink box.
 *
 * Works in the browser and on the server (fontkit is what pdf-lib itself uses).
 */

import fontkit from "@pdf-lib/fontkit";

export type FontKey = "display" | "body";

/** Ink extents relative to the pen start on the baseline; top > 0, bottom <= 0 usually. */
export type Ink = { left: number; right: number; top: number; bottom: number };

type FkGlyph = {
  id: number;
  advanceWidth: number;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
};
type FkFont = {
  unitsPerEm: number;
  layout(text: string): { glyphs: FkGlyph[] };
  hasGlyphForCodePoint(cp: number): boolean;
};

type Measured = { advances: number[]; boxes: (FkGlyph["bbox"] | null)[] };

export class Measurer {
  private fonts: Record<FontKey, FkFont>;
  private cache = new Map<string, Measured>();

  constructor(bytes: Record<FontKey, Uint8Array>) {
    const fk = fontkit as unknown as { create(b: Uint8Array): FkFont };
    this.fonts = { display: fk.create(bytes.display), body: fk.create(bytes.body) };
  }

  private run(text: string, font: FontKey): Measured {
    const k = font + "\u0000" + text;
    let m = this.cache.get(k);
    if (!m) {
      const f = this.fonts[font];
      const { glyphs } = f.layout(text);
      const u = f.unitsPerEm;
      m = {
        advances: glyphs.map((g) => g.advanceWidth / u),
        boxes: glyphs.map((g) => {
          const b = g.bbox;
          if (!b || !isFinite(b.minX) || !isFinite(b.maxX) || b.maxX <= b.minX) return null;
          return { minX: b.minX / u, minY: b.minY / u, maxX: b.maxX / u, maxY: b.maxY / u };
        }),
      };
      this.cache.set(k, m);
    }
    return m;
  }

  /** Pen travel for the whole string. `tracking` (pt) is added after every glyph, as PDF does. */
  advance(text: string, font: FontKey, size: number, tracking = 0): number {
    const m = this.run(text, font);
    let w = 0;
    for (const a of m.advances) w += a * size + tracking;
    return w;
  }

  /** Width from the start of the first glyph's cell to the end of the last glyph's cell (no trailing tracking). */
  width(text: string, font: FontKey, size: number, tracking = 0): number {
    const m = this.run(text, font);
    if (m.advances.length === 0) return 0;
    return this.advance(text, font, size, tracking) - tracking;
  }

  /** Where the ink lands, relative to the pen start on the baseline. Null for blank text. */
  ink(text: string, font: FontKey, size: number, tracking = 0): Ink | null {
    const m = this.run(text, font);
    let pen = 0;
    let left = Infinity,
      right = -Infinity,
      top = -Infinity,
      bottom = Infinity;
    m.advances.forEach((a, i) => {
      const b = m.boxes[i];
      if (b) {
        left = Math.min(left, pen + b.minX * size);
        right = Math.max(right, pen + b.maxX * size);
        top = Math.max(top, b.maxY * size);
        bottom = Math.min(bottom, b.minY * size);
      }
      pen += a * size + tracking;
    });
    if (!isFinite(left)) return null;
    return { left, right, top, bottom };
  }

  /** Characters the font cannot draw (would print as empty boxes). */
  missing(text: string, font: FontKey): string[] {
    const f = this.fonts[font];
    const out: string[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (!f.hasGlyphForCodePoint(cp) && !out.includes(ch)) out.push(ch);
    }
    return out;
  }
}

export type FittedText = {
  lines: string[];
  size: number;
  /** True when a word had to be cut mid-word to fit (should never happen with real names). */
  brokeWord: boolean;
};

/**
 * Fits a caption into a column: wraps on spaces into as few lines as possible,
 * balances the lines, and steps the size down before ever letting a line run
 * wider than the column. Text is never truncated.
 */
export function fitCaption(
  m: Measurer,
  text: string,
  font: FontKey,
  opts: { size: number; minSize: number; maxWidth: number; maxLines: number; tracking?: number }
): FittedText {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { lines: [], size: opts.size, brokeWord: false };
  const trackingFor = (s: number) => (opts.tracking ?? 0) * (s / opts.size);
  const inkWidth = (s: string, size: number) => {
    const ink = m.ink(s, font, size, trackingFor(size));
    return ink ? ink.right - Math.min(0, ink.left) : 0;
  };

  const wrap = (size: number, maxLines: number): string[] | null => {
    if (words.some((w) => inkWidth(w, size) > opts.maxWidth)) return null;
    // Fewest lines first (greedy), then the split with the narrowest widest line.
    const n = words.length;
    const fits = (i: number, j: number) => inkWidth(words.slice(i, j).join(" "), size) <= opts.maxWidth;
    let lines = 1;
    for (let i = 0, start = 0; i < n; i++) {
      if (!fits(start, i + 1)) {
        lines++;
        start = i;
      }
    }
    if (lines > maxLines) return null;
    let best: { cost: number; cuts: number[] } | null = null;
    const walk = (start: number, left: number, cuts: number[], worst: number) => {
      if (left === 1) {
        if (!fits(start, n)) return;
        const cost = Math.max(worst, inkWidth(words.slice(start).join(" "), size));
        if (!best || cost < best.cost - 1e-6) best = { cost, cuts: [...cuts] };
        return;
      }
      for (let end = start + 1; end <= n - (left - 1); end++) {
        if (!fits(start, end)) break;
        walk(end, left - 1, [...cuts, end], Math.max(worst, inkWidth(words.slice(start, end).join(" "), size)));
      }
    };
    walk(0, lines, [], 0);
    if (!best) return null;
    const out: string[] = [];
    let s = 0;
    for (const c of [...(best as { cuts: number[] }).cuts, n]) {
      out.push(words.slice(s, c).join(" "));
      s = c;
    }
    return out;
  };

  for (let size = opts.size; size >= opts.minSize - 1e-9; size -= 0.25) {
    const lines = wrap(size, opts.maxLines);
    if (lines) return { lines, size, brokeWord: false };
  }
  // Still too long at the smallest size: allow more lines.
  for (let extra = 1; extra <= 6; extra++) {
    const lines = wrap(opts.minSize, opts.maxLines + extra);
    if (lines) return { lines, size: opts.minSize, brokeWord: false };
  }
  // A single word wider than the column even at the smallest size: cut it.
  const lines: string[] = [];
  let cur = "";
  for (const ch of words.join(" ")) {
    if (cur && inkWidth(cur + ch, opts.minSize) > opts.maxWidth) {
      lines.push(cur.trim());
      cur = ch;
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) lines.push(cur.trim());
  return { lines, size: opts.minSize, brokeWord: true };
}
