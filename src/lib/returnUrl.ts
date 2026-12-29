import { env } from "../env.js";

/**
 * Where the provider sends the buyer back, with our reference already on it.
 *
 * Appended by us rather than relied on from the provider, because they differ:
 * Paystack adds `?reference=` (and sometimes `trxref=`), Moolre documents no
 * appended parameters at all for a hosted link's `redirect`. Without the
 * reference the return page has nothing to look up — it cannot confirm the
 * payment and it cannot release the hold, so a buyer who cancels keeps their
 * numbers or their stock off the shelf for the full window.
 *
 * Harmless where the provider also appends its own: the page reads the first
 * `reference` it finds, and both carry the same value.
 *
 * Shared by both checkouts — tickets and carts — rather than duplicated, so
 * the two cannot drift on how the reference reaches /paid.
 */
export function buyerReturnUrl(reference: string): string | undefined {
  const base = env.PAYMENT_RETURN_URL;
  if (!base) return undefined;

  try {
    const url = new URL(base);
    url.searchParams.set("reference", reference);
    return url.toString();
  } catch {
    // A malformed return URL must not take the whole purchase down; the
    // provider simply gets none and the buyer verifies from their own
    // orders or tickets instead.
    return undefined;
  }
}
