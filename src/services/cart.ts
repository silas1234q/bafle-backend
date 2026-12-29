import { env } from "../env.js";
import { newReference } from "../lib/reference.js";
import { buyerReturnUrl } from "../lib/returnUrl.js";
import { prisma } from "../lib/prisma.js";
import { paymentProvider } from "../payments/index.js";
import { PaymentProviderError } from "../payments/provider.js";
import type { Prisma } from "../generated/prisma/client.js";
import {
  heldVariantUnits,
  resolveSellable,
  SELLABLE_SELECT,
  SellableError,
  type SellableProduct,
  type SellableUnit,
} from "./variants.js";

/**
 * Direct sales: buying items outright, in a cart.
 *
 * The direct-sale analogue of `services/tickets.ts`, and shaped like it on
 * purpose — same hold-then-pay-then-confirm sequence, same 15-minute window,
 * same "the provider is called only after the transaction commits" rule.
 *
 * The one deliberate difference is how stock is claimed, and it is worth
 * stating because it looks like a contradiction of the comment in
 * `reserveTickets`:
 *
 *   A ticket reservation does NOT lock the raffle row. It contends on the
 *   unique index on (raffleId, ticketNumber) instead, because a sellout rush
 *   puts hundreds of buyers on ONE raffle and a row lock would make each of
 *   them wait for every round trip of everyone ahead.
 *
 *   A cart hold DOES lock the product rows. There is no per-unit identity to
 *   contend on — stock is a count, not a set of numbered things — so a
 *   conditional insert cannot break a tie, and two carts reading the same
 *   availability would both succeed. Per-product contention in a shop is also
 *   nothing like a sellout rush: the common case is one buyer on one listing.
 *
 * Both choices are right for their own case. The cost of the lock here is that
 * a cart must take its locks in a deterministic order, or two carts holding
 * each other's products deadlock — hence the ORDER BY in the claim below.
 */

/** A cart hold keeps stock off the shelf for this long. Matches tickets. */
const CART_HOLD_TTL_MS = 15 * 60_000;

/** Distinct listings in one cart. A bound, not a business rule. */
const MAX_CART_LINES = 20;

/** Units of one listing in one cart. The real bound is the listing's stock. */
const MAX_LINE_QUANTITY = 100;

export class CartCheckoutError extends Error {
  readonly code:
    | "EMPTY_CART"
    | "INVALID_QUANTITY"
    | "PRODUCT_NOT_FOUND"
    | "PRODUCT_NOT_FOR_SALE"
    | "VARIANT_REQUIRED"
    | "VARIANT_NOT_FOUND"
    | "OUT_OF_STOCK"
    | "SELLER_CANNOT_BUY"
    | "CHECKOUT_FAILED"
    | "PAYMENT_NOT_FOUND";

  /** The listing that caused it, so the cart page can point at the right row. */
  readonly productId?: string;
  /** The combination, so it can point at the right swatch within that row. */
  readonly variantId?: string;
  /** Units actually available, for OUT_OF_STOCK. */
  readonly available?: number;

  constructor(
    code: CartCheckoutError["code"],
    message: string,
    detail?: { productId?: string; variantId?: string | null; available?: number },
  ) {
    super(message);
    this.name = "CartCheckoutError";
    this.code = code;
    if (detail?.productId !== undefined) this.productId = detail.productId;
    if (detail?.variantId !== undefined && detail.variantId !== null) {
      this.variantId = detail.variantId;
    }
    if (detail?.available !== undefined) this.available = detail.available;
  }
}

/** Order states in which a direct order no longer holds stock or owes anybody. */
export const SETTLED_ORDER_STATES = ["CONFIRMED", "REFUNDED", "CANCELLED"] as const;

export interface ProductAvailability {
  stock: number;
  sold: number;
  /** Units inside live cart holds: not sold, not buyable either. */
  held: number;
  available: number;
}

/**
 * Live availability for one listing.
 *
 * `held` is the reason this is not `stock - stockSold`: a unit inside someone
 * else's live checkout is neither sold nor available, and showing it as
 * available would start checkouts that are guaranteed to fail. Exactly the
 * reasoning behind `raffleAvailability`.
 */
export async function productAvailability(
  productId: string,
): Promise<ProductAvailability | null> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true, stockSold: true },
  });
  if (!product) return null;

  const held = await heldUnits(prisma, [productId]);

  return {
    stock: product.stock,
    sold: product.stockSold,
    held: held.get(productId) ?? 0,
    available: Math.max(0, product.stock - product.stockSold - (held.get(productId) ?? 0)),
  };
}

