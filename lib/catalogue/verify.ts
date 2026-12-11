/**
 * Checks a laid-out catalogue before it is drawn. Pure geometry and
 * bookkeeping over the same node list the renderer draws, so it runs wherever
 * the catalogue is built (browser, server, tests).
 *
 * buildCataloguePdf refuses to produce a file when this reports a violation:
 * a catalogue with something over a margin, on top of something else, cut by a
 * page break, or missing an icon must fail loudly, never download quietly.
 */

import {
  CONTENT,
  COVER,
  FOOTER,
  GRID,
  LETTERS,
  PAGE,
  SAFE_INSET,
  TITLE,
  type ImageNode,
  type LaidOutDoc,
  type Node,
  type Rect,
  type TextNode,
} from "./layout";
import type { CatalogueModel } from "./model";
import type { Measurer } from "./metrics";

export type Violation = { page: number; rule: string; detail: string };

export type VerifyStats = {
  pages: number;
  icons: number;
  sections: number;
  /** Smallest distance from any mark (page colour aside) to each page edge, over all pages. */
  tightest: { left: number; right: number; top: number; bottom: number };
  /** Same, for category/icon/name content only (footer and cover excluded). */
  tightestContent: { left: number; right: number; top: number; bottom: number };
  /** Caption lines set below the standard size to fit their column. */
  captionsShrunk: number;
  /** Cap height (pt) of the smallest caption. */
  smallestCaption: number;
  maxCaptionLines: number;
};

export type VerifyReport = { ok: boolean; violations: Violation[]; stats: VerifyStats };

const EPS = 0.01;

const right = (r: Rect) => r.x + r.w;
const top = (r: Rect) => r.y + r.h;

function within(inner: Rect, outer: Rect, eps = EPS): boolean {
  return inner.x >= outer.x - eps && right(inner) <= right(outer) + eps && inner.y >= outer.y - eps && top(inner) <= top(outer) + eps;
}

function overlap(a: Rect, b: Rect, eps = EPS): boolean {
  return a.x < right(b) - eps && right(a) > b.x + eps && a.y < top(b) - eps && top(a) > b.y + eps;
}

/** The area a node marks. */
export function nodeRect(n: Node): Rect | null {
  switch (n.t) {
    case "text":
      return n.ink.w > 0 && n.ink.h > 0 ? n.ink : null;
    case "image":
      return n.box;
    case "patch":
    case "fill":
    case "wordmark":
    case "link":
      return n.rect;
    case "line":
      return { x: n.x1, y: n.y - 0.6, w: n.x2 - n.x1, h: 1.2 };
  }
}

const describe = (n: Node): string => {
  if (n.t === "text") return `text "${n.text}"`;
  if (n.t === "image") return `image "${n.name}"`;
  return `${n.t} (${n.role})`;
};

const fmt = (r: Rect) => `x ${r.x.toFixed(1)}–${right(r).toFixed(1)}, y ${r.y.toFixed(1)}–${top(r).toFixed(1)}`;

/** True when `shown` is `full`, or `full` cut short and ended with an ellipsis (only for absurdly long names). */
const sameOrCut = (shown: string, full: string) =>
  shown === full || (shown.endsWith("\u2026") && shown.length > 1 && full.startsWith(shown.slice(0, -1).trimEnd()));

