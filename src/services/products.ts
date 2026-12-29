import { isOwnCloudinaryUrl } from "../images/cloudinary.js";
import { prisma } from "../lib/prisma.js";
import { JOB_TYPES } from "../jobs/handlers.js";
import { enqueueJob } from "../jobs/queue.js";
import { releaseExpiredCartHolds, SETTLED_ORDER_STATES } from "./cart.js";
import { releaseExpiredReservations } from "./tickets.js";
import type { Prisma, ProductCondition } from "../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * Seller edits and removal of their own listing.
 *
 * A paid ticket freezes the listing, but **the two freezes do not lift
 * together**, because they protect different things:
 *
 * - **Editing** closes for good at the first paid ticket. The listing is the
 *   record of what those buyers paid for, and their tickets and the order read
 *   through it. Selling tickets for one item and then editing the listing into
 *   another is the attack this closes.
 * - **Withdrawal** closes only while the sale still owes somebody something: a
 *   winner, a delivery, or a refund. Once it is finished — COMPLETED, meaning
 *   delivered, confirmed and the seller's escrow released — the seller may
 *   take the listing off their shelf. Refusing that was never a safety
 *   property, only the paid-ticket check being coarser than the thing it
 *   protects: a seller who had sold and shipped an item could never clear it
 *   from `/sell`.
 *
 * Removal is an ARCHIVE, never a row delete: Raffle and Order hold foreign
 * keys to Product, so deleting the row would either fail or orphan a completed
 * sale's history. That is also what makes withdrawing a finished sale safe —
 * nothing in the order, payout, refund or ticket-history paths reads
 * `Product.status`, so archiving disturbs neither a payout still in flight nor
 * the winner's own record of what they won.
 */

export class ProductMutationError extends Error {
  readonly code:
    | "NOT_FOUND"
    | "TICKETS_SOLD"
    | "SALE_IN_PROGRESS"
    | "CHECKOUT_IN_PROGRESS"
    | "BREAKS_PRICING_FLOOR"
    | "STOCK_BELOW_SOLD"
    | "STOCK_IS_DERIVED"
    | "HAS_SALES_WITHOUT_VARIANTS"
    | "VARIANT_IN_USE";

  constructor(code: ProductMutationError["code"], message: string) {
    super(message);
    this.name = "ProductMutationError";
    this.code = code;
  }
}

/** Raffle states that still hold a claim on the product. */
const LIVE_RAFFLE_STATES = [
  "DRAFT",
  "OPEN",
  "SOLD_OUT",
  "DRAWN",
  "EXPIRED",
  "REFUNDING",
] as const;

/**
 * Raffle states in which a paid ticket no longer owes anybody anything.
 *
 * COMPLETED is the one that matters: the winner has confirmed the handover and
 * escrow has been released, so every ticket holder has had what they bought —
 * a chance at the item — and the seller has been paid.
 *
 * REFUNDED is belt-and-braces. `settleRefund` flips each refunded ticket out
 * of PAID, so a fully refunded raffle has no paid tickets left to count; it is
 * listed so the rule reads as "settled", not "settled, plus a coincidence".
 *
 * **CANCELLED is deliberately absent, even though the database counts it as
 * terminal** (`Raffle_one_live_per_product`). A cancelled raffle whose refunds
 * are `blocked` — Moolre has no payer on file, so a human has to pay someone
 * back by hand — keeps its tickets PAID. Treating it as settled would let the
 * seller withdraw the listing while real buyers are still owed money.
 */
const SETTLED_RAFFLE_STATES = ["COMPLETED", "REFUNDED"] as const;

export interface EditableProduct {
  title?: string;
  description?: string;
  category?: string;
  condition?: ProductCondition;
  retailValue?: number;
  /** Pesewas. What the item sells for outright. */
  price?: number;
  /**
   * Units offered, total. Cannot go below what has already been sold, and is
   * refused outright once the listing has variants — the parent's stock is
   * then their sum, written by `setProductVariants`.
   */
  stock?: number;
  /** Replaces the whole set when present; position follows array order. */
  images?: Array<{ url: string; alt?: string | null }>;
  /** Axis labels, in render order. Replaces the whole set when present. */
  optionNames?: string[];
  /**
   * Replaces the whole variant set when present, matched on `optionValues`
   * rather than on id — the seller's form has no ids, and matching on values
   * is what lets a combination that has already sold keep its row and its
   * `stockSold`.
   */
  variants?: Array<{
    optionValues: string[];
    priceMinor?: number | null;
    stock: number;
  }>;
}