/**
 * Live availability for a whole page of listings, in a fixed number of
 * queries.
 *
 * The catalogue needs this for every card it renders, and calling
 * `productAvailability` per product would make `GET /products` cost one query
 * per row — the shape of problem that only shows up once the shop has stock.
 */
export async function availabilityByProduct(
  products: Array<{ id: string; stock: number; stockSold: number }>,
): Promise<Map<string, number>> {
  const held = await heldUnits(
    prisma,
    products.map((product) => product.id),
  );

  return new Map(
    products.map((product) => [
      product.id,
      Math.max(0, product.stock - product.stockSold - (held.get(product.id) ?? 0)),
    ]),
  );
}

/**
 * Units of each product sitting in live cart holds.
 *
 * One grouped query rather than one per product, because the checkout path
 * calls this with a whole cart while holding row locks.
 *
 * Keyed by PRODUCT on purpose, even now that variants exist. This is the
 * product-level aggregate the two availability helpers below need, and
 * under the rollup rule that aggregate is exactly right. Re-keying it by
 * variant would drop every variantless line into a single null bucket and
 * break the catalogue outright — `heldVariantUnits` in services/variants.ts
 * is the variant-keyed twin, and the checkout path merges the two.
 */
async function heldUnits(
  client: Prisma.TransactionClient | typeof prisma,
  productIds: string[],
): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();

  const rows = await client.orderItem.groupBy({
    by: ["productId"],
    where: {
      productId: { in: productIds },
      order: {
        status: "PENDING_PAYMENT",
        reservationExpiresAt: { gt: new Date() },
      },
    },
    _sum: { quantity: true },
  });

  return new Map(rows.map((row) => [row.productId, row._sum.quantity ?? 0]));
}

/**
 * Gives back the stock held by carts that were never paid for.
 *
 * The counterpart of `releaseExpiredReservations`. Two differences from the
 * ticket version, both deliberate:
 *
 * - The orders are **CANCELLED, not deleted**. `OrderItem` is the record of
 *   what someone was about to buy at what price, and a late-arriving charge
 *   needs rows to claim — `confirmCartPayment` advances PENDING_PAYMENT orders
 *   without checking expiry, exactly as `confirmTicketPayment` claims RESERVED
 *   tickets without checking theirs. Deleting would turn every "cancelled but
 *   actually paid" case into money taken with nothing to show for it.
 * - Nothing needs freeing by identity, so a single `updateMany` does it.
 *   Availability stops counting a hold the moment it is no longer
 *   PENDING_PAYMENT with a future expiry, so this frees the stock immediately.
 *
 * Takes an optional caller transaction for the same reason the ticket version
 * does: the product mutations clear a listing's lapsed holds inside the
 * transaction holding the check that depends on them.
 */
export async function releaseExpiredCartHolds(
  scope: { productId?: string } = {},
  tx?: Prisma.TransactionClient,
): Promise<number> {
  const now = new Date();

  const run = async (client: Prisma.TransactionClient) => {
    const expired = await client.order.findMany({
      where: {
        status: "PENDING_PAYMENT",
        reservationExpiresAt: { lt: now },
        ...(scope.productId
          ? { items: { some: { productId: scope.productId } } }
          : {}),
      },
      select: { id: true, paymentId: true },
    });

    if (expired.length === 0) return 0;

    await client.order.updateMany({
      where: { id: { in: expired.map((order) => order.id) } },
      data: { status: "CANCELLED", reservationExpiresAt: null },
    });

    const paymentIds = [
      ...new Set(
        expired
          .map((order) => order.paymentId)
          .filter((id): id is string => id !== null),
      ),
    ];

    if (paymentIds.length > 0) {
      // Only PENDING: a payment that already succeeded must never be
      // downgraded, even if one of its orders looked stale.
      await client.payment.updateMany({
        where: { id: { in: paymentIds }, status: "PENDING" },
        data: { status: "ABANDONED", failureReason: "cart_hold_expired" },
      });
    }

    return expired.length;
  };

  return tx ? run(tx) : prisma.$transaction(run);
}

/**
 * Gives up a cart hold the buyer no longer wants, immediately.
 *
 * Expires the hold rather than cancelling the orders, for the same reason
 * `abandonReservation` expires a ticket hold rather than deleting it: if the
 * buyer turns out to have paid after all — a mobile money prompt already in
 * flight, a webhook still in the post — the orders are still PENDING_PAYMENT
 * and `confirmCartPayment` can still advance them. Availability recovers on
 * the next read either way, because it filters on a future expiry.
 */
