/**
 * Draws a laid-out catalogue with pdf-lib. No layout decisions happen here:
 * every coordinate comes from layout.ts, already checked by verify.ts.
 *
 * Runs in the browser (the downloads page) and on the server (tests, samples).
 */

import {
  LineCapStyle,
  PDFDocument,
  PDFFont,
  PDFHexString,
  PDFName,
  PDFPage,
  PDFRef,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setCharacterSpacing,
} from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { WORDMARK_PATHS } from "../wordmark";
import { COLORS, PAGE, type ColorKey, type LaidOutDoc, type Node, type Rect } from "./layout";
import type { FontKey } from "./metrics";

/** Same shape lib/catalogue/thumb.ts produces. */
export type CatalogueImage = { w: number; h: number; jpeg: Uint8Array; alpha: Uint8Array };

export type RenderAssets = {
  fonts: Record<FontKey, Uint8Array>;
  images: ReadonlyMap<string, CatalogueImage>;
  /** Stamped as the PDF's creation date. */
  createdAt?: Date;
};

const WORDMARK_W = 1428.87;

const STITCH = { width: 0.8, dash: [2.6, 2.6] };
const DOTS = { width: 0.9, pitch: 3.4 };

function color(key: ColorKey) {
  const h = COLORS[key].slice(1);
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
}

/** Rounded rectangle as an SVG path with its top-left at 0,0 (y down, as drawSvgPath expects). */
function roundedRect(w: number, h: number, r: number): string {
  const R = Math.max(0, Math.min(r, w / 2, h / 2));
  const n = (v: number) => +v.toFixed(3);
  return (
    `M ${n(R)},0 H ${n(w - R)} A ${n(R)},${n(R)} 0 0 1 ${n(w)},${n(R)} V ${n(h - R)} ` +
    `A ${n(R)},${n(R)} 0 0 1 ${n(w - R)},${n(h)} H ${n(R)} A ${n(R)},${n(R)} 0 0 1 0,${n(h - R)} ` +
    `V ${n(R)} A ${n(R)},${n(R)} 0 0 1 ${n(R)},0 Z`
  );
}

export async function renderCatalogue(doc: LaidOutDoc, assets: RenderAssets): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const fonts: Record<FontKey, PDFFont> = {
    display: await pdf.embedFont(assets.fonts.display, { subset: true }),
    body: await pdf.embedFont(assets.fonts.body, { subset: true }),
  };

  // One image object per icon, however many times it is drawn.
  const imageRefs = new Map<string, PDFRef>();
  const imageRef = (key: string): PDFRef => {
    let ref = imageRefs.get(key);
    if (!ref) {
      const img = assets.images.get(key);
      if (!img) throw new Error(`Catalogue render: no image for "${key}".`);
      const mask = pdf.context.register(
        pdf.context.stream(img.alpha, {
          Type: "XObject",
          Subtype: "Image",
          Width: img.w,
          Height: img.h,
          ColorSpace: "DeviceGray",
          BitsPerComponent: 8,
          Filter: "FlateDecode",
        })
      );
      ref = pdf.context.register(
        pdf.context.stream(img.jpeg, {
          Type: "XObject",
          Subtype: "Image",
          Width: img.w,
          Height: img.h,
          ColorSpace: "DeviceRGB",
          BitsPerComponent: 8,
          Filter: "DCTDecode",
          SMask: mask,
        })
      );
      imageRefs.set(key, ref);
    }
    return ref;
  };

  const pages: PDFPage[] = doc.pages.map(() => pdf.addPage([PAGE.w, PAGE.h]));

  doc.pages.forEach((laid, pi) => {
    const page = pages[pi];
    const names = new Map<string, PDFName>();

    const drawNode = (node: Node) => {
      switch (node.t) {
        case "fill":
          page.drawRectangle({ x: node.rect.x, y: node.rect.y, width: node.rect.w, height: node.rect.h, color: color(node.color) });
          return;

        case "patch": {
          const { rect } = node;
          page.drawSvgPath(roundedRect(rect.w, rect.h, node.radius), { x: rect.x, y: rect.y + rect.h, color: color(node.fill) });
          const i = node.stitchInset;
          page.drawSvgPath(roundedRect(rect.w - 2 * i, rect.h - 2 * i, node.radius - i * 0.6), {
            x: rect.x + i,
            y: rect.y + rect.h - i,
            borderColor: color(node.stitch),
            borderWidth: STITCH.width,
            borderDashArray: STITCH.dash,
            borderLineCap: LineCapStyle.Round,
          });
          return;
        }

        case "line": {
          if (node.x2 <= node.x1) return;
          if (node.style === "stitch") {
            page.drawLine({
              start: { x: node.x1, y: node.y },
              end: { x: node.x2, y: node.y },
              thickness: STITCH.width,
              color: color(node.color),
              dashArray: STITCH.dash,
              lineCap: LineCapStyle.Round,
            });
          } else {
            // Dots sit on one shared grid so leaders line up from row to row.
            const start = Math.ceil(node.x1 / DOTS.pitch) * DOTS.pitch;
            if (start >= node.x2) return;
            page.drawLine({
              start: { x: start, y: node.y },
              end: { x: node.x2, y: node.y },
              thickness: DOTS.width,
              color: color(node.color),
              dashArray: [0.01, DOTS.pitch - 0.01],
              lineCap: LineCapStyle.Round,
            });
          }
          return;
        }

        case "wordmark": {
          const scale = node.rect.w / WORDMARK_W;
          for (const d of WORDMARK_PATHS) {
            page.drawSvgPath(d, { x: node.rect.x, y: node.rect.y + node.rect.h, scale, color: color(node.color) });
          }
          return;
        }

        case "image": {
          if (!node.box) return;
          let name = names.get(node.key);
          if (!name) {
            name = page.node.newXObject("Icon", imageRef(node.key));
            names.set(node.key, name);
          }
          page.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(node.box.w, 0, 0, node.box.h, node.box.x, node.box.y),
            drawObject(name),
            popGraphicsState()
          );
          return;
        }

        case "text": {
          const font = fonts[node.font];
          // The layout measured this string with the font file; pdf-lib must agree or positions are off.
          const drawn = font.widthOfTextAtSize(node.text, node.size);
          if (Math.abs(drawn - node.advance) > 0.02) {
            throw new Error(
              `Catalogue render: "${node.text}" measures ${drawn.toFixed(3)} pt when drawn but ${node.advance.toFixed(3)} pt in the layout.`
            );
          }
          if (node.tracking) page.pushOperators(setCharacterSpacing(node.tracking));
          page.drawText(node.text, { x: node.x, y: node.y, font, size: node.size, color: color(node.color) });
          if (node.tracking) page.pushOperators(setCharacterSpacing(0));
          return;
        }

        case "link": {
          const r: Rect = node.rect;
          const annot = pdf.context.register(
            pdf.context.obj({
              Type: "Annot",
              Subtype: "Link",
              Rect: [r.x, r.y, r.x + r.w, r.y + r.h],
              Border: [0, 0, 0],
              Dest: [pages[node.targetPage].ref, "XYZ", null, PAGE.h, null],
            })
          );
          page.node.addAnnot(annot);
          return;
        }
      }
    };

    laid.nodes.forEach(drawNode);
  });

  addOutline(pdf, pages, doc);

  pdf.setTitle(`${doc.title}, ${doc.monthLabel}`);
  pdf.setAuthor("Abbode");
  pdf.setCreator("Abbode Icons");
  pdf.setLanguage("en-US");
  const when = assets.createdAt ?? new Date();
  pdf.setCreationDate(when);
  pdf.setModificationDate(when);
  pdf.catalog.getOrCreateViewerPreferences().setDisplayDocTitle(true);

  return pdf.save();
}