/**
 * Reconciles a listing's variants against what the seller submitted, and
 * writes the parent's stock as their sum.
 *
 * Matched on `optionValues`, not on id: the form sends combinations, not
 * rows. A combination that is in both is updated in place so its id and its
 * sales history survive; one that is gone is deleted only if nobody has
 * bought it, and refused otherwise — `OrderItem_variantId_fkey` is RESTRICT
 * and would turn that into a 500.
 *
 * Returns the new total so the caller can put it on the parent in the same
 * transaction. It must be the same transaction: `ProductVariant_rollup` is
 * deferred to COMMIT and judges the parent and its variants together.
 */
async function setProductVariants(
  tx: Tx,
  productId: string,
  variants: NonNullable<EditableProduct["variants"]>,
): Promise<number> {
  const existing = await tx.productVariant.findMany({
    where: { productId },
    select: { id: true, optionValues: true, stockSold: true },
  });

  const keyOf = (values: string[]) => values.join("\u0000");
  const byKey = new Map(existing.map((row) => [keyOf(row.optionValues), row]));
  const wanted = new Set(variants.map((variant) => keyOf(variant.optionValues)));

  for (const row of existing) {
    if (wanted.has(keyOf(row.optionValues))) continue;

    if (row.stockSold > 0) {
      throw new ProductMutationError(
        "VARIANT_IN_USE",
        `Somebody has already bought "${row.optionValues.join(" / ")}", so it cannot be removed. Set its stock to 0 to take it off sale.`,
      );
    }
    await tx.productVariant.delete({ where: { id: row.id } });
  }

  for (const [index, variant] of variants.entries()) {
    const current = byKey.get(keyOf(variant.optionValues));

    if (current) {
      if (variant.stock < current.stockSold) {
        throw new ProductMutationError(
          "STOCK_BELOW_SOLD",
          `You have already sold ${String(current.stockSold)} of "${variant.optionValues.join(" / ")}", so its stock cannot go below that.`,
        );
      }
      await tx.productVariant.update({
        where: { id: current.id },
        data: {
          position: index,
          priceMinor: variant.priceMinor ?? null,
          stock: variant.stock,
        },
      });
      continue;
    }

    await tx.productVariant.create({
      data: {
        productId,
        optionValues: variant.optionValues,
        position: index,
        priceMinor: variant.priceMinor ?? null,
        stock: variant.stock,
      },
    });
  }

  return variants.reduce((sum, variant) => sum + variant.stock, 0);
}

/**
 * Throws if somebody may be on the provider's checkout page right now.
 *
 * Their payment would land against a listing that no longer says what they
 * bought, so both edits and withdrawal wait rather than racing it. Unlike the
 * paid-ticket refusals this one clears on its own once the hold runs out,
 * which is why it reads as a separate code.
 *
 * A checkout whose hold has already lapsed is not "in progress" — the buyer
 * left, and only the cron-driven sweep (or the next reservation on that
 * raffle) would ever flip its payment to ABANDONED. Waiting on either would
 * block the seller indefinitely, so the listing's expired holds are cleared
 * here first, the same way `reserveTickets` clears its own raffle's. Doing it
 * inside this transaction also closes the late-payment window: once the rows
 * are deleted, a charge that lands anyway records `reservation_lost` instead
 * of claiming tickets against a listing that just changed under it.
 *
 * A PENDING payment with no tickets at all — the `reservation_lost` state —
 * still blocks, deliberately: that is money sitting at the provider waiting
 * for a human, and the listing it was paid against should hold still.
 */
