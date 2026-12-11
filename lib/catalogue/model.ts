/**
 * What goes in the catalogue, in what order. Pure data in, pure data out —
 * no fonts, no geometry, safe on server and client.
 *
 * Rules (the same ones the rest of the app uses):
 *   - Only the categories passed in (all of them, or a selection).
 *   - Active icons; DRAFT only when includeDrafts is set; ARCHIVED never.
 *     Collab designs never reach this module (they are not in IconCatalog.icons).
 *   - Regular categories in the catalog's own order (alphabetical, Premade
 *     pinned last), icons A–Z inside each, like /browse.
 *   - Lettering sets go in their own Alphabets part after the regular
 *     categories, like the home page. Inside a set, designs are grouped by
 *     colourway and each colourway is laid out A–Z.
 */

export type CatalogueSourceIcon = {
  slug: string;
  name: string;
  category: string;
  status: string;
  isAlphabet: boolean;
  pngFileId: string | null;
};

export type CatalogueItem = {
  /** Lookup key for the image (the icon's slug). */
  key: string;
  /** Catalog name, exactly as in the sheet. */
  name: string;
};

export type RegularSection = {
  kind: "regular";
  title: string;
  items: CatalogueItem[];
};

export type AlphabetGlyph = CatalogueItem & {
  /** What is printed under the design: "A", "7", "Heart". */
  label: string;
};

export type AlphabetFamily = {
  /** Colourway name, e.g. "Blue Plaid". */
  title: string;
  /**
   * Fixed positions: 26 letter slots (A–Z) when `letters` is non-null — a hole
   * means that letter is not in the catalog. Null when the family has no
   * letters or has the same letter twice (then everything is in `others`).
   */
  letters: (AlphabetGlyph | null)[] | null;
  /** Digits, then named extras (Heart, Star), then anything else, in order. */
  others: AlphabetGlyph[];
};

export type AlphabetSection = {
  kind: "alphabet";
  title: string;
  families: AlphabetFamily[];
  /** True when the set is a single colourway: its family title is not printed. */
  singleFamily: boolean;
  count: number;
};

export type CatalogueModel = {
  regular: RegularSection[];
  alphabets: AlphabetSection[];
  /** Image keys for the cover pattern, in display order. */
  coverKeys: string[];
  /** Active icons that could not be included, with the reason. */
  skipped: { name: string; category: string; reason: string }[];
  counts: { regular: number; alphabet: number; total: number };
};

export type BuildModelInput = {
  icons: ReadonlyArray<CatalogueSourceIcon>;
  /** The categories to include, in display order: IconCatalog.categories or a selection from it. */
  categories: ReadonlyArray<string>;
  /** IconCatalog.alphabetCategories. An included category that is also in here is laid out as a lettering set. */
  alphabetCategories: ReadonlyArray<string>;
  /** Also include icons still marked DRAFT. */
  includeDrafts?: boolean;
};

/** Category whose icons make the cover pattern when it is included. Otherwise icons are taken across what is included. */
export const COVER_CATEGORY = "Most Popular";
const COVER_FALLBACK_MAX = 60;

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const isIncluded = (status: string, includeDrafts: boolean) => {
  const s = (status || "").trim().toUpperCase();
  if (s === "ARCHIVED") return false;
  if (s === "DRAFT") return includeDrafts;
  return true;
};

const canon = (s: string) => (s || "").trim().toLowerCase();

const SEPARATOR = /^[-–—:,/|]+$/;

/**
 * Splits a lettering-set design name into its colourway and its character.
 *   "Blue Plaid A"                 -> { family: "Blue Plaid", glyph: "A" }
 *   "Polka Dot A - Black and Tusk" -> { family: "Polka Dot - Black and Tusk", glyph: "A" }
 *   "Varsity 0 - Black"            -> { family: "Varsity - Black", glyph: "0" }
 *   "Bandana Heart"                -> null (no single character)
 * The character is the name's only one-character word, the same test the app
 * uses to recognise a lettering set (alphabetCharOf in lib/categories).
 */
export function splitAlphabetName(name: string): { family: string; glyph: string } | null {
  const tokens = (name || "").trim().split(/\s+/).filter(Boolean);
  const hits: number[] = [];
  tokens.forEach((t, i) => {
    if (/^[A-Za-z0-9]$/.test(t)) hits.push(i);
  });
  if (hits.length !== 1) return null;
  const glyph = tokens[hits[0]].toUpperCase();
  const rest = tokens.filter((_, i) => i !== hits[0]);
  while (rest.length && SEPARATOR.test(rest[0])) rest.shift();
  while (rest.length && SEPARATOR.test(rest[rest.length - 1])) rest.pop();
  return { family: rest.join(" "), glyph };
}