/** Bookmarks: Contents, every category, and the alphabets grouped under "Alphabets". */
function addOutline(pdf: PDFDocument, pages: PDFPage[], doc: LaidOutDoc) {
  type Item = { title: string; page: number; children?: Item[] };
  const items: Item[] = [];
  const contentsPage = doc.pages.findIndex((p) => p.kind === "contents");
  if (contentsPage >= 0) items.push({ title: "Contents", page: contentsPage });
  for (const s of doc.sections) if (s.kind === "regular") items.push({ title: s.title, page: s.page });
  const alpha = doc.sections.filter((s) => s.kind === "alphabet");
  if (alpha.length > 0) {
    items.push({
      title: "Alphabets",
      page: doc.alphabetsPage >= 0 ? doc.alphabetsPage : alpha[0].page,
      children: alpha.map((s) => ({ title: s.title, page: s.page })),
    });
  }
  if (items.length === 0) return;

  const ctx = pdf.context;
  const rootRef = ctx.nextRef();

  const build = (list: Item[], parent: PDFRef): { first: PDFRef; last: PDFRef } => {
    const refs = list.map(() => ctx.nextRef());
    list.forEach((item, i) => {
      const dict = ctx.obj({
        Title: PDFHexString.fromText(item.title),
        Parent: parent,
        Dest: [pages[item.page].ref, "XYZ", null, PAGE.h, null],
      });
      if (i > 0) dict.set(PDFName.of("Prev"), refs[i - 1]);
      if (i < list.length - 1) dict.set(PDFName.of("Next"), refs[i + 1]);
      if (item.children && item.children.length > 0) {
        const kids = build(item.children, refs[i]);
        dict.set(PDFName.of("First"), kids.first);
        dict.set(PDFName.of("Last"), kids.last);
        // Negative count = closed by default.
        dict.set(PDFName.of("Count"), ctx.obj(-item.children.length));
      }
      ctx.assign(refs[i], dict);
    });
    return { first: refs[0], last: refs[refs.length - 1] };
  };

  const top = build(items, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: "Outlines", First: top.first, Last: top.last, Count: items.length }));
  pdf.catalog.set(PDFName.of("Outlines"), rootRef);
}