async function assertNoCheckoutInFlight(
  tx: Tx,
  productId: string,
): Promise<void> {
  // Both kinds of lapsed hold, because both kinds of checkout exist and a
  // listing can have had either. Scoped to this product and run inside the
  // caller's transaction.
  await releaseExpiredReservations({ productId }, tx);
  await releaseExpiredCartHolds({ productId }, tx);

  const pendingTicketCheckout = await tx.payment.count({
    where: { raffle: { productId }, status: "PENDING" },
  });

  if (pendingTicketCheckout > 0) {
    throw new ProductMutationError(
      "CHECKOUT_IN_PROGRESS",
      "Someone is part-way through paying for a ticket. Try again in a few minutes.",
    );
  }

  // A cart hold is counted on the ORDER rather than the payment, because one
  // cart payment spans several listings: a PENDING payment is not evidence
  // that *this* listing is in somebody's checkout. The lapsed ones were just
  // cancelled above, so anything left here is live.
  const heldInCart = await tx.order.count({
    where: { status: "PENDING_PAYMENT", items: { some: { productId } } },
  });

  if (heldInCart > 0) {
    throw new ProductMutationError(
      "CHECKOUT_IN_PROGRESS",
      "Someone is part-way through buying this item. Try again in a few minutes.",
    );
  }
}

/**
 * Throws unless the seller may still change what this listing says.
 *
 * Takes the caller's transaction, so the decision and the write that depends
 * on it commit together — checking outside the transaction would leave a
 * window where a reservation lands between the two.
 */
async function assertEditable(tx: Tx, productId: string): Promise<void> {
  // A PAID ticket on any raffle of this product, past or present. Checked
  // against Ticket rather than Raffle.ticketsSold, which is only a display
  // counter — the tickets themselves are the money.
  const paid = await tx.ticket.count({
    where: { raffle: { productId }, status: "PAID" },
  });

  if (paid > 0) {
    throw new ProductMutationError(
      "TICKETS_SOLD",
      `${paid} ticket${paid === 1 ? " has" : "s have"} been paid for. ` +
        `A listing cannot be changed once buyers have entered.`,
    );
  }

  // Deliberately NOT symmetrical: a completed DIRECT sale does not freeze
  // editing, where a paid ticket freezes it for good.
  //
  // The freeze exists because the listing is the record of what buyers paid
  // for, and for a raffle that is true — a ticket holder's entry reads through
  // the live product row. A direct sale snapshots the title and the unit price
  // onto its OrderItem at checkout, so the order already is its own record and
  // the listing has nothing left to protect. A seller who sold one of five
  // units can fix a typo, which under the raffle rule they never could.
  //
  // What still blocks is a checkout in flight, below.
  await assertNoCheckoutInFlight(tx, productId);
}

/**
 * Throws unless the seller may take this listing off their shelf.
 *
 * Same transaction discipline as `assertEditable`, but a narrower question:
 * not "has money ever been in" but "is anybody still owed something". A paid
 * ticket on a raffle that has not settled means a winner, a delivery or a
 * refund is outstanding, and withdrawing the listing would either strand that
 * obligation or let a seller cancel a sale that is going badly.
 */
async function assertWithdrawable(tx: Tx, productId: string): Promise<void> {
  const outstanding = await tx.ticket.count({
    where: {
      raffle: { productId, status: { notIn: [...SETTLED_RAFFLE_STATES] } },
      status: "PAID",
    },
  });

  if (outstanding > 0) {
    throw new ProductMutationError(
      "SALE_IN_PROGRESS",
      `${outstanding} ticket${outstanding === 1 ? " has" : "s have"} been paid for ` +
        `and this sale is not finished. You can remove the listing once the winner ` +
        `has confirmed delivery, or once every ticket has been refunded.`,
    );
  }

  // The direct-sale half of the same question: is anybody still owed a
  // delivery or a refund for this item? A CONFIRMED order has been delivered
  // and paid out, a REFUNDED or CANCELLED one owes nothing, and everything in
  // between is an obligation the seller cannot withdraw out of.
  const unsettled = await tx.order.count({
    where: {
      status: { notIn: [...SETTLED_ORDER_STATES] },
      items: { some: { productId } },
    },
  });

  if (unsettled > 0) {
    throw new ProductMutationError(
      "SALE_IN_PROGRESS",
      `${unsettled} order${unsettled === 1 ? "" : "s"} for this item ${
        unsettled === 1 ? "is" : "are"
      } not finished. You can remove the listing once ` +
        `${unsettled === 1 ? "the buyer has" : "buyers have"} confirmed delivery.`,
    );
  }

  await assertNoCheckoutInFlight(tx, productId);
}

/**
 * Edits a listing the seller owns.
 *
 * The slug is deliberately NOT regenerated from a new title: it is unique and
 * public, and silently repointing it would break any link already shared.
 */
