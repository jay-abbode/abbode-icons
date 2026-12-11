/**
 * Catalogue layout: decides where every mark on every page goes.
 *
 * Nothing is drawn here. The output is a list of pages, each a list of nodes
 * with final coordinates (PDF points, origin bottom-left, y up). The renderer
 * draws that list verbatim and verify.ts checks it, so "what was checked" and
 * "what was drawn" are the same data.
 *
 * Every position comes from a measurement (font ink boxes, image sizes, the
 * page spec below). Page breaks are decided on measured heights before
 * anything is placed: a row is never split, a heading always has at least one
 * row under it, a colourway of letters stays together.
 */

import type { AlphabetGlyph, CatalogueItem, CatalogueModel } from "./model";
import { fitCaption, type FittedText, type FontKey, type Measurer } from "./metrics";

// ---------------------------------------------------------------------------
// Page spec (points; 72 pt = 1 inch). US Letter, portrait.
// ---------------------------------------------------------------------------

export const PAGE = { w: 612, h: 792 } as const;

/** Nothing except a page colour may come closer than this to any edge (0.5 in). */
export const SAFE_INSET = 36;

/** Where category headings, icons and names live. Equal side margins (0.75 in). */
export const CONTENT = { left: 54, right: 558, top: 738, bottom: 82 } as const;

/** Footer band: wordmark, month, page number. Sits between content and the safe edge. */
export const FOOTER = { left: 54, right: 558, top: 62, bottom: 38 } as const;

export const COLORS = {
  porcelain: "#FFFCF7",
  parchment: "#F5F0EB",
  pink: "#F2B2AE",
  pinkDeep: "#E89691",
  berry: "#BB3767",
  cherry: "#972945",
  plum: "#671E30",
  espresso: "#432222",
  sage: "#D1C68F",
  lilac: "#C398B5",
  inkSoft: "#6B4848",
  inkMuted: "#9C8181",
  thread: "#E3BFB8",
} as const;
export type ColorKey = keyof typeof COLORS;

/** Heading patches cycle through these, like the colour blocks on the site. */
const PATCH_STYLES: { fill: ColorKey; text: ColorKey; stitch: ColorKey }[] = [
  { fill: "pink", text: "plum", stitch: "porcelain" },
  { fill: "sage", text: "plum", stitch: "porcelain" },
  { fill: "lilac", text: "plum", stitch: "porcelain" },
  { fill: "cherry", text: "porcelain", stitch: "pink" },
];

/**
 * Type sizes are given as CAP HEIGHT in points, not as font size. Both brand
 * fonts are drawn large on their em (New York caps are 1.19 em tall, Berlin
 * 0.97 em), so a nominal "9 pt" means nothing; the cap height is what you see.
 */
export const GRID = {
  cols: 5,
  slot: 70, // icon box, square
  captionWidth: 90,
  captionCap: 6.2,
  captionMinCap: 4.4,
  captionLines: 3,
  captionGap: 5.5, // image box -> top of the tallest caption ink
  lineGap: 1.1, // between the ink of two caption lines
  rowGap: 15,
} as const;

export const LETTERS = {
  cols: 13,
  slot: 30,
  labelWidth: 35,
  labelCap: 4.9,
  labelMinCap: 3.6,
  labelLines: 2,
  labelGap: 4,
  lineGap: 1,
  rowGap: 10,
  titleCap: 6.6,
  titleGap: 9, // under a colourway title
  familyGap: 9,
} as const;

const HEADING = {
  gapAbove: 12, // extra space when a heading follows other content
  patchH: 27,
  padX: 19,
  cap: 9.4,
  tracking: 0.085, // em of the font size
  threadGap: 10,
  below: 20,
  radius: 5,
  stitchInset: 3,
  minCap: 6,
} as const;

const CONT = { cap: 4.3, tracking: 0.22, below: 17, threadGap: 8 } as const;

const OPENER = { cap: 21, tracking: 0.06, below: 30 } as const;

const FOOT = { markH: 10, monthCap: 4.1, monthTracking: 0.24, pageCap: 6.4 } as const;

const CONTENTS = {
  titleCap: 21,
  titleTracking: 0.06,
  listTop: 672,
  minRowH: 18,
  maxRowH: 25,
  colGap: 44,
  entryCap: 8.2,
  entryMinCap: 5.5,
  groupCap: 4.4,
  groupTracking: 0.24,
} as const;

export const COVER = {
  inset: 44,
  box: 38,
  cols: 8,
  rows: 11,
  // The patch is centred on the middle pattern row and covers three rows, so
  // the pattern sits at equal distances above and below it.
  patch: { w: 348, h: 178, radius: 10, stitchInset: 7, clearance: 15, padX: 30 },
  titleCap: 30,
  titleTracking: 0.05,
  titleLineGap: 13, // between the ink of the two title lines
  monthCap: 6,
  monthTracking: 0.3,
  monthGap: 17,
} as const;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export type Rect = { x: number; y: number; w: number; h: number };

export type Zone = "bleed" | "safe" | "content" | "footer";

