import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";

// Point the real Paystack driver at a local stub, so the production code path
// runs end to end: real driver, real HMAC signing, real webhook handler. Only
// the remote host is replaced.
const SECRET = "sk_test_" + randomBytes(16).toString("hex");
const stubPort = 4600;
process.env.PAYSTACK_SECRET_KEY = SECRET;
process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${stubPort}`;
process.env.PAYMENT_PROVIDER = "paystack";
// This suite IS test money acting on a real database, which is exactly the
// case the guard in sendPayout/refundRaffle refuses by default. Opted in
// explicitly rather than exempted, so the hazard is stated where it applies.
process.env.ALLOW_TEST_MONEY_ON_REAL_DATA = "true";
// A non-zero platform fee, so the accrual arithmetic is actually exercised
// rather than passing because 0 happens to work.
process.env.PLATFORM_FEE_BPS = "250";
process.env.PORT = "4601";

// Dynamic imports, after the env is set: src/env.ts validates at module load
// and the provider singleton is built from it, so a static top-level import
// would read config before this file had written it.
const { app } = await import("../src/app.js");
const { prisma } = await import("../src/lib/prisma.js");
const {
  startCartCheckout,
  productAvailability,
  releaseExpiredCartHolds,
  abandonCartHold,
  CartCheckoutError,
} = await import("../src/services/cart.js");
const { confirmCartPayment, settlePayment } = await import(
  "../src/services/payments.js"
);
const {
  setOrderAddress,
  markOrderShipped,
  mintDeliveryCode,
  confirmDelivery,
} = await import("../src/services/orders.js");
const { releaseEscrow } = await import("../src/services/payouts.js");
const { updateProduct, archiveProduct, ProductMutationError } = await import(
  "../src/services/products.js"
);
const { totalLedgerSum, ledgerTransactionExists } = await import(
  "../src/services/ledger.js"
);
const { runSweeps } = await import("../src/jobs/handlers.js");

let pass = 0;
let fail = 0;
const check = (c: boolean, m: string) => {
  if (c) {
    console.log(`  PASS  ${m}`);
    pass++;
  } else {
    console.log(`  FAIL  ${m}`);
    fail++;
  }
};

// --- Paystack stub -------------------------------------------------------
const paidAmounts = new Map<string, number>();
// Seeded from the clock, not a fixed base: Payment.providerReference is
// unique, so a row left behind by an interrupted run would otherwise collide
// and fail a webhook mid-suite for reasons that look like a logic bug. This
// repo has fixed that same bug three times now.
let nextTxnId = Date.now() % 100_000_000;
const stub = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const url = req.url ?? "";
    res.writeHead(200, { "content-type": "application/json" });

    if (url === "/transaction/initialize") {
      const body = JSON.parse(raw) as { reference: string; amount: number };
      paidAmounts.set(body.reference, body.amount);
      res.end(
        JSON.stringify({
          status: true,
          message: "ok",
          data: {
            authorization_url: `https://checkout.test/${body.reference}`,
            access_code: `acc_${String(body.reference)}`,
            reference: body.reference,
          },
        }),
      );
      return;
    }

    if (url.startsWith("/transaction/verify/")) {
      const reference = decodeURIComponent(url.split("/").pop() ?? "");
      const amount = paidAmounts.get(reference) ?? 0;
      res.end(
        JSON.stringify({
          status: true,
          message: "ok",
          data: {
            id: nextTxnId++,
            status: "success",
            reference,
            amount,
            currency: "GHS",
            channel: "mobile_money",
            paid_at: new Date().toISOString(),
            gateway_response: "Successful",
            // A realistic Paystack cut, so escrow is genuinely backed by less
            // cash than it holds — which is what makes the fee legs matter.
            fees: Math.round(amount * 0.0195),
          },
        }),
      );
      return;
    }

    res.end(JSON.stringify({ status: false, message: "stub: unknown route" }));
  });
});
await new Promise<void>((r) => stub.listen(stubPort, "127.0.0.1", r));

const server = app.listen(4601);
await new Promise<void>((r) => server.once("listening", () => r()));
const api = "http://127.0.0.1:4601";