export async function updateProduct(
  productId: string,
  input: EditableProduct,
): Promise<void> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, status: true },
  });

  if (!product || product.status === "ARCHIVED") {
    throw new ProductMutationError("NOT_FOUND", "Product not found");
  }

  if (input.retailValue !== undefined) {
    // The raffle pricing floor is checked when a raffle opens; raising the
    // stated value afterwards would leave a live raffle that cannot cover the
    // item it is selling. Re-checked here against the same rule rather than
    // forbidding the edit outright.
    const live = await prisma.raffle.findFirst({
      where: { productId, status: { in: [...LIVE_RAFFLE_STATES] } },
      select: { ticketPrice: true, totalTickets: true },
    });

    if (live) {
      const gross = live.ticketPrice * live.totalTickets;
      if (input.retailValue > gross) {
        throw new ProductMutationError(
          "BREAKS_PRICING_FLOOR",
          `This product has a live raffle that would raise ${gross} pesewas, which is ` +
            `less than the new value of ${input.retailValue}. Lower the value, or close the raffle first.`,
        );
      }
    }
  }

  for (const image of input.images ?? []) {
    // Same guard as creation: an arbitrary host here is a tracking pixel, or
    // an image that can be swapped out from under the listing later.
    if (!isOwnCloudinaryUrl(image.url)) {
      throw new ProductMutationError(
        "NOT_FOUND",
        "Image URLs must be uploads in our own Cloudinary account",
      );
    }
  }

  const data: Prisma.ProductUpdateInput = {};
  if (input.title !== undefined) data.title = input.title;
  if (input.description !== undefined) data.description = input.description;
  if (input.category !== undefined) data.category = input.category;
  if (input.condition !== undefined) data.condition = input.condition;
  if (input.retailValue !== undefined) data.retailValue = input.retailValue;
  if (input.price !== undefined) data.price = input.price;
  if (input.stock !== undefined) data.stock = input.stock;
  if (input.optionNames !== undefined) data.optionNames = input.optionNames;

  await prisma.$transaction(async (tx) => {
    await assertEditable(tx, productId);

    const current = await tx.product.findUniqueOrThrow({
      where: { id: productId },
      select: { stockSold: true, _count: { select: { variants: true } } },
    });
    const hasVariants = current._count.variants > 0;

    // Once a listing has variants its stock is their sum, maintained by
    // setProductVariants below. Accepting a figure here would desync it and
    // surface as a 500 from ProductVariant_rollup at COMMIT.
    if (input.stock !== undefined && (hasVariants || (input.variants?.length ?? 0) > 0)) {
      throw new ProductMutationError(
        "STOCK_IS_DERIVED",
        "This listing's stock is the total of its options. Set the stock on each option instead.",
      );
    }

    // Checked inside the transaction, after assertEditable has swept the
    // lapsed holds: stock has to cover what is already sold, or the
    // Product_stockSold_in_range CHECK would reject the write as a 500 rather
    // than a message the seller can act on.
    if (input.stock !== undefined && input.stock < current.stockSold) {
      throw new ProductMutationError(
        "STOCK_BELOW_SOLD",
        `You have already sold ${String(current.stockSold)} of these, so stock cannot be set below that.`,
      );
    }

    if (input.variants !== undefined) {
      // The sharp edge. Product.stockSold would be 3 while the variants sum
      // to 0, and the rollup trigger would refuse the COMMIT. There is no
      // honest repair: nobody knows which combination those three buyers got,
      // and seeding the first variant with the count would be a guess written
      // into the sales record.
      if (!hasVariants && current.stockSold > 0) {
        throw new ProductMutationError(
          "HAS_SALES_WITHOUT_VARIANTS",
          "This listing has already sold, so options cannot be added to it now. List the item again with its options instead.",
        );
      }

      data.stock = await setProductVariants(tx, productId, input.variants);
    }

    if (input.images) {
      // Replace rather than merge: the form sends the gallery it wants, and
      // position has to follow that order for cover selection to mean anything.
      await tx.productImage.deleteMany({ where: { productId } });
      await tx.productImage.createMany({
        data: input.images.map((image, index) => ({
          productId,
          url: image.url,
          alt: image.alt ?? null,
          position: index,
        })),
      });
    }

    await tx.product.update({ where: { id: productId }, data });
  });
}

