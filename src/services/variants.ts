import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";

/**
 * The one place in the backend that knows whether a listing has variants.
 *
 * Everything downstream — the availability arithmetic, the OUT_OF_STOCK
 * message, the OrderItem write, the stock decrement — works on a flat
 * `SellableUnit` and never asks the question again. If `product.variants`
 * appears outside this file and the seller-side editor, the seam has leaked.
 *
 * The rule it encodes, in one sentence: a listing either has no variants, in
 * which case the Product row is itself the single sellable unit exactly as
 * before this file existed, or it has variants, in which case a buyer must
 * name one.
 */

/** ["42", "White"] -> "42 / White". */
export function variantLabel(optionValues: string[]): string {
  return optionValues.join(" / ");
}

/**
 * The title written to `OrderItem.titleSnapshot`.
 *
 * The combination is folded into the title rather than kept in a column of
 * its own, and that is why variants needed no change to `orderTitle`, to any
 * notification template, or to a payout subject line: every one of those
 * already renders the snapshot.
 */
export function snapshotTitle(title: string, optionValues: string[]): string {
  return optionValues.length === 0
    ? title
    : `${title} — ${variantLabel(optionValues)}`;
}

/** What a buyer can actually put in a cart: one listing, one combination. */
export interface SellableUnit {
  productId: string;
  variantId: string | null;
  /**
   * `variantId ?? productId`, and the identity of a cart line.
   *
   * Both are uuids from disjoint spaces, so ONE map keyed by this serves
   * varianted and variantless lines alike and the availability expression
   * needs no branch.
   */
  key: string;
  sellerId: string;
  /** Already carries the combination — see `snapshotTitle`. */
  titleSnapshot: string;
  /**
   * Pesewas, already resolved through the override. Never null: the
   * product-level price gate runs first, so by the time a unit exists the
   * listing is known to be for sale.
   */
  unitPriceMinor: number;
  stock: number;
  stockSold: number;
}

export interface VariantRow {
  id: string;
  productId: string;
  optionValues: string[];
  priceMinor: number | null;
  stock: number;
  stockSold: number;
}

export interface SellableProduct {
  id: string;
  sellerId: string;
  title: string;
  status: string;
  kind: string;
  price: number | null;
  stock: number;
  stockSold: number;
  optionNames: string[];
  variants: VariantRow[];
}

/** Selection every caller of `resolveSellable` needs. Keep the two in step. */
export const SELLABLE_SELECT = {
  id: true,
  sellerId: true,
  title: true,
  status: true,
  kind: true,
  price: true,
  stock: true,
  stockSold: true,
  optionNames: true,
  variants: {
    select: {
      id: true,
      productId: true,
      optionValues: true,
      priceMinor: true,
      stock: true,
      stockSold: true,
    },
    orderBy: { position: "asc" },
  },
} as const satisfies Prisma.ProductSelect;

export type ResolveFailure =
  | "PRODUCT_NOT_FOUND"
  | "PRODUCT_NOT_FOR_SALE"
  | "VARIANT_REQUIRED"
  | "VARIANT_NOT_FOUND";

/** Thrown by `resolveSellable`; `services/cart.ts` maps it to its own error. */
export class SellableError extends Error {
  readonly code: ResolveFailure;
  readonly productId: string;
  readonly variantId: string | null;

  constructor(
    code: ResolveFailure,
    message: string,
    productId: string,
    variantId: string | null,
  ) {
    super(message);
    this.name = "SellableError";
    this.code = code;
    this.productId = productId;
    this.variantId = variantId;
  }
}

/**
 * Flattens a listing plus a chosen combination into the one shape the
 * checkout path understands.
 *
 * The `variant.productId !== product.id` check is a **security** check, not
 * hygiene: the cart is attacker-controlled, so without it you could name an
 * expensive listing's id and a cheap listing's variant id and have the price
 * resolve from the wrong row.
 */
export function resolveSellable(
  product: SellableProduct | undefined,
  productId: string,
  variantId: string | null,
): SellableUnit {
  if (!product || product.status !== "ACTIVE") {
    throw new SellableError(
      "PRODUCT_NOT_FOUND",
      "One of the items in your cart is no longer available",
      productId,
      variantId,
    );
  }

  // Covers both a legacy row with no price and a RAFFLE listing, which has
  // no price by construction. Either way it cannot be bought outright.
  if (product.price === null) {
    throw new SellableError(
      "PRODUCT_NOT_FOR_SALE",
      `"${product.title}" is not for sale`,
      productId,
      variantId,
    );
  }

  // The one branch. Everything below is flat.
  if (product.variants.length === 0) {
    if (variantId !== null) {
      throw new SellableError(
        "VARIANT_NOT_FOUND",
        `"${product.title}" has no options to choose from`,
        productId,
        variantId,
      );
    }

    return {
      productId: product.id,
      variantId: null,
      key: product.id,
      sellerId: product.sellerId,
      titleSnapshot: product.title,
      unitPriceMinor: product.price,
      stock: product.stock,
      stockSold: product.stockSold,
    };
  }

  if (variantId === null) {
    throw new SellableError(
      "VARIANT_REQUIRED",
      `Choose ${product.optionNames.join(" and ").toLowerCase()} for "${product.title}"`,
      productId,
      null,
    );
  }

  const variant = product.variants.find((row) => row.id === variantId);
  if (!variant || variant.productId !== product.id) {
    throw new SellableError(
      "VARIANT_NOT_FOUND",
      `That option of "${product.title}" is no longer available`,
      productId,
      variantId,
    );
  }

  return {
    productId: product.id,
    variantId: variant.id,
    key: variant.id,
    sellerId: product.sellerId,
    titleSnapshot: snapshotTitle(product.title, variant.optionValues),
    unitPriceMinor: variant.priceMinor ?? product.price,
    stock: variant.stock,
    stockSold: variant.stockSold,
  };
}

/**
 * Live availability per variant, for the detail page's swatch grid.
 *
 * A sibling of `availabilityByProduct` rather than a field on it: the
 * catalogue draws one number per card and must not pay for a variant rollup
 * it never renders. Only `GET /products/:id` and `GET /products/mine` call it.
 */
export async function availabilityByVariant(
  variants: Array<{ id: string; stock: number; stockSold: number }>,
): Promise<Map<string, number>> {
  const held = await heldVariantUnits(
    prisma,
    variants.map((variant) => variant.id),
  );

  return new Map(
    variants.map((variant) => [
      variant.id,
      Math.max(0, variant.stock - variant.stockSold - (held.get(variant.id) ?? 0)),
    ]),
  );
}

/**
 * Units of each VARIANT sitting in live cart holds.
 *
 * The variant-keyed twin of `heldUnits`. Depends on `OrderItem_variantId_idx`
 * — it runs inside the checkout transaction while the product row locks are
 * held, and unindexed it would scan every order line ever written.
 */
export async function heldVariantUnits(
  client: Prisma.TransactionClient | typeof prisma,
  variantIds: string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();

  const rows = await client.orderItem.groupBy({
    by: ["variantId"],
    where: {
      variantId: { in: variantIds },
      order: {
        status: "PENDING_PAYMENT",
        reservationExpiresAt: { gt: new Date() },
      },
    },
    _sum: { quantity: true },
  });

  return new Map(
    rows.flatMap((row) =>
      row.variantId === null ? [] : [[row.variantId, row._sum.quantity ?? 0] as const],
    ),
  );
}