function buildAlphabetSection(title: string, icons: CatalogueSourceIcon[]): AlphabetSection {
  type Bucket = { title: string; glyphs: AlphabetGlyph[] };
  const buckets = new Map<string, Bucket>();
  const unplaced: CatalogueSourceIcon[] = [];

  for (const icon of icons) {
    const split = splitAlphabetName(icon.name);
    if (!split) {
      unplaced.push(icon);
      continue;
    }
    const famTitle = split.family || title;
    const k = canon(famTitle);
    let b = buckets.get(k);
    if (!b) {
      b = { title: famTitle, glyphs: [] };
      buckets.set(k, b);
    }
    b.glyphs.push({ key: icon.slug, name: icon.name, label: split.glyph });
  }

  // Named extras ("Light Pink Bandana Star") join the colourway whose name
  // they start with — the longest such colourway wins.
  const leftovers: CatalogueSourceIcon[] = [];
  for (const icon of unplaced) {
    let best: Bucket | null = null;
    for (const b of buckets.values()) {
      const prefix = canon(b.title) + " ";
      if (canon(icon.name).startsWith(prefix) && (!best || b.title.length > best.title.length)) {
        best = b;
      }
    }
    const label = best ? icon.name.trim().slice(best.title.length).trim() : "";
    if (best && label) {
      best.glyphs.push({ key: icon.slug, name: icon.name, label });
    } else {
      leftovers.push(icon);
    }
  }

  const families: AlphabetFamily[] = [];
  const ordered = [...buckets.values()].sort((a, b) => byName({ name: a.title }, { name: b.title }));
  for (const b of ordered) {
    const letters = b.glyphs.filter((g) => /^[A-Z]$/.test(g.label));
    const digits = b.glyphs
      .filter((g) => /^[0-9]$/.test(g.label))
      .sort((x, y) => x.label.localeCompare(y.label));
    const named = b.glyphs
      .filter((g) => g.label.length > 1)
      .sort((x, y) => byName({ name: x.label }, { name: y.label }));

    const distinct = new Set(letters.map((g) => g.label));
    if (letters.length > 0 && distinct.size === letters.length) {
      const slots: (AlphabetGlyph | null)[] = new Array(26).fill(null);
      for (const g of letters) slots[g.label.charCodeAt(0) - 65] = g;
      families.push({ title: b.title, letters: slots, others: [...digits, ...named] });
    } else {
      const seq = [...letters].sort((x, y) => x.label.localeCompare(y.label) || byName(x, y));
      families.push({ title: b.title, letters: null, others: [...seq, ...digits, ...named] });
    }
  }

  // Designs that fit no colourway keep their full name and close the set.
  if (leftovers.length > 0) {
    families.push({
      title: families.length > 0 ? "Other" : title,
      letters: null,
      others: leftovers
        .slice()
        .sort(byName)
        .map((i) => ({ key: i.slug, name: i.name, label: i.name })),
    });
  }

  return {
    kind: "alphabet",
    title,
    families,
    singleFamily: families.length === 1,
    count: icons.length,
  };
}

export function buildCatalogueModel(input: BuildModelInput): CatalogueModel {
  const skipped: CatalogueModel["skipped"] = [];
  const byCategory = new Map<string, CatalogueSourceIcon[]>();

  const includeDrafts = input.includeDrafts === true;
  const wanted = new Set(input.categories);

  for (const icon of input.icons) {
    if (!wanted.has(icon.category) || !isIncluded(icon.status, includeDrafts)) continue;
    if (!icon.pngFileId) {
      skipped.push({ name: icon.name, category: icon.category, reason: "no PNG linked in the sheet" });
      continue;
    }
    const list = byCategory.get(icon.category);
    if (list) list.push(icon);
    else byCategory.set(icon.category, [icon]);
  }

  const alphabetSet = new Set(input.alphabetCategories);

  const regular: RegularSection[] = [];
  for (const cat of input.categories) {
    if (alphabetSet.has(cat)) continue;
    const icons = byCategory.get(cat);
    if (!icons || icons.length === 0) continue;
    regular.push({
      kind: "regular",
      title: cat,
      items: icons
        .slice()
        .sort(byName)
        .map((i) => ({ key: i.slug, name: i.name })),
    });
  }

  const alphabets: AlphabetSection[] = [];
  for (const cat of input.alphabetCategories) {
    if (!wanted.has(cat)) continue;
    const icons = byCategory.get(cat);
    if (!icons || icons.length === 0) continue;
    alphabets.push(buildAlphabetSection(cat, icons));
  }

  // Cover: the Most Popular category in sheet order when it is included;
  // otherwise icons taken in turn from each included category (letters when
  // only lettering sets are included).
  const coverCategory = input.categories.find((c) => canon(c) === canon(COVER_CATEGORY) && !alphabetSet.has(c));
  const cover = (coverCategory !== undefined && byCategory.get(coverCategory)) || [];
  const coverKeys = cover.length >= 6 ? cover.map((i) => i.slug) : coverFromSections(regular, alphabets);

  const regularCount = regular.reduce((n, s) => n + s.items.length, 0);
  const alphabetCount = alphabets.reduce((n, s) => n + s.count, 0);
  return {
    regular,
    alphabets,
    coverKeys,
    skipped,
    counts: { regular: regularCount, alphabet: alphabetCount, total: regularCount + alphabetCount },
  };
}

/** Up to COVER_FALLBACK_MAX keys: the first of every section, then the second of every section, and so on. */
function coverFromSections(regular: RegularSection[], alphabets: AlphabetSection[]): string[] {
  const lists: string[][] =
    regular.length > 0
      ? regular.map((s) => s.items.map((i) => i.key))
      : alphabets.flatMap((s) =>
          s.families.map((f) => [...(f.letters ?? []).flatMap((g) => (g ? [g.key] : [])), ...f.others.map((g) => g.key)])
        );
  const keys: string[] = [];
  for (let i = 0; keys.length < COVER_FALLBACK_MAX; i++) {
    let any = false;
    for (const list of lists) {
      if (i >= list.length) continue;
      any = true;
      keys.push(list[i]);
      if (keys.length >= COVER_FALLBACK_MAX) break;
    }
    if (!any) break;
  }
  return keys;
}

/** Every image key the model needs, once each. */
export function modelImageKeys(model: CatalogueModel): string[] {
  const keys = new Set<string>();
  for (const s of model.regular) for (const i of s.items) keys.add(i.key);
  for (const s of model.alphabets)
    for (const f of s.families) {
      if (f.letters) for (const g of f.letters) if (g) keys.add(g.key);
      for (const g of f.others) keys.add(g.key);
    }
  for (const k of model.coverKeys) keys.add(k);
  return [...keys];
}
