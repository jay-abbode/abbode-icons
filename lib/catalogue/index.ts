/**
 * Abbode Icon Catalogue — the PDF clients get instead of app access.
 *
 *   model.ts   what goes in, in what order
 *   layout.ts  where every mark goes (measured, no drawing)
 *   verify.ts  proves the layout keeps its margins and shows every icon once
 *   render.ts  draws exactly that layout with pdf-lib
 *
 * buildCataloguePdf runs all four. It throws instead of returning a file when
 * the layout check finds a problem.
 */

import { layoutCatalogue, type LaidOutDoc } from "./layout";
import { Measurer, type FontKey } from "./metrics";
import { buildCatalogueModel, modelImageKeys, type CatalogueModel, type CatalogueSourceIcon } from "./model";
import { renderCatalogue, type CatalogueImage } from "./render";
import { verifyCatalogue, type VerifyReport } from "./verify";

export type { CatalogueImage } from "./render";
export type { CatalogueSourceIcon, CatalogueModel } from "./model";
export { buildCatalogueModel, modelImageKeys } from "./model";

export type BuildCatalogueInput = {
  icons: ReadonlyArray<CatalogueSourceIcon>;
  categories: ReadonlyArray<string>;
  alphabetCategories: ReadonlyArray<string>;
  /** Also include icons still marked DRAFT. */
  includeDrafts?: boolean;
  /** "December 2026" */
  monthLabel: string;
  fonts: Record<FontKey, Uint8Array>;
  /** Images by icon slug. Every icon in the catalogue must have one. */
  images: ReadonlyMap<string, CatalogueImage>;
  createdAt?: Date;
};

export type BuildCatalogueResult = {
  bytes: Uint8Array;
  model: CatalogueModel;
  doc: LaidOutDoc;
  report: VerifyReport;
};

export class CatalogueCheckError extends Error {
  constructor(readonly report: VerifyReport) {
    const first = report.violations.slice(0, 5).map((v) => `page ${v.page}: ${v.detail}`);
    super(
      `Catalogue layout check failed (${report.violations.length} problem${report.violations.length === 1 ? "" : "s"}): ` +
        first.join(" | ")
    );
    this.name = "CatalogueCheckError";
  }
}

/** "December 2026" for the given moment, in New York time. */
export function catalogueMonthLabel(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "long", year: "numeric" }).format(now);
}

export async function buildCataloguePdf(input: BuildCatalogueInput): Promise<BuildCatalogueResult> {
  const model = buildCatalogueModel(input);
  if (model.counts.total === 0) throw new Error("There are no icons to put in the catalogue.");
  const measurer = new Measurer(input.fonts);
  const imageSizes = new Map<string, { w: number; h: number }>();
  for (const key of modelImageKeys(model)) {
    const img = input.images.get(key);
    if (img) imageSizes.set(key, { w: img.w, h: img.h });
  }

  const doc = layoutCatalogue({ model, measurer, monthLabel: input.monthLabel, imageSizes });
  const report = verifyCatalogue(doc, model, measurer, imageSizes);
  if (!report.ok) throw new CatalogueCheckError(report);

  const bytes = await renderCatalogue(doc, { fonts: input.fonts, images: input.images, createdAt: input.createdAt });
  return { bytes, model, doc, report };
}
