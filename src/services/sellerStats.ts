import { prisma } from "../lib/prisma.js";
import { availabilityByProduct } from "./cart.js";

/**
 * The numbers behind the seller dashboard.
 *
 * In its own file rather than in `services/sellers.ts`, which is about payout
 * onboarding and talks to the payment provider. Nothing here leaves the
 * database.
 *
 * Every figure comes from existing columns and indexes — `Order(sellerId,
 * status)`, `Payout(sellerId, status)` — so this needed no schema change.
 *
 * Deliberately NOT built on `accountBalances()`. That is platform-wide, it is
 * exposed through no route, and a seller's `SELLER_PAYABLE` balance is money
 * *owed right now*, not money earned — it drops back to zero the moment a
 * payout lands, which would make lifetime earnings read as nothing.
 */

/** Orders whose money is collected but not yet released to the seller. */
const ESCROW_STATES = [
  "AWAITING_ADDRESS",
  "AWAITING_SHIPMENT",
  "SHIPPED",
  "DELIVERED",
  "DISPUTED",
] as const;

/** Payouts still in flight. FAILED is counted separately — it needs a human. */
const PAYOUT_IN_FLIGHT = ["PENDING", "QUEUED", "PROCESSING"] as const;

export interface SellerStats {
  /** Pesewas, lifetime, from orders that actually completed. */
  lifetimeGrossMinor: number;
  lifetimeFeesMinor: number;
  lifetimeNetMinor: number;
  /** Pesewas collected from buyers but not yet releasable. */
  escrowHeldMinor: number;
  /** Pesewas accrued and queued for transfer. */
  pendingPayoutMinor: number;
  /**
   * Transfers the provider refused. Non-zero means a human has to look —
   * `runSweeps` re-queues these forever and nothing else surfaces them.
   */
  failedPayouts: number;
  /** Units shipped on completed orders. */
  unitsSold: number;
  completedOrders: number;
  /** Orders waiting on the seller to do something. */
  needsShipment: number;
  awaitingAddress: number;
  disputed: number;
  activeListings: number;
  draftListings: number;
  /** Live listings a shopper cannot buy from right now. */
  outOfStock: number;
}

export async function sellerStats(sellerId: string): Promise<SellerStats> {
  const [
    settled,
    escrow,
    inFlight,
    failedPayouts,
    soldLines,
    needsShipment,
    awaitingAddress,
    disputed,
    listings,
  ] = await Promise.all([
    // gross / fee / net are SNAPSHOTS written at accrual, so a later change
    // to PLATFORM_FEE_BPS cannot re-price history. Recomputing them from
    // platformFeeBps would.
    prisma.order.aggregate({
      where: { sellerId, status: "CONFIRMED" },
      _sum: { grossAmount: true, platformFee: true, netAmount: true },
      _count: { _all: true },
    }),
    prisma.order.aggregate({
      where: { sellerId, status: { in: [...ESCROW_STATES] } },
      _sum: { subtotalMinor: true },
    }),
    prisma.payout.aggregate({
      where: { sellerId, status: { in: [...PAYOUT_IN_FLIGHT] } },
      _sum: { amount: true },
    }),
    prisma.payout.count({ where: { sellerId, status: "FAILED" } }),
    prisma.orderItem.aggregate({
      where: { order: { sellerId, status: "CONFIRMED" } },
      _sum: { quantity: true },
    }),
    prisma.order.count({ where: { sellerId, status: "AWAITING_SHIPMENT" } }),
    prisma.order.count({ where: { sellerId, status: "AWAITING_ADDRESS" } }),
    prisma.order.count({ where: { sellerId, status: "DISPUTED" } }),
    prisma.product.findMany({
      where: { sellerId, status: { in: ["ACTIVE", "DRAFT"] } },
      select: { id: true, status: true, stock: true, stockSold: true },
    }),
  ]);

  const active = listings.filter((row) => row.status === "ACTIVE");
  // The same availability helper the catalogue uses, so "out of stock" here
  // means exactly what it means on the shop page — holds included.
  const available = await availabilityByProduct(active);

  return {
    lifetimeGrossMinor: settled._sum.grossAmount ?? 0,
    lifetimeFeesMinor: settled._sum.platformFee ?? 0,
    lifetimeNetMinor: settled._sum.netAmount ?? 0,
    escrowHeldMinor: escrow._sum.subtotalMinor ?? 0,
    pendingPayoutMinor: inFlight._sum.amount ?? 0,
    failedPayouts,
    unitsSold: soldLines._sum.quantity ?? 0,
    completedOrders: settled._count._all,
    needsShipment,
    awaitingAddress,
    disputed,
    activeListings: active.length,
    draftListings: listings.length - active.length,
    outOfStock: active.filter((row) => (available.get(row.id) ?? 0) === 0).length,
  };
}
