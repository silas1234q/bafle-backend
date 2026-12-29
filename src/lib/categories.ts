/**
 * The catalogue's categories.
 *
 * `Product.category` is a String column, but it holds a SLUG from this list
 * and nothing else — the Zod schema in routes/products.ts validates against
 * it, and the variants migration backfilled every existing row.
 *
 * It used to be free text whose stored value was the display string. Two
 * things were wrong with that. `GET /products?category=` filters on an exact
 * match, so "Phones" and "phones" were different shelves; and the seller form
 * put an unknown stored value into a `<select>` with no matching option,
 * where the browser silently fell back to the first one and the next save
 * rewrote the category to "Phones".
 *
 * Slug and label are separate so the wording can change without a migration.
 * Adding a category is safe; REMOVING one needs a backfill, because rows
 * still point at it.
 */

export interface Category {
  /** Stored in `Product.category` and used in `?category=`. Never rendered. */
  readonly slug: string;
  /** What a human reads. Safe to change. */
  readonly label: string;
}

export const CATEGORIES: readonly Category[] = Object.freeze([
  { slug: "phones", label: "Phones" },
  { slug: "computers", label: "Laptops & computers" },
  { slug: "audio", label: "Audio" },
  { slug: "tv-home", label: "TVs & home" },
  { slug: "appliances", label: "Appliances" },
  { slug: "fashion", label: "Fashion" },
  { slug: "beauty", label: "Beauty & personal care" },
  { slug: "gaming", label: "Gaming" },
  { slug: "vehicles", label: "Vehicles" },
  { slug: "other", label: "Other" },
] as const);

/**
 * Typed as a non-empty tuple because `z.enum` demands one, and because an
 * empty category list would make every listing unpublishable — better to fail
 * at module load than to find out at the first POST.
 */
export const CATEGORY_SLUGS = CATEGORIES.map((category) => category.slug) as [
  string,
  ...string[],
];

const BY_SLUG = new Map(CATEGORIES.map((category) => [category.slug, category]));

export function isCategorySlug(value: string): boolean {
  return BY_SLUG.has(value);
}

/**
 * Falls back to the slug itself rather than throwing.
 *
 * A category removed from the list while rows still point at it should
 * degrade to a slightly ugly label, not a 500 on the catalogue.
 */
export function categoryLabel(slug: string): string {
  return BY_SLUG.get(slug)?.label ?? slug;
}