export type Role =
  | "bg"
  | "cover-pattern"
  | "cover-patch"
  | "cover-title"
  | "cover-month"
  | "contents-title"
  | "contents-group"
  | "contents-entry"
  | "contents-number"
  | "contents-leader"
  | "heading-patch"
  | "heading-text"
  | "heading-thread"
  | "cont-text"
  | "cont-thread"
  | "opener"
  | "family-title"
  | "icon"
  | "caption"
  | "glyph"
  | "glyph-label"
  | "footer-mark"
  | "footer-month"
  | "footer-page"
  | "link";

type Base = {
  id: number;
  role: Role;
  zone: Zone;
  /** Index into LaidOutDoc.sections, for nodes that belong to one. */
  section?: number;
  /** Id of the node this one sits inside (text on a patch). */
  inside?: number;
  /** Row id: nodes of one grid row share it. */
  row?: number;
};

export type TextNode = Base & {
  t: "text";
  text: string;
  font: FontKey;
  size: number;
  tracking: number;
  color: ColorKey;
  /** Pen start and baseline. */
  x: number;
  y: number;
  /** Where the ink is. */
  ink: Rect;
  /** Natural pen travel of the string at this size (no tracking); the renderer re-measures and must agree. */
  advance: number;
  /** Column the text must stay within (captions), if any. */
  column?: Rect;
  /** Captions: index of the cell in its row, to tell one caption's lines from the next. */
  cell?: number;
};

export type ImageNode = Base & {
  t: "image";
  key: string;
  name: string;
  /** Grid images: index of the cell in its row (its caption lines carry the same). */
  cell?: number;
  /** The box reserved for the image. */
  slot: Rect;
  /** Where the image is drawn (aspect-fit, centred in the slot). Null = no image available. */
  box: Rect | null;
};

export type PatchNode = Base & {
  t: "patch";
  rect: Rect;
  radius: number;
  fill: ColorKey;
  stitch: ColorKey;
  stitchInset: number;
};

export type LineNode = Base & {
  t: "line";
  style: "stitch" | "dots";
  x1: number;
  x2: number;
  y: number;
  color: ColorKey;
};

export type FillNode = Base & { t: "fill"; rect: Rect; color: ColorKey };

export type WordmarkNode = Base & { t: "wordmark"; rect: Rect; color: ColorKey };

export type LinkNode = Base & { t: "link"; rect: Rect; targetPage: number };

export type Node = TextNode | ImageNode | PatchNode | LineNode | FillNode | WordmarkNode | LinkNode;

export type PageKind = "cover" | "contents" | "body";

export type LaidOutPage = { kind: PageKind; nodes: Node[] };

export type LaidOutSection = {
  title: string;
  kind: "regular" | "alphabet";
  /** Image keys in catalogue order. */
  keys: string[];
  /** 0-based index of the page its heading is on. */
  page: number;
};

export type LaidOutDoc = {
  pages: LaidOutPage[];
  sections: LaidOutSection[];
  /** Page the Alphabets part opens on, or -1. */
  alphabetsPage: number;
  title: string;
  monthLabel: string;
  warnings: string[];
};

export type LayoutInput = {
  model: CatalogueModel;
  measurer: Measurer;
  /** e.g. "December 2026" */
  monthLabel: string;
  /** Pixel size of every available image, by key. A missing key leaves its slot empty. */
  imageSizes: ReadonlyMap<string, { w: number; h: number }>;
};

export const TITLE = "Abbode Icon Catalogue";
/** Cover title as set, one entry per line. Joined with spaces it is TITLE in capitals. */
export const TITLE_LINES = ["ABBODE", "ICON CATALOGUE"];
/** viewBox of the wordmark in lib/wordmark.ts (width / height). */
export const WORDMARK_ASPECT = 1428.87 / 582.48;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type TextSpec = {
  role: Role;
  zone: Zone;
  text: string;
  font: FontKey;
  size: number;
  color: ColorKey;
  y: number;
  tracking?: number;
  section?: number;
  inside?: number;
  row?: number;
  column?: Rect;
  cell?: number;
};

class Builder {
  private nextId = 1;
  private nextRow = 1;
  /** Font size that gives a 1 pt cap height. */
  private perCap: Record<FontKey, number>;

  constructor(readonly m: Measurer) {
    this.perCap = {
      display: 1 / m.ink("H", "display", 1)!.top,
      body: 1 / m.ink("H", "body", 1)!.top,
    };
  }

  /** Font size for a cap height in points. */
  size(font: FontKey, capHeight: number): number {
    return capHeight * this.perCap[font];
  }

  id() {
    return this.nextId++;
  }
  rowId() {
    return this.nextRow++;
  }

  ink(text: string, font: FontKey, size: number, tracking = 0) {
    return this.m.ink(text, font, size, tracking) ?? { left: 0, right: 0, top: 0, bottom: 0 };
  }

  /**
   * A single line that must not exceed maxWidth: returned as is when it fits,
   * otherwise cut and ended with an ellipsis. Only absurdly long category
   * names ever get here; real ones are handled by setting them smaller first.
   */
  oneLine(text: string, font: FontKey, size: number, maxWidth: number, tracking = 0): string {
    if (this.m.width(text, font, size, tracking) <= maxWidth) return text;
    let cut = text;
    while (cut.length > 1 && this.m.width(cut.trimEnd() + "\u2026", font, size, tracking) > maxWidth) cut = cut.slice(0, -1);
    return cut.trimEnd() + "\u2026";
  }

