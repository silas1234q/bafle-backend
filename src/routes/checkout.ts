import { Router } from "express";
import { z } from "zod";

import { localUser, requireUser } from "../middleware/auth.js";
import { purchaseLimiter } from "../middleware/rateLimit.js";
import { CartCheckoutError, startCartCheckout } from "../services/cart.js";

export const checkoutRouter = Router();

/**
 * The cart body.
 *
 * Note what it still does NOT accept: a price, a title, a total, or the
 * option values. The cart lives in the buyer's browser, so everything in it
 * is attacker-controlled — the server re-reads every price from the Product
 * row under a lock and computes the amount itself. Same rule as
 * `POST /raffles/:id/tickets`, which takes a quantity and nothing else.
 *
 * `variantId` is an IDENTIFIER, not a value: the same class of input as
 * `productId`. The server resolves it, checks the variant actually belongs
 * to that product, and reads its price under the lock. A cart that could
 * name its own option values, or its own price, would be the cart deciding
 * what things cost.
 *
 * Deliberately not `.strict()`: Zod strips unknown keys, so a frontend that
 * deploys ahead of a backend and sends `variantId` to a server without
 * variants is silently fine rather than 400ing every cart.
 */
const checkoutSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.uuid(),
        variantId: z.uuid().nullish(),
        quantity: z.int().min(1).max(100),
      }),
    )
    .min(1)
    .max(20),
});

/** Exhaustive, so a new error code is a compile error rather than a 500. */
const CHECKOUT_STATUS: Record<CartCheckoutError["code"], number> = {
  EMPTY_CART: 400,
  INVALID_QUANTITY: 400,
  PRODUCT_NOT_FOUND: 404,
  PRODUCT_NOT_FOR_SALE: 409,
  VARIANT_REQUIRED: 400,
  VARIANT_NOT_FOUND: 404,
  OUT_OF_STOCK: 409,
  SELLER_CANNOT_BUY: 403,
  CHECKOUT_FAILED: 502,
  PAYMENT_NOT_FOUND: 404,
};

/**
 * Holds the stock for a cart and hands back the provider's checkout URL.
 *
 * `requireUser` before `purchaseLimiter`, deliberately: the limiter then keys
 * on the signed-in user rather than on an IP, which in Ghana is routinely
 * shared by a whole network.
 *
 * Nothing is bought here. The orders exist but are PENDING_PAYMENT and expire
 * in fifteen minutes; only a confirmed payment turns them into real orders.
 */
checkoutRouter.post("/", requireUser, purchaseLimiter, async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid cart",
      issues: z.treeifyError(parsed.error),
    });
    return;
  }

  const user = localUser(req);

  try {
    const result = await startCartCheckout({
      userId: user.id,
      customerEmail: user.email,
      items: parsed.data.items,
    });

    res.status(201).json(result);
  } catch (error) {
    if (error instanceof CartCheckoutError) {
      res.status(CHECKOUT_STATUS[error.code]).json({
        error: error.message,
        code: error.code,
        // Lets the cart page highlight the row that caused it rather than
        // showing a banner about an item the buyer has to go and find.
        ...(error.productId ? { productId: error.productId } : {}),
        ...(error.variantId ? { variantId: error.variantId } : {}),
        ...(error.available !== undefined ? { available: error.available } : {}),
      });
      return;
    }
    throw error;
  }
});
