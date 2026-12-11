/**
 * Puts the catalogue together where the download happens: asks the server for
 * the icon images in batches, then builds the PDF. No DOM access in here, so
 * the same function runs under Node in tests.
 *
 * An icon whose image cannot be loaded after three tries is left out and
 * reported by name; the catalogue is still produced.
 */

import { buildCataloguePdf, catalogueMonthLabel, type BuildCatalogueResult } from "./index";
import { buildCatalogueModel, modelImageKeys, type CatalogueSourceIcon } from "./model";
import type { CatalogueImage } from "./render";

/** What POST /api/catalogue/thumbs returns. Bytes are base64. */
export type ThumbsResponse = {
  thumbs: Record<string, { w: number; h: number; jpeg: string; alpha: string }>;
  failed: string[];
};

export type AssembleInput = {
  icons: ReadonlyArray<CatalogueSourceIcon>;
  categories: ReadonlyArray<string>;
  alphabetCategories: ReadonlyArray<string>;
  /** Also include icons still marked DRAFT. */
  includeDrafts?: boolean;
  /** Sends one batch of Drive file ids to /api/catalogue/thumbs. */
  fetchThumbs: (ids: string[]) => Promise<ThumbsResponse>;
  /** Loads a file from /fonts. */
  fetchFont: (file: string) => Promise<Uint8Array>;
  onProgress?: (done: number, total: number) => void;
  now?: Date;
};

export type AssembleResult = BuildCatalogueResult & {
  monthLabel: string;
  fileName: string;
  /** Active icons that are not in the PDF, with the reason. */
  leftOut: { name: string; category: string; reason: string }[];
};

export const FONT_FILES = { display: "Abbode-NewYork-Font-1_0.ttf", body: "Abbode-Berlin-Font-1_0.ttf" } as const;

const BATCH = 20;
const PARALLEL = 3;
const PASSES = 3;

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function assembleCatalogue(input: AssembleInput): Promise<AssembleResult> {
  const { icons, categories, alphabetCategories, includeDrafts } = input;
  const now = input.now ?? new Date();

  const wantedModel = buildCatalogueModel({ icons, categories, alphabetCategories, includeDrafts });
  if (wantedModel.counts.total === 0) throw new Error("There are no icons to put in the catalogue.");

  const bySlug = new Map(icons.map((i) => [i.slug, i]));
  const wanted = new Set(modelImageKeys(wantedModel));
  const ids = [...new Set([...wanted].map((slug) => bySlug.get(slug)!.pngFileId!))];

  // Images, a batch at a time, a few batches at once; failures get two more tries.
  const byId = new Map<string, CatalogueImage>();
  let pending = ids;
  let lastError = "";
  input.onProgress?.(0, ids.length);
  for (let pass = 0; pass < PASSES && pending.length > 0; pass++) {
    const batches: string[][] = [];
    for (let i = 0; i < pending.length; i += BATCH) batches.push(pending.slice(i, i + BATCH));
    const failed: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        try {
          const res = await input.fetchThumbs(batch);
          for (const id of batch) {
            const t = res.thumbs?.[id];
            if (t) byId.set(id, { w: t.w, h: t.h, jpeg: fromBase64(t.jpeg), alpha: fromBase64(t.alpha) });
            else failed.push(id);
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          failed.push(...batch);
        }
        input.onProgress?.(byId.size, ids.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, worker));
    pending = failed;
  }
  if (byId.size === 0) throw new Error(`Could not load the icon images${lastError ? ` (${lastError})` : ""}.`);

  const missing = new Set(pending);
  const usable = icons.filter((i) => !i.pngFileId || !missing.has(i.pngFileId));
  const leftOut = [
    ...icons
      .filter((i) => wanted.has(i.slug) && i.pngFileId && missing.has(i.pngFileId))
      .map((i) => ({ name: i.name, category: i.category, reason: "image could not be loaded" })),
    ...wantedModel.skipped,
  ];

  const images = new Map<string, CatalogueImage>();
  for (const slug of wanted) {
    const img = byId.get(bySlug.get(slug)!.pngFileId!);
    if (img) images.set(slug, img);
  }

  const [display, body] = await Promise.all([input.fetchFont(FONT_FILES.display), input.fetchFont(FONT_FILES.body)]);
  const monthLabel = catalogueMonthLabel(now);
  const result = await buildCataloguePdf({
    icons: usable,
    categories,
    alphabetCategories,
    includeDrafts,
    monthLabel,
    fonts: { display, body },
    images,
    createdAt: now,
  });
  return { ...result, monthLabel, fileName: `Abbode Icon Catalogue - ${monthLabel}.pdf`, leftOut };
}
