"use client";

import { useMemo, useState } from "react";
import type { Icon } from "@/lib/sheets";

/**
 * Icon Catalogue download: the client-facing PDF of the icons picked on the
 * downloads page (its Scope and Categories), by category. Images come from
 * /api/catalogue/thumbs in batches; the PDF is built in the browser
 * (lib/catalogue), which checks its own layout and refuses to hand over a
 * file with anything out of place.
 */

type Props = {
  /** Icons of the selected categories, already narrowed by the page's Scope. */
  icons: Icon[];
  /** Selected categories, in display order. */
  categories: string[];
  alphabetCategories: string[];
  includeDrafts: boolean;
  disabled?: boolean;
};

export default function CatalogueDownloader({ icons, categories, alphabetCategories, includeDrafts, disabled = false }: Props) {
  const [status, setStatus] = useState<"idle" | "running" | "done" | "error">("idle");
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [message, setMessage] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<string[]>([]);

  const { iconCount, categoryCount } = useMemo(() => {
    const withImage = icons.filter((i) => i.pngFileId);
    return { iconCount: withImage.length, categoryCount: new Set(withImage.map((i) => i.category)).size };
  }, [icons]);

  async function handleDownload() {
    setStatus("running");
    setMessage(null);
    setLeftOut([]);
    setProgress({ done: 0, total: 0 });
    try {
      const { assembleCatalogue } = await import("@/lib/catalogue/client");
      const result = await assembleCatalogue({
        icons: icons.map((i) => ({
          slug: i.slug,
          name: i.name,
          category: i.category,
          status: i.status,
          isAlphabet: i.isAlphabet,
          pngFileId: i.pngFileId,
        })),
        categories,
        alphabetCategories,
        includeDrafts,
        fetchThumbs: async (ids) => {
          const res = await fetch("/api/catalogue/thumbs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        },
        fetchFont: async (file) => {
          const res = await fetch(`/fonts/${file}`);
          if (!res.ok) throw new Error(`Font ${file}: HTTP ${res.status}`);
          return new Uint8Array(await res.arrayBuffer());
        },
        onProgress: (done, total) => setProgress({ done, total }),
      });

      const blob = new Blob([new Uint8Array(result.bytes)], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);

      setLeftOut(result.leftOut.map((i) => i.name));
      setStatus("done");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Download failed.");
      setStatus("error");
    }
  }

  const running = status === "running";
  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <section className="rounded-2xl border border-parchment bg-white p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-lg text-espresso">Icon catalogue</h2>
          <p className="font-ui mt-1 text-sm text-ink-muted">
            {iconCount > 0 ? (
              <>
                <span className="font-semibold text-espresso">{iconCount.toLocaleString()}</span> icon
                {iconCount === 1 ? "" : "s"} in{" "}
                <span className="font-semibold text-espresso">{categoryCount.toLocaleString()}</span>{" "}
                {categoryCount === 1 ? "category" : "categories"}
              </>
            ) : categories.length === 0 ? (
              "Choose categories to begin."
            ) : (
              `No icons in the selected categories${includeDrafts ? "" : " (drafts are off)"}.`
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={handleDownload}
          disabled={running || disabled || iconCount === 0}
          className="font-ui rounded-full bg-berry px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-cherry disabled:cursor-not-allowed disabled:opacity-40 focus-ring"
        >
          {running ? "Preparing…" : "Download PDF"}
        </button>
      </div>

      {running && (
        <div className="mt-4">
          <div className="h-2 w-full overflow-hidden rounded-full bg-porcelain">
            <div className="h-full bg-berry transition-[width] duration-200" style={{ width: `${pct}%` }} />
          </div>
          <p className="font-ui mt-2 text-xs text-ink-muted">
            {progress.done.toLocaleString()} / {progress.total.toLocaleString()} images
          </p>
        </div>
      )}
      {status === "done" && (
        <div className="font-ui mt-4 text-sm">
          <p className="text-espresso">Done</p>
          {leftOut.length > 0 && (
            <p className="mt-1 text-cherry">
              {leftOut.length} left out (no image): {leftOut.slice(0, 12).join(", ")}
              {leftOut.length > 12 ? `, +${leftOut.length - 12} more` : ""}
            </p>
          )}
        </div>
      )}
      {status === "error" && <p className="font-ui mt-4 text-sm text-cherry">{message || "Something went wrong."}</p>}
    </section>
  );
}