async function postWebhook(reference: string, event = "charge.success") {
  const payload = JSON.stringify({ event, data: { reference } });
  const signature = createHmac("sha512", SECRET).update(payload).digest("hex");
  const response = await fetch(`${api}/webhooks/paystack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-paystack-signature": signature,
    },
    body: payload,
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

// --- fixtures ------------------------------------------------------------
const tag = randomBytes(4).toString("hex");
const made = {
  users: [] as string[],
  products: [] as string[],
  payments: [] as string[],
  orders: [] as string[],
  addresses: [] as string[],
};

async function makeUser(label: string) {
  const user = await prisma.user.create({
    data: {
      clerkUserId: `shop_${tag}_${label}`,
      email: `${label}.${tag}@test.invalid`,
      username: `s${label}${tag}`.slice(0, 20),
    },
    select: { id: true, email: true },
  });
  made.users.push(user.id);
  return user;
}

interface VariantFixture {
  optionValues: string[];
  priceMinor?: number;
  stock: number;
}

interface ProductOptions {
  optionNames?: string[];
  variants?: VariantFixture[];
  price?: number | null;
  stock?: number;
  status?: "DRAFT" | "ACTIVE";
}

async function makeProduct(
  sellerId: string,
  {
    price = 5_000,
    stock = 1,
    status = "ACTIVE",
    optionNames,
    variants,
  }: ProductOptions = {},
) {
  // Variants are nested in the SAME create, not written afterwards.
  // ProductVariant_rollup is deferred to COMMIT and Prisma gives every
  // top-level call its own transaction, so a separate insert would be
  // rejected for declaring axes with no variants yet.
  const rows = variants ?? [];
  const product = await prisma.product.create({
    data: {
      sellerId,
      title: `Shop item ${tag}`,
      slug: `shop-item-${tag}-${randomBytes(3).toString("hex")}`,
      description: "A test product for the shop suite.",
      category: "other",
      // retailValue is non-null; the route defaults it from price, and so
      // does this fixture.
      retailValue: price ?? 1_000,
      price,
      // With variants the parent's stock is their sum — the invariant the
      // trigger enforces.
      stock: rows.length > 0 ? rows.reduce((sum, row) => sum + row.stock, 0) : stock,
      status,
      ...(optionNames ? { optionNames } : {}),
      ...(rows.length > 0
        ? {
            variants: {
              create: rows.map((row, index) => ({
                optionValues: row.optionValues,
                position: index,
                priceMinor: row.priceMinor ?? null,
                stock: row.stock,
              })),
            },
          }
        : {}),
    },
    select: {
      id: true,
      title: true,
      variants: { select: { id: true, optionValues: true }, orderBy: { position: "asc" } },
    },
  });
  made.products.push(product.id);
  return product;
}

/** Records every id a checkout created, so cleanup can reach them. */
async function trackCheckout(reference: string) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { reference },
    select: { id: true, orders: { select: { id: true } } },
  });
  made.payments.push(payment.id);
  made.orders.push(...payment.orders.map((order) => order.id));
  return payment.id;
}

try {
  console.log("1. A listing has to be on sale to be bought");
  await (async () => {
    const seller = await makeUser("s1");
    const buyer = await makeUser("b1");

    const noPrice = await makeProduct(seller.id, { price: null });
    try {
      await startCartCheckout({
        userId: buyer.id,
        customerEmail: buyer.email,
        items: [{ productId: noPrice.id, quantity: 1 }],
      });
      check(false, "a listing with no price should be refused");
    } catch (e) {
      check(
        e instanceof CartCheckoutError && e.code === "PRODUCT_NOT_FOR_SALE",
        `listing with no price refused as PRODUCT_NOT_FOR_SALE\n          -> ${(e as Error).message}`,
      );
    }

    const draft = await makeProduct(seller.id, { status: "DRAFT" });
    try {
      await startCartCheckout({
        userId: buyer.id,
        customerEmail: buyer.email,
        items: [{ productId: draft.id, quantity: 1 }],
      });
      check(false, "an unpublished listing should be refused");
    } catch (e) {
      check(
        e instanceof CartCheckoutError && e.code === "PRODUCT_NOT_FOUND",
        "unpublished listing refused as PRODUCT_NOT_FOUND",
      );
    }

    try {
      await startCartCheckout({
        userId: buyer.id,
        customerEmail: buyer.email,
        items: [],
      });
      check(false, "an empty cart should be refused");
    } catch (e) {
      check(
        e instanceof CartCheckoutError && e.code === "EMPTY_CART",
        "empty cart refused",
      );
    }
  })();

  console.log("\n2. A seller cannot buy their own listing");
  await (async () => {
    const seller = await makeUser("s2");
    const product = await makeProduct(seller.id);

    try {
      await startCartCheckout({
        userId: seller.id,
        customerEmail: seller.email,
        items: [{ productId: product.id, quantity: 1 }],
      });
      check(false, "a seller buying their own item should be refused");
    } catch (e) {
      check(
        e instanceof CartCheckoutError && e.code === "SELLER_CANNOT_BUY",
        "seller buying their own listing refused as SELLER_CANNOT_BUY",
      );
    }
  })();

  console.log("\n3. Availability is stock minus sold minus live holds");
  await (async () => {
    const seller = await makeUser("s3");
    const buyer = await makeUser("b3");
    const product = await makeProduct(seller.id, { price: 2_000, stock: 5 });

    const fresh = await productAvailability(product.id);
    check(
      fresh?.available === 5 && fresh.held === 0 && fresh.sold === 0,
      `a new listing of 5 shows 5 available (${JSON.stringify(fresh)})`,
    );

    const held = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [{ productId: product.id, quantity: 2 }],
    });
    const heldPaymentId = await trackCheckout(held.reference);

    const duringHold = await productAvailability(product.id);
    check(
      duringHold?.available === 3 && duringHold.held === 2,
      `a live hold of 2 leaves 3 available (${JSON.stringify(duringHold)})`,
    );

    // Expire the hold the way `abandonCartHold` and the clock both do, then
    // confirm availability recovers on the very next READ — no sweep needed.
    // That is the property that makes the missing cron survivable.
    await prisma.order.updateMany({
      where: { paymentId: heldPaymentId },
      data: { reservationExpiresAt: new Date(Date.now() - 1_000) },
    });

    const afterLapse = await productAvailability(product.id);
    check(
      afterLapse?.available === 5 && afterLapse.held === 0,
      `a lapsed hold stops counting without any sweep (${JSON.stringify(afterLapse)})`,
    );

    // And the rows are still there to be claimed, not deleted.
    const stillHeld = await prisma.order.count({
      where: { paymentId: heldPaymentId, status: "PENDING_PAYMENT" },
    });
    check(
      stillHeld > 0,
      "a lapsed hold expires in place rather than being deleted, so a late charge can still settle",
    );
  })();

  console.log("\n4. Stock cannot be oversold under concurrency");
  await (async () => {
    const seller = await makeUser("s4");
    const product = await makeProduct(seller.id, { price: 1_500, stock: 3 });

    const buyers = await Promise.all(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => makeUser(`b4_${String(n)}`)),
    );

    // Eight buyers, three units, one unit each. The row lock in
    // startCartCheckout is the only thing standing between this and four
    // people being charged for three phones.
    const results = await Promise.allSettled(
      buyers.map((buyer) =>
        startCartCheckout({
          userId: buyer.id,
          customerEmail: buyer.email,
          items: [{ productId: product.id, quantity: 1 }],
        }),
      ),
    );

    const succeeded = results.filter((r) => r.status === "fulfilled");
    for (const result of succeeded) {
      if (result.status === "fulfilled") await trackCheckout(result.value.reference);
    }

    check(
      succeeded.length === 3,
      `exactly 3 of 8 concurrent carts got a unit (${String(succeeded.length)} did)`,
    );

    const refusals = results.filter(
      (r) =>
        r.status === "rejected" &&
        r.reason instanceof CartCheckoutError &&
        r.reason.code === "OUT_OF_STOCK",
    );
    check(
      refusals.length === 5,
      `the other 5 were refused as OUT_OF_STOCK (${String(refusals.length)} were)`,
    );

    const after = await productAvailability(product.id);
    check(
      after?.available === 0 && after.held === 3,
      `all 3 units are held and none are available (${JSON.stringify(after)})`,
    );

    // The bound is the stock, not the per-line cap.
    const greedy = await makeUser("b4_greedy");
    try {
      await startCartCheckout({
        userId: greedy.id,
        customerEmail: greedy.email,
        items: [{ productId: product.id, quantity: 1 }],
      });
      check(false, "a ninth buyer should find nothing left");
    } catch (e) {
      check(
        e instanceof CartCheckoutError &&
          e.code === "OUT_OF_STOCK" &&
          e.available === 0,
        "a further buyer is refused with available: 0",
      );
    }
  })();

  console.log("\n5. One cart across two sellers makes one payment and two orders");
  const multi = await (async () => {
    const sellerA = await makeUser("s5a");
    const sellerB = await makeUser("s5b");
    const buyer = await makeUser("b5");

    const itemA = await makeProduct(sellerA.id, { price: 3_000, stock: 4 });
    const itemB = await makeProduct(sellerB.id, { price: 7_500, stock: 2 });

    const result = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [
        { productId: itemA.id, quantity: 2 },
        { productId: itemB.id, quantity: 1 },
      ],
    });
    await trackCheckout(result.reference);

    const expected = 3_000 * 2 + 7_500;
    check(
      result.amountMinor === expected,
      `the cart total is computed server-side from the rows (${String(result.amountMinor)} === ${String(expected)})`,
    );
    check(result.orders.length === 2, "one order per seller, not per line");

    const forA = result.orders.find((o) => o.sellerId === sellerA.id);
    const forB = result.orders.find((o) => o.sellerId === sellerB.id);
    check(
      forA?.subtotalMinor === 6_000 && forB?.subtotalMinor === 7_500,
      `each order carries its own seller's subtotal (${String(forA?.subtotalMinor)} / ${String(forB?.subtotalMinor)})`,
    );

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { reference: result.reference },
      select: { raffleId: true, quantity: true, amount: true, status: true },
    });
    check(
      payment.raffleId === null && payment.quantity === 3,
      "the payment has no raffle and counts 3 units",
    );
    check(
      payment.status === "PENDING",
      "nothing is bought yet — the payment is still PENDING",
    );

    const items = await prisma.orderItem.findMany({
      where: { orderId: { in: result.orders.map((o) => o.orderId) } },
      select: { titleSnapshot: true, unitPriceMinor: true, lineTotalMinor: true },
    });
    check(
      items.length === 2 &&
        items.every((line) => line.titleSnapshot.length > 0) &&
        items.every(
          (line) => line.lineTotalMinor % line.unitPriceMinor === 0,
        ),
      "each line snapshots its title and unit price",
    );

    return { buyer, sellerA, sellerB, itemA, itemB, result };
  })();

  console.log("\n6. A confirmed payment turns the holds into real orders");
  await (async () => {
    const before = await prisma.product.findUniqueOrThrow({
      where: { id: multi.itemA.id },
      select: { stockSold: true },
    });

    const webhook = await postWebhook(multi.result.reference);
    check(webhook.status === 200, "the signed webhook is accepted");

    const orders = await prisma.order.findMany({
      where: { payment: { reference: multi.result.reference } },
      select: { status: true, reservationExpiresAt: true },
    });
    check(
      orders.length === 2 && orders.every((o) => o.status === "AWAITING_ADDRESS"),
      `both orders advanced to AWAITING_ADDRESS (${orders.map((o) => o.status).join(", ")})`,
    );
    check(
      orders.every((o) => o.reservationExpiresAt === null),
      "the hold clock is cleared once paid — a paid order does not expire",
    );

    const after = await prisma.product.findUniqueOrThrow({
      where: { id: multi.itemA.id },
      select: { stockSold: true, stock: true },
    });
    check(
      after.stockSold === before.stockSold + 2,
      `stockSold moved by the units bought (${String(before.stockSold)} -> ${String(after.stockSold)})`,
    );

    const availability = await productAvailability(multi.itemA.id);
    check(
      availability?.available === 2 && availability.held === 0,
      `availability now reflects a sale, not a hold (${JSON.stringify(availability)})`,
    );

    check(
      await ledgerTransactionExists(
        prisma,
        `item-purchase:${multi.result.reference}`,
      ),
      "an ITEM_PURCHASE transaction was posted",
    );

    const legs = await prisma.ledgerEntry.findMany({
      where: { transaction: { reference: `item-purchase:${multi.result.reference}` } },
      select: { amount: true, account: { select: { type: true } } },
    });
    const escrow = legs.find((l) => l.account.type === "TICKET_ESCROW");
    check(
      escrow?.amount === -multi.result.amountMinor,
      `escrow holds the FULL cart amount, so each order's share is its own subtotal (${String(escrow?.amount)})`,
    );
    check(
      legs.some((l) => l.account.type === "PSP_FEES" && l.amount > 0),
      "the provider's fee is booked against PLATFORM_CASH, not netted off escrow",
    );
    check((await totalLedgerSum()) === 0, "the ledger still sums to zero");
  })();

  console.log("\n7. Replaying the webhook confirms nothing new");
  await (async () => {
    const replay = await postWebhook(multi.result.reference);
    check(replay.status === 200, "a replayed webhook is still accepted");

    const transactions = await prisma.ledgerTransaction.count({
      where: { reference: `item-purchase:${multi.result.reference}` },
    });
    check(
      transactions === 1,
      "exactly one ledger transaction exists — the unique reference is the guard, not a flag",
    );

    const product = await prisma.product.findUniqueOrThrow({
      where: { id: multi.itemA.id },
      select: { stockSold: true },
    });
    check(
      product.stockSold === 2,
      `stockSold was not double-counted (${String(product.stockSold)})`,
    );

    const direct = await confirmCartPayment(multi.result.reference);
    check(
      direct.outcome === "already_confirmed",
      `confirming again reports already_confirmed (${direct.outcome})`,
    );
    check((await totalLedgerSum()) === 0, "the ledger still sums to zero");
  })();

  console.log("\n8. Escrow releases on the order's own subtotal");
  await (async () => {
    const order = await prisma.order.findFirstOrThrow({
      where: {
        payment: { reference: multi.result.reference },
        sellerId: multi.sellerB.id,
      },
      select: { id: true, subtotalMinor: true, platformFeeBps: true },
    });

    check(
      order.platformFeeBps === 250,
      `the fee was snapshotted from PLATFORM_FEE_BPS at checkout (${String(order.platformFeeBps)})`,
    );

    const address = await prisma.address.create({
      data: {
        userId: multi.buyer.id,
        recipientName: "Test Buyer",
        phone: "+233240000000",
        line1: "1 Test Street",
        city: "Accra",
        region: "Greater Accra",
      },
      select: { id: true },
    });
    made.addresses.push(address.id);

    // The real fulfilment path, not a hand-set status: the asymmetry (buyer
    // mints, seller redeems) is the whole protection and a test that skips it
    // proves nothing. This is the mistake the fulfilment suite made for weeks.
    await setOrderAddress(order.id, multi.buyer.id, address.id);
    await markOrderShipped(order.id, multi.sellerB.id, { courier: "Test Courier" });
    const code = await mintDeliveryCode(order.id, multi.buyer.id);
    const delivered = await confirmDelivery(order.id, multi.sellerB.id, code.display);
    check(delivered.releaseDue, "redeeming the buyer's code marks the order delivered");

    const released = await releaseEscrow(order.id, "delivery_confirmed");

    // 7500 at 250bps = 187 (applyBasisPoints floors, so the platform never
    // over-takes).
    check(
      released.grossAmount === 7_500,
      `gross comes from the ORDER's subtotal, not the cart payment (${String(released.grossAmount)})`,
    );
    check(
      released.platformFee === 187 && released.netAmount === 7_313,
      `the fee is floored and the seller is owed the rest (${String(released.platformFee)} / ${String(released.netAmount)})`,
    );

    const payout = await prisma.payout.findUniqueOrThrow({
      where: { orderId: order.id },
      select: { amount: true, status: true },
    });
    check(
      payout.amount === 7_313,
      "a payout was created for the net amount",
    );
    check(
      payout.status === "PENDING",
      `the payout is blocked on this seller having no payout destination, which leaves it PENDING rather than FAILED (${payout.status})`,
    );

    // The other seller's order is untouched: one cart, two independent
    // obligations.
    const other = await prisma.order.findFirstOrThrow({
      where: {
        payment: { reference: multi.result.reference },
        sellerId: multi.sellerA.id,
      },
      select: { status: true },
    });
    check(
      other.status === "AWAITING_ADDRESS",
      `releasing one seller's order does not touch the other's (${other.status})`,
    );

    check((await totalLedgerSum()) === 0, "the ledger still sums to zero");
  })();

  console.log("\n9. A lapsed hold is cancelled; a paid one is not");
  await (async () => {
    const seller = await makeUser("s9");
    const buyer = await makeUser("b9");
    const product = await makeProduct(seller.id, { price: 1_200, stock: 3 });

    const lapsing = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [{ productId: product.id, quantity: 1 }],
    });
    const lapsingPaymentId = await trackCheckout(lapsing.reference);

    await prisma.order.updateMany({
      where: { paymentId: lapsingPaymentId },
      data: { reservationExpiresAt: new Date(Date.now() - 1_000) },
    });

    const swept = await releaseExpiredCartHolds();
    check(swept >= 1, `the sweep collected the lapsed hold (${String(swept)})`);

    const cancelled = await prisma.order.findMany({
      where: { paymentId: lapsingPaymentId },
      select: { status: true, items: { select: { id: true } } },
    });
    check(
      cancelled.every((o) => o.status === "CANCELLED"),
      "the lapsed order is CANCELLED, not deleted",
    );
    check(
      cancelled.every((o) => o.items.length > 0),
      "its items survive, so what was nearly bought is still on record",
    );

    const abandoned = await prisma.payment.findUniqueOrThrow({
      where: { id: lapsingPaymentId },
      select: { status: true, failureReason: true },
    });
    check(
      abandoned.status === "ABANDONED" &&
        abandoned.failureReason === "cart_hold_expired",
      `its payment is marked ABANDONED with a reason (${abandoned.status} / ${String(abandoned.failureReason)})`,
    );

    // A payment that already went through must never be downgraded by the
    // sweep, whatever its orders look like.
    const paid = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [{ productId: product.id, quantity: 1 }],
    });
    const paidId = await trackCheckout(paid.reference);
    await settlePayment(paid.reference);

    await prisma.order.updateMany({
      where: { paymentId: paidId },
      data: { reservationExpiresAt: new Date(Date.now() - 1_000) },
    });
    await releaseExpiredCartHolds();

    const survivor = await prisma.payment.findUniqueOrThrow({
      where: { id: paidId },
      select: { status: true },
    });
    const survivorOrders = await prisma.order.findMany({
      where: { paymentId: paidId },
      select: { status: true },
    });
    check(
      survivor.status === "SUCCESS" &&
        survivorOrders.every((o) => o.status === "AWAITING_ADDRESS"),
      `a SUCCESS payment keeps its orders through the sweep (${survivor.status} / ${survivorOrders.map((o) => o.status).join(",")})`,
    );

    // The buyer-pressed version of the same thing: it only expires the hold,
    // so a charge already in flight can still land.
    const cancelling = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [{ productId: product.id, quantity: 1 }],
    });
    await trackCheckout(cancelling.reference);
    const outcome = await abandonCartHold(cancelling.reference, buyer.id);
    check(outcome.outcome === "released", "a buyer can give up their own hold");

    const stillPending = await prisma.order.count({
      where: { payment: { reference: cancelling.reference }, status: "PENDING_PAYMENT" },
    });
    check(
      stillPending > 0,
      "giving up a hold expires it rather than cancelling the order, so a late payment still settles",
    );

    const freed = await productAvailability(product.id);
    check(
      freed?.held === 0,
      `and the stock is back on the shelf immediately (${JSON.stringify(freed)})`,
    );

    const already = await abandonCartHold(paid.reference, buyer.id);
    check(
      already.outcome === "already_paid",
      "cancelling something already paid for reports already_paid and changes nothing",
    );

    const notMine = await makeUser("b9_other");
    try {
      await abandonCartHold(cancelling.reference, notMine.id);
      check(false, "someone else's reference should not be cancellable");
    } catch (e) {
      check(
        e instanceof CartCheckoutError && e.code === "PAYMENT_NOT_FOUND",
        "another user's reference answers PAYMENT_NOT_FOUND rather than confirming it exists",
      );
    }
  })();

  console.log("\n10. The seller's own controls follow the obligations, not the sales");
  await (async () => {
    const seller = await makeUser("s10");
    const buyer = await makeUser("b10");
    const product = await makeProduct(seller.id, { price: 4_000, stock: 4 });

    const bought = await startCartCheckout({
      userId: buyer.id,
      customerEmail: buyer.email,
      items: [{ productId: product.id, quantity: 1 }],
    });
    await trackCheckout(bought.reference);
    await settlePayment(bought.reference);

    // The asymmetry with the raffle, and the reason for it: OrderItem holds
    // the title and price the buyer actually paid, so the listing is no longer
    // the record of the sale and may still be corrected.
    await updateProduct(product.id, { title: `Shop item ${tag} (edited)` });
    const edited = await prisma.product.findUniqueOrThrow({
      where: { id: product.id },
      select: { title: true },
    });
    check(
      edited.title.endsWith("(edited)"),
      "a direct sale does NOT freeze editing — the order snapshots what was bought",
    );

    const snapshot = await prisma.orderItem.findFirstOrThrow({
      where: { order: { payment: { reference: bought.reference } } },
      select: { titleSnapshot: true, unitPriceMinor: true },
    });
    check(
      !snapshot.titleSnapshot.endsWith("(edited)") &&
        snapshot.unitPriceMinor === 4_000,
      "and the buyer's order still shows what they actually bought, at the price they paid",
    );

    // Withdrawal is the narrower question: is anybody still owed something?
    try {
      await archiveProduct(product.id, seller.id);
      check(false, "withdrawing a listing with an undelivered order should be refused");
    } catch (e) {
      check(
        e instanceof ProductMutationError && e.code === "SALE_IN_PROGRESS",
        `an undelivered order blocks withdrawal as SALE_IN_PROGRESS\n          -> ${(e as Error).message.slice(0, 90)}`,
      );
    }

    // Stock cannot go below what has already been sold — caught as a message
    // rather than reaching the Product_stockSold_in_range CHECK as a 500.
    try {
      await updateProduct(product.id, { stock: 0 });
      check(false, "dropping stock below what has sold should be refused");
    } catch (e) {
      check(
        e instanceof ProductMutationError && e.code === "STOCK_BELOW_SOLD",
        "stock below stockSold refused as STOCK_BELOW_SOLD",
      );
    }

    // A live hold blocks both, and clears itself.
    const holder = await makeUser("b10_hold");
    const holding = await startCartCheckout({
      userId: holder.id,
      customerEmail: holder.email,
      items: [{ productId: product.id, quantity: 1 }],
    });
    await trackCheckout(holding.reference);

    try {
      await updateProduct(product.id, { title: `Shop item ${tag} (again)` });
      check(false, "editing during someone's checkout should be refused");
    } catch (e) {
      check(
        e instanceof ProductMutationError && e.code === "CHECKOUT_IN_PROGRESS",
        "a live cart hold blocks an edit as CHECKOUT_IN_PROGRESS",
      );
    }

    await prisma.order.updateMany({
      where: { payment: { reference: holding.reference } },
      data: { reservationExpiresAt: new Date(Date.now() - 1_000) },
    });

    await updateProduct(product.id, { title: `Shop item ${tag} (again)` });
    check(
      true,
      "a lapsed hold does not block: the mutation sweeps its own debris inside its transaction",
    );

    const sweptByEdit = await prisma.order.findFirstOrThrow({
      where: { payment: { reference: holding.reference } },
      select: { status: true },
    });
    check(
      sweptByEdit.status === "CANCELLED",
      `and the edit's own sweep cancelled the lapsed hold (${sweptByEdit.status})`,
    );
  })();

  console.log("\n11. Variants are bought, held and sold independently");
  await (async () => {
    const seller = await makeUser("vs");
    const buyer = await makeUser("vb");
    const other = await makeUser("vo");

    const tee = await makeProduct(seller.id, {
      price: 5_000,
      optionNames: ["Size"],
      variants: [
        { optionValues: ["M"], stock: 2 },
        { optionValues: ["L"], stock: 1, priceMinor: 6_000 },
      ],
    });
    const [m, l] = tee.variants;
    if (!m || !l) throw new Error("variant fixture did not create both rows");

    check(
      (await prisma.product.findUniqueOrThrow({ where: { id: tee.id }, select: { stock: true } }))
        .stock === 3,
      "the parent's stock is the sum of its variants",
    );

    // A listing with options cannot be bought without naming one.
    const noChoice = await startCartCheckout({
      userId: buyer.id,
      customerEmail: "vb@test.invalid",
      items: [{ productId: tee.id, quantity: 1 }],
    }).catch((error: unknown) => error);
    check(
      noChoice instanceof CartCheckoutError && noChoice.code === "VARIANT_REQUIRED",
      "a varianted listing refuses a line with no combination",
    );

    // Naming ANOTHER listing's variant must not resolve — this is the
    // security case, not hygiene: it would price one listing from another.
    const foreignHost = await makeProduct(other.id, {
      price: 100,
      optionNames: ["Size"],
      variants: [{ optionValues: ["S"], stock: 1 }],
    });
    const foreign = foreignHost.variants[0];
    if (!foreign) throw new Error("foreign variant fixture missing");

    const mismatched = await startCartCheckout({
      userId: buyer.id,
      customerEmail: "vb@test.invalid",
      items: [{ productId: tee.id, variantId: foreign.id, quantity: 1 }],
    }).catch((error: unknown) => error);
    check(
      mismatched instanceof CartCheckoutError && mismatched.code === "VARIANT_NOT_FOUND",
      "a variant belonging to another listing is refused",
    );

    // Two combinations of one listing are two lines on one order.
    const bought = await startCartCheckout({
      userId: buyer.id,
      customerEmail: "vb@test.invalid",
      items: [
        { productId: tee.id, variantId: m.id, quantity: 2 },
        { productId: tee.id, variantId: l.id, quantity: 1 },
      ],
    });
    await trackCheckout(bought.reference);

    check(bought.orders.length === 1, "both combinations land on one order");
    check(
      bought.amountMinor === 2 * 5_000 + 6_000,
      `the override is charged, not the listing price (got ${String(bought.amountMinor)})`,
    );
    check(
      bought.orders[0]?.items.some((item) =>
        item.title.includes("M"),
      ) === true,
      "the combination is folded into the title snapshot",
    );

    // Every unit is now held, so a second buyer gets nothing.
    const soldOut = await startCartCheckout({
      userId: other.id,
      customerEmail: "vo@test.invalid",
      items: [{ productId: tee.id, variantId: l.id, quantity: 1 }],
    }).catch((error: unknown) => error);
    check(
      soldOut instanceof CartCheckoutError && soldOut.code === "OUT_OF_STOCK",
      "a held combination is out of stock for the next buyer",
    );

    check((await totalLedgerSum()) === 0, "the ledger still sums to zero");
  })();

  console.log("\n12. The sweep reports cart holds alongside reservations");
  await (async () => {
    const result = await runSweeps(5);
    check(
      typeof result.cartHoldsReleased === "number",
      "runSweeps reports cartHoldsReleased",
    );
    check((await totalLedgerSum()) === 0, "the ledger still sums to zero");
  })();
} catch (suiteError) {
  // Counted as a failure rather than swallowed, so an abort cannot read as a
  // clean pass that simply stopped early.
  fail++;
  console.log("");
  console.log("  FAIL  suite aborted with an unhandled error:");
  console.log(suiteError);
} finally {
  // --- cleanup ----------------------------------------------------------
  // Ledger entries for a cart payment carry paymentId and orderId but NO
  // raffleId, so a raffle-scoped delete would miss every one of them.
  await prisma.ledgerEntry.deleteMany({
    where: {
      OR: [
        { paymentId: { in: made.payments } },
        { orderId: { in: made.orders } },
      ],
    },
  });
  await prisma.ledgerTransaction.deleteMany({
    where: {
      entries: { none: {} },
      type: { in: ["ITEM_PURCHASE", "PAYOUT_ACCRUAL"] },
    },
  });

  // Notification ids first, so the jobs they queued can be deleted by their
  // own dedupe keys. A `startsWith: "notification."` delete would reach every
  // queued send in the database, including real ones — that mistake destroyed
  // a live notification once already.
  const notifications = await prisma.notification.findMany({
    where: { entityId: { in: made.orders } },
    select: { id: true },
  });
  await prisma.job.deleteMany({
    where: {
      dedupeKey: { in: notifications.map((n) => `notification.send:${n.id}`) },
    },
  });
  await prisma.notification.deleteMany({
    where: { entityId: { in: made.orders } },
  });

  await prisma.payout.deleteMany({ where: { orderId: { in: made.orders } } });
  await prisma.dispute.deleteMany({ where: { orderId: { in: made.orders } } });
  // OrderItem cascades from Order.
  await prisma.order.deleteMany({ where: { id: { in: made.orders } } });
  await prisma.payment.deleteMany({ where: { id: { in: made.payments } } });
  await prisma.address.deleteMany({ where: { id: { in: made.addresses } } });
  await prisma.productImage.deleteMany({
    where: { productId: { in: made.products } },
  });
  await prisma.product.deleteMany({ where: { id: { in: made.products } } });
  await prisma.auditLog.deleteMany({
    where: { entityId: { in: [...made.orders, ...made.products] } },
  });
  await prisma.account.deleteMany({ where: { userId: { in: made.users } } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.webhookEvent.deleteMany({ where: { provider: "paystack" } });

  const leftovers = {
    users: await prisma.user.count({ where: { id: { in: made.users } } }),
    products: await prisma.product.count({ where: { id: { in: made.products } } }),
    orders: await prisma.order.count({ where: { id: { in: made.orders } } }),
    payments: await prisma.payment.count({ where: { id: { in: made.payments } } }),
  };
  console.log(`\ncleanup: ${JSON.stringify(leftovers)}`);
  console.log(`ledger still balanced after cleanup: ${(await totalLedgerSum()) === 0}`);

  server.close();
  stub.close();
  await prisma.$disconnect();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