export function verifyCatalogue(
  doc: LaidOutDoc,
  model: CatalogueModel,
  measurer: Measurer,
  imageSizes: ReadonlyMap<string, { w: number; h: number }>,
  opts: { allowMissingImages?: boolean } = {}
): VerifyReport {
  const violations: Violation[] = [];
  const fail = (page: number, rule: string, detail: string) => violations.push({ page: page + 1, rule, detail });

  const pageRect: Rect = { x: 0, y: 0, w: PAGE.w, h: PAGE.h };
  const safe: Rect = { x: SAFE_INSET, y: SAFE_INSET, w: PAGE.w - 2 * SAFE_INSET, h: PAGE.h - 2 * SAFE_INSET };
  const content: Rect = { x: CONTENT.left, y: CONTENT.bottom, w: CONTENT.right - CONTENT.left, h: CONTENT.top - CONTENT.bottom };
  const footer: Rect = { x: FOOTER.left, y: FOOTER.bottom, w: FOOTER.right - FOOTER.left, h: FOOTER.top - FOOTER.bottom };

  // Static sanity of the page spec itself.
  if (!within(content, safe) || !within(footer, safe)) fail(0, "spec", "Content or footer area extends past the safe area.");
  if (CONTENT.bottom < FOOTER.top + 8) fail(0, "spec", "Content area and footer band are closer than 8 pt.");
  if (Math.abs(CONTENT.left - (PAGE.w - CONTENT.right)) > EPS) fail(0, "spec", "Left and right margins differ.");

  const tight = { left: Infinity, right: Infinity, top: Infinity, bottom: Infinity };
  const tightC = { left: Infinity, right: Infinity, top: Infinity, bottom: Infinity };
  let captionsShrunk = 0;
  let smallestCaption = Infinity;
  let icons = 0;
  // Font size of a standard caption, and the factor from font size to cap height.
  const capPerPt = measurer.ink("H", "display", 1)!.top;
  const captionSize = GRID.captionCap / capPerPt;

  // Per-section image keys in drawing order, to prove nothing was dropped, duplicated or reordered.
  const drawnKeys: string[][] = doc.sections.map(() => []);

  doc.pages.forEach((page, pi) => {
    const nodes = page.nodes;
    const byId = new Map(nodes.map((n) => [n.id, n]));

    // ---- R1: every mark inside its zone -----------------------------------
    for (const n of nodes) {
      const r = nodeRect(n);
      if (!r) continue;
      if (n.zone === "bleed") {
        if (n.t !== "fill" || !within(pageRect, r)) fail(pi, "bleed", `${describe(n)} is marked full-bleed but is not a full-page colour.`);
        continue;
      }
      if (!within(r, safe)) fail(pi, "safe-area", `${describe(n)} reaches outside the 0.5 in safe area (${fmt(r)}).`);
      if (n.zone === "content" && !within(r, content)) fail(pi, "margins", `${describe(n)} is outside the content margins (${fmt(r)}).`);
      if (n.zone === "footer" && !within(r, footer)) fail(pi, "footer", `${describe(n)} is outside the footer band (${fmt(r)}).`);
      if (n.zone === "content" && page.kind === "cover") fail(pi, "zone", `${describe(n)} is content on the cover.`);

      if (n.t !== "link") {
        tight.left = Math.min(tight.left, r.x);
        tight.right = Math.min(tight.right, PAGE.w - right(r));
        tight.bottom = Math.min(tight.bottom, r.y);
        tight.top = Math.min(tight.top, PAGE.h - top(r));
        if (n.zone === "content") {
          tightC.left = Math.min(tightC.left, r.x);
          tightC.right = Math.min(tightC.right, PAGE.w - right(r));
          tightC.bottom = Math.min(tightC.bottom, r.y);
          tightC.top = Math.min(tightC.top, PAGE.h - top(r));
        }
      }
    }

    // ---- R2: nothing on top of anything else ------------------------------
    const solid = nodes.filter((n) => n.t !== "fill" && n.t !== "link" && nodeRect(n));
    for (let i = 0; i < solid.length; i++) {
      for (let j = i + 1; j < solid.length; j++) {
        const a = solid[i];
        const b = solid[j];
        if (a.inside === b.id || b.inside === a.id) continue;
        if (overlap(nodeRect(a)!, nodeRect(b)!)) {
          fail(pi, "overlap", `${describe(a)} overlaps ${describe(b)}.`);
        }
      }
    }
    for (const n of nodes) {
      if (n.inside === undefined) continue;
      const parent = byId.get(n.inside);
      const r = nodeRect(n);
      if (!parent || parent.t !== "patch" || !r) {
        fail(pi, "inside", `${describe(n)} points at a container that is not on this page.`);
        continue;
      }
      // Text on a patch must clear the stitched border too.
      const inset = parent.stitchInset + 1.5;
      const inner: Rect = { x: parent.rect.x + inset, y: parent.rect.y + inset, w: parent.rect.w - 2 * inset, h: parent.rect.h - 2 * inset };
      if (!within(r, inner)) fail(pi, "patch-fit", `${describe(n)} does not fit inside its patch.`);
    }

    // ---- R3: text stays in its column; R11: glyph coverage ----------------
    for (const n of nodes) {
      if (n.t !== "text") continue;
      const miss = measurer.missing(n.text, n.font);
      if (miss.length) fail(pi, "glyphs", `${describe(n)} uses characters the font cannot draw: ${miss.join(" ")}`);
      if (n.column && !within(n.ink, n.column)) fail(pi, "column", `${describe(n)} is wider or taller than its column.`);
      if (n.role === "caption") {
        if (n.size < captionSize - 1e-6) captionsShrunk++;
        smallestCaption = Math.min(smallestCaption, n.size * capPerPt);
      }
    }

    // ---- R4: images fit their slot, undistorted, centred ------------------
    const images = nodes.filter((n): n is ImageNode => n.t === "image");
    for (const im of images) {
      if (im.role === "icon" || im.role === "glyph") {
        icons++;
        if (im.section === undefined) fail(pi, "section", `${describe(im)} belongs to no category.`);
        else drawnKeys[im.section].push(im.key);
      }
      if (!im.box) {
        if (!opts.allowMissingImages) fail(pi, "image-missing", `${describe(im)} has no image.`);
        continue;
      }
      if (!within(im.box, im.slot)) fail(pi, "image-fit", `${describe(im)} is larger than its slot.`);
      const size = imageSizes.get(im.key);
      if (!size) {
        fail(pi, "image-missing", `${describe(im)} is placed but has no image data.`);
        continue;
      }
      const want = size.w / size.h;
      const got = im.box.w / im.box.h;
      if (Math.abs(got - want) / want > 0.002) fail(pi, "image-aspect", `${describe(im)} is stretched (${got.toFixed(3)} vs ${want.toFixed(3)}).`);
      const cxOff = im.box.x + im.box.w / 2 - (im.slot.x + im.slot.w / 2);
      const cyOff = im.box.y + im.box.h / 2 - (im.slot.y + im.slot.h / 2);
      if (Math.abs(cxOff) > EPS || Math.abs(cyOff) > EPS) fail(pi, "image-centre", `${describe(im)} is not centred in its slot.`);
      const fills = Math.max(im.box.w / im.slot.w, im.box.h / im.slot.h);
      if (fills < 1 - 0.001) fail(pi, "image-size", `${describe(im)} does not fill its slot in either direction.`);
    }

    // ---- R5: grid rows are straight and on the column grid ----------------
    const rows = new Map<number, ImageNode[]>();
    for (const im of images) {
      if (im.row === undefined) continue;
      const list = rows.get(im.row);
      if (list) list.push(im);
      else rows.set(im.row, [im]);
    }
    for (const [, list] of rows) {
      const first = list[0];
      const cols = first.role === "glyph" ? LETTERS.cols : GRID.cols;
      const cellW = (CONTENT.right - CONTENT.left) / cols;
      const seen = new Set<number>();
      for (const im of list) {
        if (Math.abs(im.slot.y - first.slot.y) > EPS || Math.abs(im.slot.w - first.slot.w) > EPS || Math.abs(im.slot.h - first.slot.h) > EPS) {
          fail(pi, "row", `${describe(im)} is not level with the rest of its row.`);
        }
        const c = (im.slot.x + im.slot.w / 2 - CONTENT.left) / cellW - 0.5;
        if (Math.abs(c - Math.round(c)) > 1e-4 || Math.round(c) < 0 || Math.round(c) >= cols) {
          fail(pi, "grid", `${describe(im)} is off the ${cols}-column grid.`);
        } else if (seen.has(Math.round(c))) {
          fail(pi, "grid", `${describe(im)} shares a column with another icon in its row.`);
        }
        seen.add(Math.round(c));
      }
    }
    // Caption sits under its own image with breathing room.
    for (const n of nodes) {
      if (n.t !== "text" || (n.role !== "caption" && n.role !== "glyph-label") || n.row === undefined) continue;
      const rowImages = rows.get(n.row) ?? [];
      const slotBottom = Math.min(...rowImages.map((im) => im.slot.y));
      if (top(n.ink) > slotBottom - 1.5) fail(pi, "caption-gap", `${describe(n)} is closer than 1.5 pt to the image above it.`);
    }

    // ---- R8: page furniture ------------------------------------------------
    const texts = nodes.filter((n): n is TextNode => n.t === "text");
    if (page.kind === "cover") {
      if (pi !== 0) fail(pi, "cover", "Cover is not the first page.");
      const title = texts.filter((t) => t.role === "cover-title").map((t) => t.text).join(" ");
      if (title !== TITLE.toUpperCase()) fail(pi, "cover", `Cover title reads "${title}".`);
      const month = texts.filter((t) => t.role === "cover-month");
      if (month.length !== 1 || month[0].text !== doc.monthLabel.toUpperCase()) fail(pi, "cover", "Cover month is missing or wrong.");
      const patch = nodes.find((n) => n.role === "cover-patch");
      if (!patch || patch.t !== "patch") fail(pi, "cover", "Cover title patch is missing.");
      else {
        // Pattern keeps its distance from the title patch.
        const c = COVER.patch.clearance - EPS;
        const keep: Rect = { x: patch.rect.x - c, y: patch.rect.y - c, w: patch.rect.w + 2 * c, h: patch.rect.h + 2 * c };
        for (const im of images) if (im.box && overlap(im.slot, keep)) fail(pi, "cover", `${describe(im)} crowds the title.`);
        // Patch centred left to right.
        if (Math.abs(patch.rect.x - (PAGE.w - right(patch.rect))) > EPS) fail(pi, "cover", "Title patch is not centred.");
      }
      if (nodes.some((n) => n.zone === "footer")) fail(pi, "cover", "Cover carries a footer.");
    } else {
      const pageNo = texts.filter((t) => t.role === "footer-page");
      if (pageNo.length !== 1 || pageNo[0].text !== String(pi + 1)) fail(pi, "footer", "Page number is missing or wrong.");
      else if (Math.abs(right(pageNo[0].ink) - FOOTER.right) > 0.05) fail(pi, "footer", "Page number is not on the right margin.");
      const month = texts.filter((t) => t.role === "footer-month");
      if (month.length !== 1 || month[0].text !== doc.monthLabel.toUpperCase()) fail(pi, "footer", "Footer month is missing or wrong.");
      const mark = nodes.filter((n) => n.role === "footer-mark");
      if (mark.length !== 1) fail(pi, "footer", "Footer wordmark is missing.");
      else if (Math.abs(nodeRect(mark[0])!.x - FOOTER.left) > EPS) fail(pi, "footer", "Footer wordmark is not on the left margin.");
    }

    // ---- R10: no blank pages -----------------------------------------------
    const substance = nodes.filter((n) => n.zone !== "bleed" && n.zone !== "footer" && n.t !== "link");
    if (substance.length === 0) fail(pi, "blank", "Page has no content.");
    if (page.kind === "body" && !images.some((im) => im.role === "icon" || im.role === "glyph")) {
      fail(pi, "blank", "Body page shows no icons.");
    }
  });

  // ---- R12: the words under each image are that icon's name ------------------
  const expectedText = new Map<string, { icon: string; glyph: string }>();
  for (const sec of model.regular) for (const it of sec.items) expectedText.set(it.key, { icon: it.name, glyph: it.name });
  for (const sec of model.alphabets)
    for (const f of sec.families) {
      if (f.letters) for (const g of f.letters) if (g) expectedText.set(g.key, { icon: g.name, glyph: g.label });
      for (const g of f.others) expectedText.set(g.key, { icon: g.name, glyph: g.label });
    }
  const squash = (t: string) => t.replace(/\s+/g, "");
  doc.pages.forEach((page, pi) => {
    const captionsByCell = new Map<string, TextNode[]>();
    for (const n of page.nodes) {
      if (n.t !== "text" || (n.role !== "caption" && n.role !== "glyph-label")) continue;
      const k = `${n.row}:${n.cell}`;
      const list = captionsByCell.get(k);
      if (list) list.push(n);
      else captionsByCell.set(k, [n]);
    }
    for (const n of page.nodes) {
      if (n.t !== "image" || (n.role !== "icon" && n.role !== "glyph")) continue;
      const want = expectedText.get(n.key);
      const lines = (captionsByCell.get(`${n.row}:${n.cell}`) ?? []).slice().sort((x, y) => y.y - x.y);
      if (!want) {
        fail(pi, "caption", `${describe(n)} is not an icon of this catalogue.`);
        continue;
      }
      if (lines.length === 0) {
        fail(pi, "caption", `${describe(n)} has no name under it.`);
        continue;
      }
      const shown = squash(lines.map((l) => l.text).join(" "));
      const expected = squash(n.role === "icon" ? want.icon : want.glyph);
      if (shown !== expected) fail(pi, "caption", `${describe(n)} is labelled "${lines.map((l) => l.text).join(" ")}".`);
      // The name sits under its own image, centred on it.
      for (const l of lines) {
        const off = l.ink.x + l.ink.w / 2 - (n.slot.x + n.slot.w / 2);
        if (Math.abs(off) > 0.05) fail(pi, "caption", `${describe(l)} is not centred under its image.`);
      }
    }
  });

  // ---- R6: completeness against the model ----------------------------------
  const modelKeys: string[][] = [
    ...model.regular.map((s) => s.items.map((i) => i.key)),
    ...model.alphabets.map((s) => {
      const keys: string[] = [];
      for (const f of s.families) {
        if (f.letters) for (const g of f.letters) if (g) keys.push(g.key);
        for (const g of f.others) keys.push(g.key);
      }
      return keys;
    }),
  ];
  const modelTitles = [...model.regular.map((s) => s.title), ...model.alphabets.map((s) => s.title)];
  if (modelKeys.length !== doc.sections.length) {
    fail(0, "complete", `Catalogue has ${modelKeys.length} categories but ${doc.sections.length} were laid out.`);
  }
  doc.sections.forEach((sec, i) => {
    const want = modelKeys[i] ?? [];
    const got = drawnKeys[i];
    if (sec.title !== modelTitles[i]) fail(sec.page, "complete", `Category ${i + 1} is "${sec.title}", expected "${modelTitles[i]}".`);
    if (want.length !== got.length) {
      fail(sec.page, "complete", `"${sec.title}" has ${want.length} icons but ${got.length} are on the pages.`);
    } else {
      for (let k = 0; k < want.length; k++) {
        if (want[k] !== got[k]) {
          fail(sec.page, "complete", `"${sec.title}": icon ${k + 1} is "${got[k]}", expected "${want[k]}".`);
          break;
        }
      }
    }
    if (new Set(got).size !== got.length) fail(sec.page, "complete", `"${sec.title}" shows an icon twice.`);
  });
  if (icons !== model.counts.total) fail(0, "complete", `${icons} icons are on the pages; the catalogue has ${model.counts.total}.`);

  // ---- R7: headings and continuations ---------------------------------------
  let lastPos = { page: -1, y: Infinity };
  doc.sections.forEach((sec, i) => {
    const headPage = doc.pages[sec.page];
    if (!headPage) {
      fail(0, "heading", `"${sec.title}" has no page.`);
      return;
    }
    const patches = doc.pages.flatMap((p, pi) => p.nodes.filter((n) => n.role === "heading-patch" && n.section === i).map((n) => ({ n, pi })));
    if (patches.length !== 1 || patches[0].pi !== sec.page) {
      fail(sec.page, "heading", `"${sec.title}" should have exactly one heading, on its first page.`);
      return;
    }
    const headRect = nodeRect(patches[0].n)!;
    const headText = headPage.nodes.find((n): n is TextNode => n.t === "text" && n.role === "heading-text" && n.section === i);
    if (!headText || !sameOrCut(headText.text, sec.title.toUpperCase())) fail(sec.page, "heading", `Heading for "${sec.title}" has the wrong text.`);

    // Categories appear in order, top to bottom, page after page.
    if (sec.page < lastPos.page || (sec.page === lastPos.page && headRect.y > lastPos.y)) {
      fail(sec.page, "order", `"${sec.title}" is out of order.`);
    }
    lastPos = { page: sec.page, y: headRect.y };

    doc.pages.forEach((p, pi) => {
      const mine = p.nodes.filter((n): n is ImageNode => n.t === "image" && n.section === i && (n.role === "icon" || n.role === "glyph"));
      if (mine.length === 0) {
        if (pi === sec.page) fail(pi, "orphan-heading", `"${sec.title}" heading has no icons under it on its page.`);
        return;
      }
      const highest = Math.max(...mine.map((im) => top(im.slot)));
      if (pi === sec.page) {
        if (highest > headRect.y + EPS) fail(pi, "heading", `Icons of "${sec.title}" sit above its heading.`);
        if (headRect.y - highest > 60) fail(pi, "heading", `"${sec.title}" heading is detached from its first row.`);
      } else {
        if (pi < sec.page) fail(pi, "order", `Icons of "${sec.title}" appear before its heading.`);
        const cont = p.nodes.find((n): n is TextNode => n.t === "text" && n.role === "cont-text" && n.section === i);
        if (!cont) fail(pi, "continuation", `"${sec.title}" continues on this page without a label.`);
        else {
          if (cont.ink.y < highest) fail(pi, "continuation", `"${sec.title}" continuation label is not above its icons.`);
          if (Math.abs(top(cont.ink) - CONTENT.top) > 0.05) fail(pi, "continuation", `"${sec.title}" continuation label is not at the top of the page.`);
        }
      }
    });
  });

  // Every body page starts at the same top line.
  doc.pages.forEach((p, pi) => {
    if (p.kind !== "body") return;
    const marks = p.nodes.filter((n) => n.zone === "content" && n.t !== "link" && n.t !== "line" && nodeRect(n));
    if (marks.length === 0) return;
    const highest = Math.max(...marks.map((n) => top(nodeRect(n)!)));
    if (Math.abs(highest - CONTENT.top) > 0.05) fail(pi, "top-margin", `First mark sits ${(PAGE.h - highest).toFixed(2)} pt from the top; every page should start at ${PAGE.h - CONTENT.top} pt.`);
  });

  // ---- R9: contents ----------------------------------------------------------
  const contentsNodes = doc.pages.flatMap((p, pi) => (p.kind === "contents" ? p.nodes.map((n) => ({ n, pi })) : []));
  if (doc.pages.filter((p) => p.kind === "contents").length === 0) fail(0, "contents", "Contents page is missing.");
  doc.sections.forEach((sec, i) => {
    const entry = contentsNodes.filter(({ n }) => n.role === "contents-entry" && n.section === i);
    const num = contentsNodes.filter(({ n }) => n.role === "contents-number" && n.section === i);
    const link = contentsNodes.filter(({ n }) => n.role === "link" && n.section === i);
    if (entry.length !== 1 || !sameOrCut((entry[0].n as TextNode).text, sec.title)) fail(1, "contents", `"${sec.title}" is not listed exactly once.`);
    if (num.length !== 1 || (num[0].n as TextNode).text !== String(sec.page + 1)) fail(1, "contents", `"${sec.title}" has the wrong page number in the contents.`);
    if (link.length !== 1 || link[0].n.t !== "link" || link[0].n.targetPage !== sec.page) fail(1, "contents", `"${sec.title}" link does not go to its page.`);
    if (entry.length === 1 && num.length === 1 && link.length === 1) {
      const e = (entry[0].n as TextNode).ink;
      const u = (num[0].n as TextNode).ink;
      const l = nodeRect(link[0].n)!;
      if (!within(e, l, 0.5) || !within(u, l, 0.5)) fail(entry[0].pi, "contents", `"${sec.title}" link area does not cover its line.`);
      if (right(e) > u.x - 10) fail(entry[0].pi, "contents", `"${sec.title}" runs into its page number.`);
    }
  });

  const captions = doc.pages.flatMap((p) => p.nodes.filter((n): n is TextNode => n.t === "text" && n.role === "caption"));
  const linesPerCaption = new Map<string, number>();
  for (const c of captions) {
    const k = `${c.row}:${c.cell}`;
    linesPerCaption.set(k, (linesPerCaption.get(k) ?? 0) + 1);
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      pages: doc.pages.length,
      icons,
      sections: doc.sections.length,
      tightest: tight,
      tightestContent: tightC,
      captionsShrunk,
      smallestCaption: isFinite(smallestCaption) ? smallestCaption : 0,
      maxCaptionLines: Math.max(0, ...linesPerCaption.values()),
    },
  };
}