export async function abandonCartHold(
  reference: string,
  userId: string,
): Promise<{ outcome: "released" | "already_paid" | "nothing_held" }> {
  const payment = await prisma.payment.findUnique({
    where: { reference },
    select: { id: true, userId: true, status: true },
  });

  // Same response whether it is missing or someone else's, so this cannot be
  // used to probe for other people's references.
  if (!payment || payment.userId !== userId) {
    throw new CartCheckoutError("PAYMENT_NOT_FOUND", "Payment not found");
  }

  if (payment.status === "SUCCESS") return { outcome: "already_paid" };
  if (payment.status !== "PENDING") return { outcome: "nothing_held" };

  const released = await prisma.order.updateMany({
    where: { paymentId: payment.id, status: "PENDING_PAYMENT" },
    data: { reservationExpiresAt: new Date() },
  });

  return { outcome: released.count > 0 ? "released" : "nothing_held" };
}

export interface CartLineInput {
  productId: string;
  /** Null for a listing with no options. Resolved and ownership-checked. */
  variantId?: string | null;
  quantity: number;
}

export interface CartCheckoutInput {
  userId: string;
  customerEmail: string;
  items: CartLineInput[];
}

export interface CartOrderSummary {
  orderId: string;
  sellerId: string;
  subtotalMinor: number;
  items: Array<{
    productId: string;
    variantId: string | null;
    title: string;
    unitPriceMinor: number;
    quantity: number;
    lineTotalMinor: number;
  }>;
}

export interface CartCheckoutResult {
  paymentId: string;
  reference: string;
  amountMinor: number;
  redirectUrl: string;
  reservationExpiresAt: Date;
  orders: CartOrderSummary[];
}

/** One cart line after normalisation: a listing, a combination, a count. */
interface WantedLine {
  productId: string;
  variantId: string | null;
  quantity: number;
}

/**
 * Collapses duplicate lines and rejects anything structurally wrong.
 *
 * Keyed on `variantId ?? productId`, not on productId. Two variants of one
 * listing are two distinct lines — summing them would silently merge a Size
 * 42 and a Size 43 into one. So MAX_LINE_QUANTITY applies per combination,
 * and a three-colour tee costs three of the twenty MAX_CART_LINES slots.
 */
function normaliseLines(items: CartLineInput[]): Map<string, WantedLine> {
  if (items.length === 0) {
    throw new CartCheckoutError("EMPTY_CART", "Your cart is empty");
  }

  const byLine = new Map<string, WantedLine>();

  for (const line of items) {
    const variantId = line.variantId ?? null;
    const key = variantId ?? line.productId;

    if (!Number.isInteger(line.quantity) || line.quantity < 1) {
      throw new CartCheckoutError(
        "INVALID_QUANTITY",
        "Quantity must be a positive whole number",
        { productId: line.productId, variantId },
      );
    }

    // Summed rather than rejected: two lines for one combination is what a
    // cart produces when someone adds the same item twice, and failing on it
    // would be a bug report rather than a lesson.
    const existing = byLine.get(key);
    const total = (existing?.quantity ?? 0) + line.quantity;

    if (total > MAX_LINE_QUANTITY) {
      throw new CartCheckoutError(
        "INVALID_QUANTITY",
        `You can buy at most ${MAX_LINE_QUANTITY} of one item at a time`,
        { productId: line.productId, variantId },
      );
    }

    byLine.set(key, { productId: line.productId, variantId, quantity: total });
  }

  if (byLine.size > MAX_CART_LINES) {
    throw new CartCheckoutError(
      "EMPTY_CART",
      `A cart can hold at most ${MAX_CART_LINES} different items`,
    );
  }

  return byLine;
}

/**
 * Units held, keyed the way a cart line is keyed: by variant where there is
 * one, by product where there is not.
 *
 * Two grouped queries rather than one, because those are two different
 * questions and each has to be total over its own domain. They merge into a
 * single map because both id spaces are uuids and disjoint — which is what
 * lets the availability arithmetic in the claim below stay branchless.
 */
async function heldByLine(
  client: Prisma.TransactionClient | typeof prisma,
  units: SellableUnit[],
): Promise<Map<string, number>> {
  const bareProductIds = units
    .filter((unit) => unit.variantId === null)
    .map((unit) => unit.productId);
  const variantIds = units
    .flatMap((unit) => (unit.variantId === null ? [] : [unit.variantId]));

  const [byProduct, byVariant] = await Promise.all([
    heldUnits(client, bareProductIds),
    heldVariantUnits(client, variantIds),
  ]);

  return new Map([...byProduct, ...byVariant]);
}

