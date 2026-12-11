/**
 * POST /api/catalogue/thumbs
 *
 * Images for the Icon Catalogue PDF. The downloads page posts a batch of icon
 * PNG file ids; each PNG is pulled from Drive and turned into the small
 * JPEG + transparency mask the PDF embeds (lib/catalogue/thumb).
 *
 * Only ids that are the PNG of an icon in the catalog are fetched, never an
 * arbitrary Drive file. Signed-in users only, not cached.
 */

import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getDriveClient } from "@/lib/google";
import { getIconCatalog } from "@/lib/sheets";
import { ICON_THUMB_PX, LETTER_THUMB_PX, makeCatalogueThumb } from "@/lib/catalogue/thumb";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_IDS = 24;
const CONCURRENCY = 6;

type WireThumb = { w: number; h: number; jpeg: string; alpha: string };

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  let ids: string[] = [];
  try {
    const body = (await request.json()) as { ids?: unknown };
    if (Array.isArray(body.ids)) {
      ids = [...new Set(body.ids.filter((x): x is string => typeof x === "string"))].slice(0, MAX_IDS);
    }
  } catch {
    return new NextResponse("Bad request", { status: 400 });
  }

  try {
    const catalog = await getIconCatalog();
    // Pixel size per PNG: letters are drawn small, everything else at icon size.
    const sizeFor = new Map<string, number>();
    for (const icon of catalog.icons) {
      if (!icon.pngFileId) continue;
      const px = icon.isAlphabet ? LETTER_THUMB_PX : ICON_THUMB_PX;
      sizeFor.set(icon.pngFileId, Math.max(sizeFor.get(icon.pngFileId) ?? 0, px));
    }

    const drive = getDriveClient();
    const thumbs: Record<string, WireThumb> = {};
    const failed: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        const px = sizeFor.get(id);
        if (!px) {
          failed.push(id);
          continue;
        }
        try {
          const res = await drive.files.get(
            { fileId: id, alt: "media", supportsAllDrives: true },
            { responseType: "arraybuffer" }
          );
          const t = await makeCatalogueThumb(Buffer.from(res.data as ArrayBuffer), px);
          thumbs[id] = {
            w: t.w,
            h: t.h,
            jpeg: Buffer.from(t.jpeg).toString("base64"),
            alpha: Buffer.from(t.alpha).toString("base64"),
          };
        } catch (err) {
          console.error(`Catalogue thumb failed for ${id}:`, err instanceof Error ? err.message : String(err));
          failed.push(id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));

    return NextResponse.json({ thumbs, failed }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("Catalogue thumbs failed:", msg);
    return new NextResponse("Could not read the catalog", { status: 500 });
  }
}