  /** Text with its pen start at x. */
  text(p: TextSpec & { x: number }): TextNode {
    const tracking = p.tracking ?? 0;
    const ink = this.ink(p.text, p.font, p.size, tracking);
    return {
      t: "text",
      id: this.id(),
      role: p.role,
      zone: p.zone,
      text: p.text,
      font: p.font,
      size: p.size,
      tracking,
      color: p.color,
      x: p.x,
      y: p.y,
      ink: { x: p.x + ink.left, y: p.y + ink.bottom, w: ink.right - ink.left, h: ink.top - ink.bottom },
      advance: this.m.advance(p.text, p.font, p.size, 0),
      section: p.section,
      inside: p.inside,
      row: p.row,
      column: p.column,
      cell: p.cell,
    };
  }

  /** Text whose ink starts at leftX. */
  leftAligned(p: TextSpec & { leftX: number }): TextNode {
    const ink = this.ink(p.text, p.font, p.size, p.tracking ?? 0);
    return this.text({ ...p, x: p.leftX - ink.left });
  }

  /** Text whose ink is centred on cx. */
  centered(p: TextSpec & { cx: number }): TextNode {
    const ink = this.ink(p.text, p.font, p.size, p.tracking ?? 0);
    return this.text({ ...p, x: p.cx - (ink.left + ink.right) / 2 });
  }

  /** Text whose ink ends at rightX. */
  rightAligned(p: TextSpec & { rightX: number }): TextNode {
    const ink = this.ink(p.text, p.font, p.size, p.tracking ?? 0);
    return this.text({ ...p, x: p.rightX - ink.right });
  }
}

/** Largest box with the image's proportions that fits the slot, centred. */
function fitImage(slot: Rect, size: { w: number; h: number } | undefined): Rect | null {
  if (!size || size.w <= 0 || size.h <= 0) return null;
  const scale = Math.min(slot.w / size.w, slot.h / size.h);
  const w = size.w * scale;
  const h = size.h * scale;
  return { x: slot.x + (slot.w - w) / 2, y: slot.y + (slot.h - h) / 2, w, h };
}

const upper = (s: string) => s.toUpperCase();
const CX = (CONTENT.left + CONTENT.right) / 2;

function pageWithBackground(b: Builder, kind: PageKind, bg: ColorKey): LaidOutPage {
  return {
    kind,
    nodes: [{ t: "fill", id: b.id(), role: "bg", zone: "bleed", rect: { x: 0, y: 0, w: PAGE.w, h: PAGE.h }, color: bg }],
  };
}

// ---------------------------------------------------------------------------
// Body flow
// ---------------------------------------------------------------------------

type Flow = {
  pages: LaidOutPage[];
  page: LaidOutPage;
  /** y of the next free line. */
  top: number;
  atTop: boolean;
};

function newBodyPage(b: Builder, flow: Flow) {
  const page = pageWithBackground(b, "body", "porcelain");
  flow.pages.push(page);
  flow.page = page;
  flow.top = CONTENT.top;
  flow.atTop = true;
}

const room = (flow: Flow) => flow.top - CONTENT.bottom;
const HEAD_H = HEADING.patchH + HEADING.below;

function placeHeading(b: Builder, flow: Flow, title: string, section: number) {
  const style = PATCH_STYLES[section % PATCH_STYLES.length];
  const maxPatchW = CONTENT.right - CONTENT.left - 2 * 46;
  let label = upper(title);

  // A long category name is set smaller until its patch fits between the threads.
  let cap: number = HEADING.cap;
  const measure = () => {
    const size = b.size("display", cap);
    return { size, tracking: size * HEADING.tracking, w: b.m.width(label, "display", size, size * HEADING.tracking) };
  };
  let t = measure();
  while (t.w + 2 * HEADING.padX > maxPatchW && cap > HEADING.minCap) {
    cap -= 0.2;
    t = measure();
  }
  if (t.w + 2 * HEADING.padX > maxPatchW) {
    label = b.oneLine(label, "display", t.size, maxPatchW - 2 * HEADING.padX, t.tracking);
    t = measure();
  }

  const patchW = Math.min(maxPatchW, Math.max(t.w + 2 * HEADING.padX, 92));
  const rect: Rect = { x: CX - patchW / 2, y: flow.top - HEADING.patchH, w: patchW, h: HEADING.patchH };
  const patch: PatchNode = {
    t: "patch",
    id: b.id(),
    role: "heading-patch",
    zone: "content",
    section,
    rect,
    radius: HEADING.radius,
    fill: style.fill,
    stitch: style.stitch,
    stitchInset: HEADING.stitchInset,
  };

  // Centre the capitals on the patch by their ink, not by the font's metrics.
  const ink = b.ink(label, "display", t.size, t.tracking);
  const text = b.centered({
    role: "heading-text",
    zone: "content",
    text: label,
    font: "display",
    size: t.size,
    tracking: t.tracking,
    color: style.text,
    cx: CX,
    y: rect.y + rect.h / 2 - (ink.top + ink.bottom) / 2,
    section,
    inside: patch.id,
  });

  const midY = rect.y + rect.h / 2;
  flow.page.nodes.push(
    { t: "line", id: b.id(), role: "heading-thread", zone: "content", section, style: "stitch", x1: CONTENT.left, x2: rect.x - HEADING.threadGap, y: midY, color: "thread" },
    { t: "line", id: b.id(), role: "heading-thread", zone: "content", section, style: "stitch", x1: rect.x + rect.w + HEADING.threadGap, x2: CONTENT.right, y: midY, color: "thread" },
    patch,
    text
  );
  flow.top -= HEAD_H;
  flow.atTop = false;
}