/**
 * Withdraws a listing: ARCHIVED, plus any empty raffle cancelled with it.
 *
 * Cancelling the raffle is not an extra: `GET /raffles` filters on raffle
 * status and never looks at the product, so an archived product with an OPEN
 * raffle would keep selling tickets for a listing the seller believes they
 * deleted. CANCELLED is also outside the `Raffle_one_live_per_product` partial
 * index, so the row stops blocking the product's slot.
 *
 * A finished sale is withdrawn without cancelling anything: a COMPLETED raffle
 * is not in LIVE_RAFFLE_STATES, so its paid tickets, its order and its payout
 * are left exactly as they are and only the product leaves the seller's list.
 *
 * Idempotent: archiving an archived product is a no-op, so a double-tap on the
 * confirm button is not an error.
 */
export async function archiveProduct(
  productId: string,
  actorUserId: string,
): Promise<{ alreadyArchived: boolean; cancelledRaffleIds: string[] }> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, status: true },
  });

  if (!product) {
    throw new ProductMutationError("NOT_FOUND", "Product not found");
  }

  if (product.status === "ARCHIVED") {
    return { alreadyArchived: true, cancelledRaffleIds: [] };
  }

  const liveIds = await prisma.$transaction(async (tx) => {
    await assertWithdrawable(tx, productId);

    const live = await tx.raffle.findMany({
      where: { productId, status: { in: [...LIVE_RAFFLE_STATES] } },
      select: { id: true },
    });
    const ids = live.map((raffle) => raffle.id);

    if (ids.length > 0) {
      // Status first, deliberately. `reserveTickets` allocates with one
      // conditional INSERT whose WHERE requires the raffle to be OPEN, so
      // flipping the status is what actually closes the door on new buyers;
      // deleting tickets before that would just free numbers for them.
      await tx.raffle.updateMany({
        where: { id: { in: ids } },
        data: { status: "CANCELLED", ticketsSold: 0 },
      });

      // Every ticket left on these raffles is unpaid and unpayable:
      // `assertWithdrawable` has ruled out PAID tickets on any unsettled
      // raffle and LIVE_RAFFLE_STATES is entirely unsettled, so nothing here
      // can be a paid ticket — these are lapsed holds the sweep had not
      // reached yet. A COMPLETED raffle's paid tickets are untouched, because
      // a settled raffle never enters `ids`. Deleted rather than VOIDed,
      // matching releaseExpiredReservations.
      await tx.ticket.deleteMany({ where: { raffleId: { in: ids } } });
    }

    await tx.product.update({
      where: { id: productId },
      data: { status: "ARCHIVED" },
    });

    await tx.auditLog.create({
      data: {
        actorUserId,
        action: "product.archive",
        entityType: "Product",
        entityId: productId,
        metadata: { from: product.status, cancelledRaffleIds: ids },
      },
    });

    return ids;
  });

  // One narrow race survives the transaction above: a reservation that had
  // already read the raffle as OPEN can commit immediately after it, since
  // READ COMMITTED makes its inserts invisible to us and plain reads do not
  // block. That buyer would hold tickets on a cancelled raffle, and the
  // refund sweep only ever looks at raffles it expired itself — so nothing
  // would give them their money back.
  //
  // Rather than widen the lock, hand the loser to the machinery that already
  // handles this: `refundRaffle` accepts CANCELLED, so one job per affected
  // raffle refunds them automatically.
  for (const raffleId of liveIds) {
    const stragglers = await prisma.payment.count({
      where: { raffleId, status: { in: ["PENDING", "SUCCESS"] } },
    });
    if (stragglers === 0) continue;

    await prisma.$transaction(async (tx) => {
      await enqueueJob(tx, {
        type: JOB_TYPES.RAFFLE_REFUND,
        payload: { raffleId },
        dedupeKey: `${JOB_TYPES.RAFFLE_REFUND}:${raffleId}`,
      });

      await tx.auditLog.create({
        data: {
          actorUserId,
          action: "product.archive.contended",
          entityType: "Raffle",
          entityId: raffleId,
          metadata: { productId, payments: stragglers },
        },
      });
    });
  }

  return { alreadyArchived: false, cancelledRaffleIds: liveIds };
}
