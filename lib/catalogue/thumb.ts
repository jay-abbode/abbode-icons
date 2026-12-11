/**
 * Server-only: turns one icon PNG into the small image the catalogue PDF embeds.
 *
 * A PNG with transparency is expensive inside a PDF (pdf-lib stores it as raw
 * deflated pixels: ~70-100 KB per icon at print size, 60+ MB for the catalogue).
 * Instead each icon is stored the way print software does it: a JPEG for the
 * colour and a separate 8-bit mask for the transparency. Same look, about a
 * tenth of the size, and the transparency is real, so an icon sits correctly
 * on any page colour (porcelain pages, the pink cover).
 *
 * Steps: trim the transparent border, scale so the longer side is `maxPx`,
 * split colour from alpha, and extend the icon's edge colours outwards under
 * the transparent area so JPEG compression has nothing foreign to smear into
 * the visible edge (no light or dark fringe).
 */

import sharp from "sharp";
import { deflateSync } from "zlib";

export type CatalogueThumb = {
  /** Pixel size of both the JPEG and the mask. */
  w: number;
  h: number;
  /** Baseline RGB JPEG, straight (not premultiplied) colour. */
  jpeg: Uint8Array;
  /** zlib-deflated 8-bit alpha, w*h bytes once inflated. Goes into the PDF as-is. */
  alpha: Uint8Array;
};

/** Alpha at or below this counts as empty when trimming. */
const TRIM_ALPHA = 8;
/** Pixels this opaque or more are trusted as colour sources for the edge fill. */
const SOLID_ALPHA = 48;
/** How far (px) edge colours are carried into the transparent area. */
const BLEED_PX = 12;
/** Fill for transparent area beyond the bleed. Never visible; flat = cheap to compress. */
const FAR_FILL: [number, number, number] = [255, 252, 247];

/** Longest side, in pixels, of a regular icon (drawn 70 pt wide: about 205 dpi). */
export const ICON_THUMB_PX = 200;
/** Longest side of an alphabet letter (drawn 30 pt wide: about 230 dpi). */
export const LETTER_THUMB_PX = 96;

export async function makeCatalogueThumb(
  png: Buffer | Uint8Array,
  maxPx: number,
  quality = 80
): Promise<CatalogueThumb> {
  const src = sharp(png, { failOn: "error" }).ensureAlpha();
  const { data: full, info: fullInfo } = await src
    .clone()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Bounding box of everything that isn't transparent.
  const W = fullInfo.width;
  const H = fullInfo.height;
  let minX = W,
    minY = H,
    maxX = -1,
    maxY = -1;
  for (let y = 0; y < H; y++) {
    const row = y * W * 4;
    for (let x = 0; x < W; x++) {
      if (full[row + x * 4 + 3] > TRIM_ALPHA) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error("PNG is fully transparent");

  const { data, info } = await src
    .clone()
    .extract({ left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1 })
    .resize(maxPx, maxPx, { fit: "inside", withoutEnlargement: true, kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const n = w * h;
  const rgb = Buffer.alloc(n * 3);
  const alpha = Buffer.alloc(n);
  // 1 = colour is known (solid pixel or already filled), 0 = still to fill.
  const known = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const a = data[i * 4 + 3];
    // 16 alpha levels (0, 17, ... 255): edges stay smooth, the mask compresses to under half.
    alpha[i] = Math.round(a / 17) * 17;
    if (a >= SOLID_ALPHA) {
      rgb[i * 3] = data[i * 4];
      rgb[i * 3 + 1] = data[i * 4 + 1];
      rgb[i * 3 + 2] = data[i * 4 + 2];
      known[i] = 1;
    }
  }

  // Carry edge colours outwards, one ring per pass.
  let frontier: number[] = [];
  for (let i = 0; i < n; i++) if (!known[i]) frontier.push(i);
  for (let pass = 0; pass < BLEED_PX && frontier.length > 0; pass++) {
    const filled: number[] = [];
    const colours: number[] = [];
    const rest: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      let r = 0,
        g = 0,
        b = 0,
        c = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const j = yy * w + xx;
          if (known[j]) {
            r += rgb[j * 3];
            g += rgb[j * 3 + 1];
            b += rgb[j * 3 + 2];
            c++;
          }
        }
      }
      if (c > 0) {
        filled.push(i);
        colours.push(Math.round(r / c), Math.round(g / c), Math.round(b / c));
      } else {
        rest.push(i);
      }
    }
    // Apply after the scan so one pass grows exactly one ring.
    filled.forEach((i, k) => {
      rgb[i * 3] = colours[k * 3];
      rgb[i * 3 + 1] = colours[k * 3 + 1];
      rgb[i * 3 + 2] = colours[k * 3 + 2];
      known[i] = 1;
    });
    frontier = rest;
  }
  for (const i of frontier) {
    rgb[i * 3] = FAR_FILL[0];
    rgb[i * 3 + 1] = FAR_FILL[1];
    rgb[i * 3 + 2] = FAR_FILL[2];
  }

  const jpeg = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } })
    .jpeg({
      quality,
      chromaSubsampling: "4:4:4",
      progressive: false,
      trellisQuantisation: true,
      overshootDeringing: true,
    })
    .toBuffer();

  return {
    w,
    h,
    jpeg: new Uint8Array(jpeg),
    alpha: new Uint8Array(deflateSync(alpha, { level: 9 })),
  };
}