/** Height a continuation label takes at the top of a page. */
function continuationHeight(): number {
  return CONT.cap + CONT.below;
}

function placeContinuation(b: Builder, flow: Flow, title: string, section: number) {
  const size = b.size("body", CONT.cap);
  const tracking = size * CONT.tracking;
  const suffix = " CONTINUED";
  // Leave room for a stretch of thread on both sides, however long the name is.
  const maxW = CONTENT.right - CONTENT.left - 2 * 60;
  const name = b.oneLine(upper(title), "body", size, maxW - b.m.width(suffix, "body", size, tracking), tracking);
  const label = name + suffix;
  const ink = b.ink(label, "body", size, tracking);
  const text = b.centered({ role: "cont-text", zone: "content", text: label, font: "body", size, tracking, color: "inkMuted", cx: CX, y: flow.top - ink.top, section });
  const midY = text.y + CONT.cap / 2;
  flow.page.nodes.push(
    { t: "line", id: b.id(), role: "cont-thread", zone: "content", section, style: "stitch", x1: CONTENT.left, x2: text.ink.x - CONT.threadGap, y: midY, color: "thread" },
    { t: "line", id: b.id(), role: "cont-thread", zone: "content", section, style: "stitch", x1: text.ink.x + text.ink.w + CONT.threadGap, x2: CONTENT.right, y: midY, color: "thread" },
    text
  );
  flow.top -= continuationHeight();
  flow.atTop = false;
}

type PreparedRow = {
  /** Height the row needs on the page, without the gap under it. */
  h: number;
  gap: number;
  place: (top: number) => Node[];
};

type RowSpec = {
  cols: number;
  slot: number;
  textWidth: number;
  cap: number;
  minCap: number;
  maxLines: number;
  textGap: number;
  lineGap: number;
  rowGap: number;
  imageRole: "icon" | "glyph";
  textRole: "caption" | "glyph-label";
  textColor: ColorKey;
};

const ICON_ROW: RowSpec = {
  cols: GRID.cols,
  slot: GRID.slot,
  textWidth: GRID.captionWidth,
  cap: GRID.captionCap,
  minCap: GRID.captionMinCap,
  maxLines: GRID.captionLines,
  textGap: GRID.captionGap,
  lineGap: GRID.lineGap,
  rowGap: GRID.rowGap,
  imageRole: "icon",
  textRole: "caption",
  textColor: "espresso",
};

const LETTER_ROW: RowSpec = {
  cols: LETTERS.cols,
  slot: LETTERS.slot,
  textWidth: LETTERS.labelWidth,
  cap: LETTERS.labelCap,
  minCap: LETTERS.labelMinCap,
  maxLines: LETTERS.labelLines,
  textGap: LETTERS.labelGap,
  lineGap: LETTERS.lineGap,
  rowGap: LETTERS.rowGap,
  imageRole: "glyph",
  textRole: "glyph-label",
  textColor: "inkSoft",
};

/**
 * One grid row: images on a common top line, names underneath on common
 * baselines. Baselines and the row's height come from the ink of the text
 * actually in the row, with the standard lowercase extents as the floor so
 * rows look alike from page to page.
 */
function prepareRow(
  b: Builder,
  spec: RowSpec,
  cells: ({ key: string; name: string; text: string } | null)[],
  section: number,
  sizes: LayoutInput["imageSizes"],
  warnings: string[]
): PreparedRow {
  const cellW = (CONTENT.right - CONTENT.left) / spec.cols;
  const baseSize = b.size("display", spec.cap);
  const minSize = b.size("display", spec.minCap);

  const fitted: (FittedText | null)[] = cells.map((cell) => {
    if (!cell) return null;
    const f = fitCaption(b.m, cell.text, "display", { size: baseSize, minSize, maxWidth: spec.textWidth, maxLines: spec.maxLines });
    if (f.brokeWord) warnings.push(`"${cell.name}" had to be broken mid-word to fit its column.`);
    return f;
  });

  // Standard extents (ascenders, descenders) at the base size...
  const ref = b.ink("Abdfhklgjpqy0123456789&'", "display", baseSize);
  let ascent = ref.top;
  let descent = -ref.bottom;
  // ...widened by anything in this row that reaches further.
  let lines = 1;
  for (const f of fitted) {
    if (!f) continue;
    lines = Math.max(lines, f.lines.length);
    for (const line of f.lines) {
      const ink = b.ink(line, "display", f.size);
      ascent = Math.max(ascent, ink.top);
      descent = Math.max(descent, -ink.bottom);
    }
  }
  const pitch = ascent + descent + spec.lineGap;
  const drop = spec.textGap + ascent; // slot bottom -> first baseline
  const h = spec.slot + drop + (lines - 1) * pitch + descent;

  return {
    h,
    gap: spec.rowGap,
    place: (top) => {
      const row = b.rowId();
      const nodes: Node[] = [];
      cells.forEach((cell, c) => {
        if (!cell) return;
        const cellX = CONTENT.left + c * cellW;
        const slot: Rect = { x: cellX + (cellW - spec.slot) / 2, y: top - spec.slot, w: spec.slot, h: spec.slot };
        nodes.push({
          t: "image",
          id: b.id(),
          role: spec.imageRole,
          zone: "content",
          section,
          row,
          key: cell.key,
          name: cell.name,
          cell: c,
          slot,
          box: fitImage(slot, sizes.get(cell.key)),
        });
        const column: Rect = { x: cellX + (cellW - spec.textWidth) / 2, y: top - h, w: spec.textWidth, h: h - spec.slot - spec.textGap };
        const f = fitted[c]!;
        f.lines.forEach((line, li) => {
          nodes.push(
            b.centered({
              role: spec.textRole,
              zone: "content",
              text: line,
              font: "display",
              size: f.size,
              color: spec.textColor,
              cx: cellX + cellW / 2,
              y: slot.y - drop - li * pitch,
              section,
              row,
              column,
              cell: c,
            })
          );
        });
      });
      return nodes;
    },
  };
}

