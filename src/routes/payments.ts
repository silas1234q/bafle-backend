import { Router } from "express";

import { param } from "../lib/http.js";
import { localUser, requireUser } from "../middleware/auth.js";
import { prisma } from "../lib/prisma.js";
import { settlePayment } from "../services/payments.js";
import { abandonCartHold, CartCheckoutError } from "../services/cart.js";
import { abandonReservation, TicketPurchaseError } from "../services/tickets.js";

export const paymentsRouter = Router();

paymentsRouter.use(requireUser);

/**
 * Settles a checkout the buyer has just come back from.
 *
 * The provider's webhook is the primary confirmation path, but it is not
 * sufficient on its own: it can be delayed or lost, and in local development
 * it never arrives at all, because the provider has no route to localhost.
 * Without this endpoint a buyer pays, their numbers stay RESERVED, and the
 * reservation sweep quietly releases them — money taken, no ticket.
 *
 * Safe to call repeatedly, and safe to call alongside the webhook: everything
 * underneath is keyed on a unique reference, so the second caller confirms
 * nothing new rather than double-crediting.
 *
 * This endpoint does NOT trust the caller for anything that matters. The
 * reference identifies a payment we issued, ownership is checked against the
 * session, and the amount is re-read from the provider inside
 * `confirmTicketPayment`.
 */
/**
 * Gives up the numbers a buyer reserved but decided not to pay for.
 *
 * Without it those numbers sit off the shelf for the full reservation window,
 * which on a small raffle reads as nearly sold out and blocks the buyer from
 * re-buying their own numbers.
 *
 * Idempotent, and deliberately forgiving: cancelling something already paid
 * for, already released, or never held all answer 200 with what actually
 * happened. A cancel button that can fail is a cancel button people press
 * twice.
 */
paymentsRouter.post("/:reference/cancel", async (req, res) => {
  const user = localUser(req);
  const reference = param(req, "reference");

  // Which hold to give up depends on what was being bought. Resolved from the
  // row rather than from anything the caller sent.
  const payment = await prisma.payment.findUnique({
    where: { reference },
    select: { raffleId: true },
  });

  try {
    const result =
      payment?.raffleId != null
        ? await abandonReservation(reference, user.id)
        : await abandonCartHold(reference, user.id);
    res.json(result);
  } catch (error) {
    if (
      (error instanceof TicketPurchaseError ||
        error instanceof CartCheckoutError) &&
      error.code === "PAYMENT_NOT_FOUND"
    ) {
      res.status(404).json({ error: "Payment not found" });
      return;
    }
    throw error;
  }
});

paymentsRouter.post("/:reference/verify", async (req, res) => {
  const user = localUser(req);
  const reference = param(req, "reference");

  const payment = await prisma.payment.findUnique({
    where: { reference },
    select: { id: true, userId: true },
  });

  // Same response whether it is missing or someone else's, so this cannot be
  // used to probe for other people's references.
  if (!payment || payment.userId !== user.id) {
    res.status(404).json({ error: "Payment not found" });
    return;
  }

  const settled = await settlePayment(reference);

  // Read after settling, so a successful confirmation returns what the buyer
  // actually got in the same round trip the page already has to make.
  const fresh = await prisma.payment.findUniqueOrThrow({
    where: { reference },
    select: {
      status: true,
      amount: true,
      quantity: true,
      paidAt: true,
      raffleId: true,
      raffle: { select: { id: true, product: { select: { title: true } } } },
      tickets: {
        select: { ticketNumber: true, status: true },
        orderBy: { ticketNumber: "asc" },
      },
      orders: {
        select: {
          id: true,
          sellerId: true,
          status: true,
          subtotalMinor: true,
          items: {
            select: { titleSnapshot: true, quantity: true, lineTotalMinor: true },
          },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  // One response shape for both kinds, with the other kind's fields empty.
  // The alternative — two shapes behind one URL — would make /paid guess
  // which it got before it could render anything.
  const orders = fresh.orders
    // A cancelled hold is debris, not something to tell the buyer they bought.
    .filter((order) => order.status !== "CANCELLED")
    .map((order) => ({
      id: order.id,
      sellerId: order.sellerId,
      status: order.status,
      subtotalMinor: order.subtotalMinor,
      items: order.items.map((line) => ({
        title: line.titleSnapshot,
        quantity: line.quantity,
        lineTotalMinor: line.lineTotalMinor,
      })),
    }));

  res.json({
    reference,
    kind: settled.kind,
    outcome: settled.ticket?.outcome ?? settled.cart?.outcome ?? "unknown_payment",
    status: fresh.status,
    amount: fresh.amount,
    quantity: fresh.quantity,
    paidAt: fresh.paidAt,
    raffleId: fresh.raffleId,
    productTitle: fresh.raffle?.product.title ?? null,
    ticketNumbers: fresh.tickets.map((ticket) => ticket.ticketNumber),
    ticketsPaid: fresh.tickets.filter((ticket) => ticket.status === "PAID")
      .length,
    raffleSoldOut: settled.ticket?.raffleSoldOut ?? false,
    drawId: settled.ticket?.drawId ?? null,
    orders,
  });
});