/**
 * Holds the stock for a cart and starts a checkout.
 *
 * One `Payment` for the whole cart, and one `Order` per seller — so each
 * seller ships their own parcel, redeems their own delivery code and gets
 * their own payout. Grouping by seller rather than by line is deliberate:
 * `Payout.orderId` is unique, so an order per line would mean an extra
 * transfer per line, and an outbound transfer carries a per-transfer fee
 * (min GHS 0.50 on Moolre in production) as well as a second delivery code
 * for what is physically one handover.
 *
 * Prices are read from the Product rows, never from the request. The route
 * schema does not even accept a price — the same rule as
 * `POST /raffles/:id/tickets`.
 */
export async function startCartCheckout(
  input: CartCheckoutInput,
): Promise<CartCheckoutResult> {
  const { userId } = input;
  const wanted = normaliseLines(input.items);
  // Distinct PRODUCTS, not lines: two variants of one listing share a lock,
  // a sweep and a re-read. The map is keyed by line, so this is not its keys.
  const productIds = [
    ...new Set([...wanted.values()].map((line) => line.productId)),
  ];

  // Clear this cart's own lapsed holds first, so a hold nobody is using never
  // blocks its own stock. Same move `reserveTickets` makes for its raffle —
  // and the reason availability self-heals without the cron running.
  for (const productId of productIds) {
    await releaseExpiredCartHolds({ productId });
  }

  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: SELLABLE_SELECT,
  });

  const byId = new Map<string, SellableProduct>(
    products.map((product) => [product.id, product]),
  );

  // Resolve every line to a flat sellable unit. This is where "does the
  // listing exist, is it for sale, does it need a combination, and does the
  // named combination actually belong to it" are all decided — see
  // services/variants.ts. Nothing below this point knows what a variant is.
  const units = [...wanted.values()].map((line) => {
    try {
      return resolveSellable(byId.get(line.productId), line.productId, line.variantId);
    } catch (error) {
      if (error instanceof SellableError) {
        throw new CartCheckoutError(error.code, error.message, {
          productId: error.productId,
          variantId: error.variantId,
        });
      }
      throw error;
    }
  });

  for (const unit of units) {
    // A seller buying their own listing would pay themselves through escrow
    // and the platform's fee. Structurally excluded rather than policed, the
    // same way SELLER_CANNOT_ENTER is.
    if (unit.sellerId === userId) {
      throw new CartCheckoutError(
        "SELLER_CANNOT_BUY",
        "You cannot buy your own listing",
        { productId: unit.productId, variantId: unit.variantId },
      );
    }
  }

  const reference = newReference("cart");
  const reservationExpiresAt = new Date(Date.now() + CART_HOLD_TTL_MS);

  const reserved = await prisma.$transaction(
    async (tx) => {
      // Lock every product in the cart, in id order. The ORDER BY is the
      // deadlock guard: two carts containing the same two listings would
      // otherwise be able to take them in opposite orders and wait on each
      // other until Postgres kills one.
      await tx.$queryRaw`
        SELECT "id" FROM "Product"
         WHERE "id" = ANY(${productIds}::text[])
         ORDER BY "id"
           FOR UPDATE
      `;

      // Re-read under the lock. The values above were read without it and a
      // concurrent confirmation may have moved stockSold since — or a
      // concurrent seller edit may have deleted a variant outright.
      const fresh = await tx.product.findMany({
        where: { id: { in: productIds } },
        select: SELLABLE_SELECT,
      });
      const freshById = new Map<string, SellableProduct>(
        fresh.map((product) => [product.id, product]),
      );

      const lockedUnits = [...wanted.values()].map((line) => {
        try {
          return resolveSellable(freshById.get(line.productId), line.productId, line.variantId);
        } catch (error) {
          if (error instanceof SellableError) {
            throw new CartCheckoutError(error.code, error.message, {
              productId: error.productId,
              variantId: error.variantId,
            });
          }
          throw error;
        }
      });

      const held = await heldByLine(tx, lockedUnits);

      const lines = lockedUnits.map((unit) => {
        const quantity = wanted.get(unit.key)?.quantity ?? 0;
        // Identical arithmetic to the variantless version it replaces — one
        // map lookup, no branch. That is what the line key buys.
        const available = Math.max(
          0,
          unit.stock - unit.stockSold - (held.get(unit.key) ?? 0),
        );

        if (quantity > available) {
          throw new CartCheckoutError(
            "OUT_OF_STOCK",
            available === 0
              ? `"${unit.titleSnapshot}" has just sold out`
              : `Only ${available} of "${unit.titleSnapshot}" left`,
            { productId: unit.productId, variantId: unit.variantId, available },
          );
        }

        return {
          productId: unit.productId,
          variantId: unit.variantId,
          sellerId: unit.sellerId,
          // Price resolved under the lock, so the amount charged and the
          // amount snapshotted onto the order are the same number.
          titleSnapshot: unit.titleSnapshot,
          unitPriceMinor: unit.unitPriceMinor,
          quantity,
          lineTotalMinor: unit.unitPriceMinor * quantity,
        };
      });

      const amountMinor = lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
      const totalUnits = lines.reduce((sum, line) => sum + line.quantity, 0);

      const payment = await tx.payment.create({
        data: {
          userId,
          // No raffle. This is what `settlePayment` dispatches on.
          raffleId: null,
          reference,
          amount: amountMinor,
          currency: "GHS",
          quantity: totalUnits,
          status: "PENDING",
        },
        select: { id: true },
      });

      const bySeller = new Map<string, typeof lines>();
      for (const line of lines) {
        const existing = bySeller.get(line.sellerId);
        if (existing) existing.push(line);
        else bySeller.set(line.sellerId, [line]);
      }

      const orders: CartOrderSummary[] = [];

      for (const [sellerId, sellerLines] of bySeller) {
        const subtotalMinor = sellerLines.reduce(
          (sum, line) => sum + line.lineTotalMinor,
          0,
        );

        const order = await tx.order.create({
          data: {
            winnerUserId: userId,
            sellerId,
            paymentId: payment.id,
            status: "PENDING_PAYMENT",
            subtotalMinor,
            // Snapshotted, so changing the platform's cut never re-prices a
            // sale that has already been made.
            platformFeeBps: env.PLATFORM_FEE_BPS,
            reservationExpiresAt,
            items: {
              create: sellerLines.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                titleSnapshot: line.titleSnapshot,
                unitPriceMinor: line.unitPriceMinor,
                quantity: line.quantity,
                lineTotalMinor: line.lineTotalMinor,
              })),
            },
          },
          select: { id: true },
        });

        orders.push({
          orderId: order.id,
          sellerId,
          subtotalMinor,
          items: sellerLines.map((line) => ({
            productId: line.productId,
            variantId: line.variantId,
            title: line.titleSnapshot,
            unitPriceMinor: line.unitPriceMinor,
            quantity: line.quantity,
            lineTotalMinor: line.lineTotalMinor,
          })),
        });
      }

      return { paymentId: payment.id, amountMinor, orders };
    },
    { timeout: 20_000, maxWait: 10_000 },
  );

  // Network call, deliberately outside the transaction: no database work
  // should wait on an HTTP round trip, and the product rows are locked until
  // it commits.
  try {
    const session = await paymentProvider().initiateCheckout({
      reference,
      amountMinor: reserved.amountMinor,
      currency: "GHS",
      customerEmail: input.customerEmail,
      callbackUrl: buyerReturnUrl(reference),
      // Tied to the hold, so the payment link cannot outlive the stock it is
      // for. Without this the link stays payable after the hold lapses, which
      // is a charge with nothing to claim waiting to happen.
      expiresAt: reservationExpiresAt,
      metadata: {
        paymentId: reserved.paymentId,
        orderIds: reserved.orders.map((order) => order.orderId),
      },
    });

    await prisma.payment.update({
      where: { id: reserved.paymentId },
      data: { authorizationUrl: session.redirectUrl },
    });

    return {
      paymentId: reserved.paymentId,
      reference,
      amountMinor: reserved.amountMinor,
      redirectUrl: session.redirectUrl,
      reservationExpiresAt,
      orders: reserved.orders,
    };
  } catch (error) {
    // Fail the payment immediately so the buyer sees an error instead of a
    // dead checkout link. The orders keep holding stock until they lapse,
    // which is the safe direction: worst case a few units are briefly
    // unbuyable.
    await prisma.payment.update({
      where: { id: reserved.paymentId },
      data: {
        status: "FAILED",
        failureReason:
          error instanceof PaymentProviderError
            ? (error.providerMessage ?? error.message)
            : "checkout_initiation_failed",
      },
    });

    throw new CartCheckoutError(
      "CHECKOUT_FAILED",
      "Could not start checkout with the payment provider",
    );
  }
}