const iconRow = (b: Builder, items: CatalogueItem[], section: number, sizes: LayoutInput["imageSizes"], warnings: string[]) =>
  prepareRow(b, ICON_ROW, items.map((i) => ({ key: i.key, name: i.name, text: i.name })), section, sizes, warnings);

const letterRow = (b: Builder, cells: (AlphabetGlyph | null)[], section: number, sizes: LayoutInput["imageSizes"], warnings: string[]) =>
  prepareRow(b, LETTER_ROW, cells.map((g) => (g ? { key: g.key, name: g.name, text: g.label } : null)), section, sizes, warnings);

function chunk<T>(list: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** Places rows one after another, breaking pages between rows. */
function flowRows(b: Builder, flow: Flow, rows: PreparedRow[], title: string, section: number) {
  for (const r of rows) {
    if (r.h > room(flow) + 1e-6) {
      newBodyPage(b, flow);
      placeContinuation(b, flow, title, section);
    }
    flow.page.nodes.push(...r.place(flow.top));
    flow.top -= r.h + r.gap;
    flow.atTop = false;
  }
}

// ---------------------------------------------------------------------------
// Footer, contents, cover
// ---------------------------------------------------------------------------

function addFooter(b: Builder, page: LaidOutPage, pageNumber: number, monthLabel: string) {
  const baseline = FOOTER.bottom + 4;
  page.nodes.push({
    t: "wordmark",
    id: b.id(),
    role: "footer-mark",
    zone: "footer",
    rect: { x: FOOTER.left, y: baseline, w: FOOT.markH * WORDMARK_ASPECT, h: FOOT.markH },
    color: "pinkDeep",
  });
  const monthSize = b.size("body", FOOT.monthCap);
  page.nodes.push(
    b.centered({
      role: "footer-month",
      zone: "footer",
      text: upper(monthLabel),
      font: "body",
      size: monthSize,
      tracking: monthSize * FOOT.monthTracking,
      color: "inkMuted",
      cx: CX,
      y: baseline + (FOOT.markH - FOOT.monthCap) / 2,
    })
  );
  page.nodes.push(
    b.rightAligned({
      role: "footer-page",
      zone: "footer",
      text: String(pageNumber),
      font: "display",
      size: b.size("display", FOOT.pageCap),
      color: "espresso",
      rightX: FOOTER.right,
      y: baseline,
    })
  );
}

type ContentsLine =
  | { kind: "group"; text: string }
  | { kind: "entry"; text: string; section: number }
  | { kind: "gap" };

function contentsLines(model: CatalogueModel): ContentsLine[] {
  const lines: ContentsLine[] = [];
  let s = 0;
  if (model.regular.length > 0) {
    if (model.alphabets.length > 0) lines.push({ kind: "group", text: "ICONS" });
    for (const sec of model.regular) lines.push({ kind: "entry", text: sec.title, section: s++ });
  }
  if (model.alphabets.length > 0) {
    if (lines.length > 0) lines.push({ kind: "gap" });
    lines.push({ kind: "group", text: "ALPHABETS" });
    for (const sec of model.alphabets) lines.push({ kind: "entry", text: sec.title, section: s++ });
  }
  return lines;
}

/** Splits the contents list into columns (two per page), never ending a column on a group label. */
function contentsColumns(lines: ContentsLine[]): ContentsLine[][] {
  const perCol = Math.floor((CONTENTS.listTop - CONTENT.bottom) / CONTENTS.minRowH);
  const fill = (limit: number): ContentsLine[][] => {
    const cols: ContentsLine[][] = [];
    let cur: ContentsLine[] = [];
    for (const line of lines) {
      if (cur.length === 0 && line.kind === "gap") continue;
      const colFull = cur.length >= limit;
      const groupAtEnd = line.kind === "group" && cur.length >= limit - 1;
      if (colFull || groupAtEnd) {
        while (cur.length && cur[cur.length - 1].kind === "gap") cur.pop();
        if (cur.length) cols.push(cur);
        cur = [];
        if (line.kind === "gap") continue;
      }
      cur.push(line);
    }
    while (cur.length && cur[cur.length - 1].kind === "gap") cur.pop();
    if (cur.length) cols.push(cur);
    return cols;
  };

  const full = fill(perCol);
  if (full.length > 2) return full; // more than one page: fill columns top to bottom
  // One page: the shortest column height that still needs only two columns.
  for (let limit = Math.max(2, Math.floor(lines.length / 2)); limit < perCol; limit++) {
    const cols = fill(limit);
    if (cols.length <= 2) return cols;
  }
  return full;
}

function layoutContents(
  b: Builder,
  model: CatalogueModel,
  sectionPages: number[] | null,
  monthLabel: string,
  firstPageNumber: number
): LaidOutPage[] {
  const cols = contentsColumns(contentsLines(model));
  const pages: LaidOutPage[] = [];
  const colW = (CONTENT.right - CONTENT.left - CONTENTS.colGap) / 2;
  const entrySize = b.size("display", CONTENTS.entryCap);
  const groupSize = b.size("body", CONTENTS.groupCap);
  const titleSize = b.size("display", CONTENTS.titleCap);

  for (let p = 0; p * 2 < Math.max(cols.length, 1); p++) {
    const page = pageWithBackground(b, "contents", "porcelain");
    const title = "CONTENTS";
    const tInk = b.ink(title, "display", titleSize, titleSize * CONTENTS.titleTracking);
    page.nodes.push(
      b.centered({
        role: "contents-title",
        zone: "content",
        text: title,
        font: "display",
        size: titleSize,
        tracking: titleSize * CONTENTS.titleTracking,
        color: "plum",
        cx: CX,
        y: CONTENT.top - tInk.top,
      })
    );

    // Open the rows up to use the page, within limits.
    const longest = Math.max(1, ...[cols[p * 2], cols[p * 2 + 1]].map((c) => (c ? c.length : 0)));
    const rowH = Math.max(CONTENTS.minRowH, Math.min(CONTENTS.maxRowH, (CONTENTS.listTop - CONTENT.bottom) / longest));

    for (let c = 0; c < 2; c++) {
      const col = cols[p * 2 + c];
      if (!col) continue;
      const x0 = CONTENT.left + c * (colW + CONTENTS.colGap);
      const x1 = x0 + colW;
      col.forEach((line, i) => {
        const baseline = CONTENTS.listTop - i * rowH - CONTENTS.entryCap;
        if (line.kind === "group") {
          page.nodes.push(
            b.leftAligned({
              role: "contents-group",
              zone: "content",
              text: line.text,
              font: "body",
              size: groupSize,
              tracking: groupSize * CONTENTS.groupTracking,
              color: "berry",
              leftX: x0,
              y: baseline,
            })
          );
        } else if (line.kind === "entry") {
          const pageNo = sectionPages ? String(sectionPages[line.section] + 1) : "000";
          // A very long category name is set smaller to leave room for dots and the number.
          let cap: number = CONTENTS.entryCap;
          while (b.m.width(line.text, "display", b.size("display", cap)) > colW - 44 && cap > CONTENTS.entryMinCap) cap -= 0.2;
          const entryText = b.oneLine(line.text, "display", b.size("display", cap), colW - 44);
          const name = b.leftAligned({ role: "contents-entry", zone: "content", text: entryText, font: "display", size: b.size("display", cap), color: "espresso", leftX: x0, y: baseline, section: line.section });
          const num = b.rightAligned({ role: "contents-number", zone: "content", text: pageNo, font: "display", size: entrySize, color: "espresso", rightX: x1, y: baseline, section: line.section });
          page.nodes.push(name, num);
          const lx1 = name.ink.x + name.ink.w + 4.5;
          const lx2 = num.ink.x - 6;
          if (lx2 - lx1 > 8) {
            page.nodes.push({ t: "line", id: b.id(), role: "contents-leader", zone: "content", section: line.section, style: "dots", x1: lx1, x2: lx2, y: baseline + 0.9, color: "inkMuted" });
          }
          if (sectionPages) {
            const lo = Math.min(name.ink.y, num.ink.y) - 2;
            const hi = Math.max(name.ink.y + name.ink.h, num.ink.y + num.ink.h) + 2;
            page.nodes.push({ t: "link", id: b.id(), role: "link", zone: "content", section: line.section, rect: { x: x0, y: lo, w: colW, h: hi - lo }, targetPage: sectionPages[line.section] });
          }
        }
      });
    }
    addFooter(b, page, firstPageNumber + p, monthLabel);
    pages.push(page);
  }
  return pages;
}

function layoutCover(b: Builder, model: CatalogueModel, monthLabel: string, sizes: LayoutInput["imageSizes"]): LaidOutPage {
  const page = pageWithBackground(b, "cover", "pink");
  const P = COVER.patch;
  const areaW = PAGE.w - 2 * COVER.inset;
  const areaH = PAGE.h - 2 * COVER.inset;
  const pitchX = (areaW - COVER.box) / (COVER.cols - 1);
  const pitchY = (areaH - COVER.box) / (COVER.rows - 1);
  const midRow = (COVER.rows - 1) / 2;
  const patchCy = PAGE.h - COVER.inset - COVER.box / 2 - midRow * pitchY;
  const patchRect: Rect = { x: (PAGE.w - P.w) / 2, y: patchCy - P.h / 2, w: P.w, h: P.h };

  // Icon pattern: brick rows, all inside the inset, none under the title patch.
  // Icons are taken in a fixed stride through the list so look-alikes that sit
  // next to each other in the sheet (three kinds of olives) land apart.
  const available = model.coverKeys.filter((k) => sizes.has(k));
  const keys: string[] = [];
  if (available.length > 0) {
    const gcd = (x: number, y: number): number => (y === 0 ? x : gcd(y, x % y));
    let stride = Math.max(1, Math.round(available.length * 0.38));
    while (gcd(stride, available.length) !== 1) stride++;
    for (let i = 0; i < available.length; i++) keys.push(available[(i * stride) % available.length]);
  }
  if (keys.length > 0) {
    const keepOut: Rect = { x: patchRect.x - P.clearance, y: patchRect.y - P.clearance, w: patchRect.w + 2 * P.clearance, h: patchRect.h + 2 * P.clearance };
    let n = 0;
    for (let r = 0; r < COVER.rows; r++) {
      const odd = r % 2 === 1;
      const count = odd ? COVER.cols - 1 : COVER.cols;
      for (let c = 0; c < count; c++) {
        const slot: Rect = {
          x: COVER.inset + c * pitchX + (odd ? pitchX / 2 : 0),
          y: PAGE.h - COVER.inset - COVER.box - r * pitchY,
          w: COVER.box,
          h: COVER.box,
        };
        const hits = slot.x < keepOut.x + keepOut.w && slot.x + slot.w > keepOut.x && slot.y < keepOut.y + keepOut.h && slot.y + slot.h > keepOut.y;
        if (hits) continue;
        const key = keys[n % keys.length];
        n++;
        page.nodes.push({ t: "image", id: b.id(), role: "cover-pattern", zone: "safe", key, name: key, slot, box: fitImage(slot, sizes.get(key)) });
      }
    }
  }

  const patch: PatchNode = { t: "patch", id: b.id(), role: "cover-patch", zone: "safe", rect: patchRect, radius: P.radius, fill: "porcelain", stitch: "pinkDeep", stitchInset: P.stitchInset };
  page.nodes.push(patch);

  // Title: as large as the patch allows, up to the target cap height.
  const innerW = P.w - 2 * P.padX;
  let cap: number = COVER.titleCap;
  const widest = () => {
    const size = b.size("display", cap);
    return Math.max(...TITLE_LINES.map((l) => b.m.width(l, "display", size, size * COVER.titleTracking)));
  };
  while (widest() > innerW && cap > 12) cap -= 0.25;
  const size = b.size("display", cap);
  const tracking = size * COVER.titleTracking;
  const lineInks = TITLE_LINES.map((l) => b.ink(l, "display", size, tracking));
  const month = upper(monthLabel);
  const monthSize = b.size("body", COVER.monthCap);
  const monthTracking = monthSize * COVER.monthTracking;
  const monthInk = b.ink(month, "body", monthSize, monthTracking);

  // Stack by ink: line, gap, line, gap, month; then centre the stack on the patch.
  const baselines: number[] = [];
  let y = 0; // top of the stack = 0, going down (negative)
  lineInks.forEach((ink, i) => {
    if (i > 0) y -= COVER.titleLineGap;
    baselines.push(y - ink.top);
    y -= ink.top - ink.bottom;
  });
  y -= COVER.monthGap;
  const monthBaseline = y - monthInk.top;
  y -= monthInk.top - monthInk.bottom;
  const stackH = -y;
  const stackTop = patchCy + stackH / 2;

  TITLE_LINES.forEach((line, i) => {
    page.nodes.push(
      b.centered({ role: "cover-title", zone: "safe", text: line, font: "display", size, tracking, color: "plum", cx: PAGE.w / 2, y: stackTop + baselines[i], inside: patch.id })
    );
  });
  page.nodes.push(
    b.centered({ role: "cover-month", zone: "safe", text: month, font: "body", size: monthSize, tracking: monthTracking, color: "berry", cx: PAGE.w / 2, y: stackTop + monthBaseline, inside: patch.id })
  );
  return page;
}

// ---------------------------------------------------------------------------
// Whole document
// ---------------------------------------------------------------------------

export function layoutCatalogue(input: LayoutInput): LaidOutDoc {
  const { model, measurer, monthLabel, imageSizes } = input;
  const b = new Builder(measurer);
  const warnings: string[] = [];

  // Contents first, with placeholder numbers, only to learn how many pages it takes.
  const contentsCount = layoutContents(b, model, null, monthLabel, 2).length;
  const bodyOffset = 1 + contentsCount;

  const flow: Flow = { pages: [], page: undefined as unknown as LaidOutPage, top: 0, atTop: true };
  const sections: LaidOutSection[] = [];
  let alphabetsPage = -1;
  const pageRoom = CONTENT.top - CONTENT.bottom;

  model.regular.forEach((sec) => {
    const idx = sections.length;
    const rows = chunk(sec.items, GRID.cols).map((items) => iconRow(b, items, idx, imageSizes, warnings));
    const need = (flow.pages.length === 0 || flow.atTop ? 0 : HEADING.gapAbove) + HEAD_H + rows[0].h;
    if (flow.pages.length === 0 || need > room(flow) + 1e-6) newBodyPage(b, flow);
    else if (!flow.atTop) flow.top -= HEADING.gapAbove;
    placeHeading(b, flow, sec.title, idx);
    sections.push({ title: sec.title, kind: "regular", keys: sec.items.map((i) => i.key), page: bodyOffset + flow.pages.length - 1 });
    flowRows(b, flow, rows, sec.title, idx);
  });

  model.alphabets.forEach((sec, ai) => {
    const idx = sections.length;
    const titleSize = b.size("display", LETTERS.titleCap);

    type Block = { title: string | null; titleH: number; rows: PreparedRow[] };
    const blocks: Block[] = sec.families.map((fam) => {
      const rows: PreparedRow[] = [];
      if (fam.letters) {
        for (const half of [fam.letters.slice(0, 13), fam.letters.slice(13)]) {
          if (half.some(Boolean)) rows.push(letterRow(b, half, idx, imageSizes, warnings));
        }
      }
      // Designs with long names (no single character) are shown like regular icons.
      if (fam.others.some((g) => g.label.length > 14)) {
        for (const items of chunk(fam.others, GRID.cols)) rows.push(iconRow(b, items, idx, imageSizes, warnings));
      } else {
        for (const cells of chunk(fam.others, LETTERS.cols)) rows.push(letterRow(b, cells, idx, imageSizes, warnings));
      }
      const title = sec.singleFamily ? null : fam.title;
      const titleH = title ? b.ink(title, "display", titleSize).top + LETTERS.titleGap : 0;
      return { title, titleH, rows };
    });
    const blockH = (blk: Block) => blk.titleH + blk.rows.reduce((h, r, i) => h + r.h + (i < blk.rows.length - 1 ? r.gap : 0), 0);
    const firstBlockH = blocks.length ? blockH(blocks[0]) : 0;

    if (ai === 0) {
      // The Alphabets part opens on a fresh page under its own title.
      if (flow.pages.length === 0 || !flow.atTop) newBodyPage(b, flow);
      alphabetsPage = bodyOffset + flow.pages.length - 1;
      const size = b.size("display", OPENER.cap);
      const tracking = size * OPENER.tracking;
      const ink = b.ink("ALPHABETS", "display", size, tracking);
      flow.page.nodes.push(b.centered({ role: "opener", zone: "content", text: "ALPHABETS", font: "display", size, tracking, color: "plum", cx: CX, y: flow.top - ink.top }));
      flow.top -= ink.top + OPENER.below;
      flow.atTop = false;
    } else {
      const need = (flow.atTop ? 0 : HEADING.gapAbove) + HEAD_H + Math.min(firstBlockH, pageRoom - HEAD_H);
      if (need > room(flow) + 1e-6) newBodyPage(b, flow);
      else if (!flow.atTop) flow.top -= HEADING.gapAbove;
    }
    placeHeading(b, flow, sec.title, idx);

    const keys: string[] = [];
    for (const fam of sec.families) {
      if (fam.letters) for (const g of fam.letters) if (g) keys.push(g.key);
      for (const g of fam.others) keys.push(g.key);
    }
    sections.push({ title: sec.title, kind: "alphabet", keys, page: bodyOffset + flow.pages.length - 1 });

    blocks.forEach((blk, bi) => {
      const h = blockH(blk);
      const freshRoom = pageRoom - continuationHeight();
      // Keep a colourway together: move it to a new page if it fits one but not this one.
      // Never the first colourway, though: that would strand the heading above it.
      if (bi > 0 && h > room(flow) + 1e-6 && h <= freshRoom) {
        newBodyPage(b, flow);
        placeContinuation(b, flow, sec.title, idx);
      }
      if (blk.title) {
        // A title is never left alone at the foot of a page.
        const firstRow = blk.rows[0]?.h ?? 0;
        if (blk.titleH + firstRow > room(flow) + 1e-6) {
          newBodyPage(b, flow);
          placeContinuation(b, flow, sec.title, idx);
        }
        const famTitle = b.oneLine(blk.title, "display", titleSize, CONTENT.right - CONTENT.left - 10);
        const ink = b.ink(famTitle, "display", titleSize);
        flow.page.nodes.push(
          b.leftAligned({ role: "family-title", zone: "content", text: famTitle, font: "display", size: titleSize, color: "espresso", leftX: CONTENT.left + 5, y: flow.top - ink.top, section: idx })
        );
        flow.top -= blk.titleH;
        flow.atTop = false;
      }
      flowRows(b, flow, blk.rows, sec.title, idx);
      if (bi < blocks.length - 1) flow.top -= LETTERS.familyGap;
    });
  });

  // Footers and final contents (now that section pages are known).
  flow.pages.forEach((page, i) => addFooter(b, page, bodyOffset + i + 1, monthLabel));
  const contents = layoutContents(b, model, sections.map((s) => s.page), monthLabel, 2);
  if (contents.length !== contentsCount) throw new Error("Catalogue layout: contents page count changed between passes.");
  const cover = layoutCover(b, model, monthLabel, imageSizes);

  return { pages: [cover, ...contents, ...flow.pages], sections, alphabetsPage, title: TITLE, monthLabel, warnings };
}
