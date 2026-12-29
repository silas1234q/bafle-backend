import { Router } from "express";
import { z } from "zod";

import { isOwnCloudinaryUrl } from "../images/cloudinary.js";
import { param } from "../lib/http.js";
import { CATEGORIES, CATEGORY_SLUGS } from "../lib/categories.js";
import { availabilityByVariant } from "../services/variants.js";
import { newReference } from "../lib/reference.js";
import { localUser, requireRole, requireUser } from "../middleware/auth.js";
import { contentLimiter } from "../middleware/rateLimit.js";
import { prisma } from "../lib/prisma.js";
import { availabilityByProduct, SETTLED_ORDER_STATES } from "../services/cart.js";
import {
  archiveProduct,
  ProductMutationError,
  updateProduct,
} from "../services/products.js";

export const productsRouter = Router();

/** Max combinations one listing may define. A bound, not a business rule. */
const MAX_VARIANTS = 50;

const variantSchema = z.object({
  optionValues: z.array(z.string().trim().min(1).max(60)).min(1).max(2),
  /** Pesewas. Null or absent inherits the listing price. */
  priceMinor: z.int().positive().max(2_147_483_647).nullish(),
  /** Zero is legal: taking one colour off the shelf must not delete it. */
  stock: z.int().min(0).max(10_000),
});

/**
 * The listing fields, with no cross-field rules attached.
 *
 * Separate from `createProductSchema` because Zod refuses `.partial()` on a
 * schema that carries a refinement — and `updateProductSchema` below is this
 * object partialled. Attaching the superRefine directly to it throws at
 * module load, which takes the whole API down rather than failing one route.
 */
const productFields = z
  .object({
    title: z.string().trim().min(3).max(140),
    description: z.string().trim().min(10).max(5_000),
    /**
     * A slug from lib/categories.ts, not free text. It used to be
     * `z.string().min(2).max(60)`, which meant `GET /products?category=`
     * filtered on whatever the browser happened to submit.
     */
    category: z.enum(CATEGORY_SLUGS),
    condition: z.enum(["NEW", "REFURBISHED", "USED"]).default("NEW"),
    /**
     * Direct sale or raffle, and exclusive. A RAFFLE listing carries no price
     * and no stock; the raffle itself is created against it afterwards.
     */
    kind: z.enum(["DIRECT", "RAFFLE"]).default("DIRECT"),
    /**
     * Pesewas. Required for DIRECT, refused for RAFFLE — see the superRefine.
     * Optional here rather than in the branch because `updateProductSchema`
     * is this schema partialled, and a discriminated union does not partial.
     */
    price: z.int().positive().max(2_147_483_647).optional(),
    retailValue: z.int().positive().max(2_147_483_647).optional(),
    /** Units offered. Ignored when variants carry their own. */
    stock: z.int().min(0).max(10_000).optional(),
    optionNames: z.array(z.string().trim().min(1).max(40)).max(2).optional(),
    variants: z.array(variantSchema).max(MAX_VARIANTS).optional(),
    images: z
      .array(
        z.object({
          // Not just "a valid URL". An arbitrary host here would let a seller
          // point a listing at a tracking pixel that deanonymises viewers, or
          // swap the image for something else after moderation approved it.
          url: z
            .url()
            .refine(isOwnCloudinaryUrl, "Image URLs must be uploads in our own Cloudinary account"),
          alt: z.string().trim().max(200).optional(),
        }),
      )
      .max(10)
      .default([]),
  });

/**
 * Everything the rollup trigger would otherwise reject as a 500 at COMMIT.
 * Catching it at the edge turns each one into a message naming the field.
 */
const crossFieldRules = (
  body: {
    kind?: "DIRECT" | "RAFFLE";
    price?: number | undefined;
    retailValue?: number | undefined;
    optionNames?: string[] | undefined;
    variants?: Array<{ optionValues: string[] }> | undefined;
  },
  ctx: z.RefinementCtx,
) => {
    const axes = body.optionNames ?? [];
    const variants = body.variants ?? [];

    if (body.kind === "RAFFLE") {
      if (body.price !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["price"],
          message: "A raffle listing has no outright price",
        });
      }
      if (variants.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["variants"],
          // One winner receives one item, so which combination they get would
          // be undecidable.
          message: "A raffle listing cannot have options",
        });
      }
      if (body.retailValue === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["retailValue"],
          message: "A raffle listing needs the item's value, for the pricing floor",
        });
      }
    } else if (body.price === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["price"],
        message: "A listing for sale needs a price",
      });
    }

    if (axes.length === 0 && variants.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["optionNames"],
        message: "Name the options before listing their combinations",
      });
    }
    if (axes.length > 0 && variants.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["variants"],
        message: "Add at least one combination, or remove the options",
      });
    }

    const seen = new Set<string>();
    for (const [index, variant] of variants.entries()) {
      if (variant.optionValues.length !== axes.length) {
        ctx.addIssue({
          code: "custom",
          path: ["variants", index, "optionValues"],
          message: `Give one value for each of the ${axes.length} options`,
        });
      }
      const key = variant.optionValues.join("\u0000");
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["variants", index, "optionValues"],
          message: "That combination is listed twice",
        });
      }
      seen.add(key);
    }
};

const createProductSchema = productFields.superRefine(crossFieldRules);

/** Public listing shape. Never exposes moderation notes or reviewer ids. */
const publicProductFields = {
  id: true,
  sellerId: true,
  title: true,
  slug: true,
  description: true,
  category: true,
  condition: true,
  kind: true,
  optionNames: true,
  retailValue: true,
  price: true,
  stock: true,
  stockSold: true,
  status: true,
  createdAt: true,
  // Ordered, because position 0 is the seller's chosen cover and every card in
  // the UI shows images[0]. Unordered, Postgres is free to hand back any row
  // first and the cover silently becomes whichever photo it felt like.
  images: {
    select: { url: true, alt: true, position: true },
    orderBy: { position: "asc" },
  },
  // Ordered for the same reason the images are: unordered, Postgres is free
  // to hand swatches back in any order and the grid reshuffles between
  // renders. On `position` and not `createdAt` because a nested createMany
  // gives every row the same timestamp.
  variants: {
    select: {
      id: true,
      optionValues: true,
      priceMinor: true,
      stock: true,
      stockSold: true,
      position: true,
    },
    orderBy: { position: "asc" },
  },
  seller: { select: { username: true } },
} as const;

function toSlug(title: string): string {
  const stem = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  // Suffixed rather than deduplicated: two sellers listing "iPhone 13" is
  // normal, and a retry loop on slug collisions is wasted work.
  //
  // The prefix must be 2-8 lowercase letters — `newReference` throws
  // otherwise, and "p" did, which made every POST /products a 500.
  return `${stem || "item"}-${newReference("prod").split("-")[1]?.slice(0, 8) ?? "x"}`;
}

/**
 * Resolves each variant's live availability and its effective price.
 *
 * Done here rather than in the client so nothing downstream has to know that
 * `priceMinor` is an override — a caller reading `variants[].priceMinor`
 * always gets the real number.
 */
async function withVariantAvailability<
  T extends {
    price: number | null;
    variants: Array<{
      id: string;
      stock: number;
      stockSold: number;
      priceMinor: number | null;
    }>;
  },
>(product: T) {
  const available = await availabilityByVariant(product.variants);

  return {
    ...product,
    variants: product.variants.map((variant) => ({
      ...variant,
      priceMinor: variant.priceMinor ?? product.price,
      available: available.get(variant.id) ?? 0,
    })),
  };
}

/**
 * The categories a listing may be filed under.
 *
 * Public and unauthenticated: the shop's filter needs this as much as the
 * seller's form does, and one source beats the frontend keeping a copy in
 * step by hand.
 *
 * MUST stay above `/:id`, for the same reason `/mine` does — Express would
 * otherwise match "categories" as a product id.
 */
productsRouter.get("/categories", (_req, res) => {
  res.json({ categories: CATEGORIES });
});

/**
 * The shop.
 *
 * Only ACTIVE listings with a price, and by default only ones a shopper can
 * actually buy. A sold-out card on a shelf reads as stock somebody can have,
 * and finding out otherwise on the next tap is worse than never showing it —
 * the same reasoning that keeps closed raffles off the catalogue.
 *
 * `includeSoldOut=true` exists for a seller looking at their own listing.
 */
productsRouter.get("/", async (req, res) => {
  const category = typeof req.query.category === "string" ? req.query.category : undefined;
  const includeSoldOut = req.query.includeSoldOut === "true";

  const products = await prisma.product.findMany({
    where: {
      status: "ACTIVE",
      // A listing with no price is raffle-only and has no "buy" to offer.
      price: { not: null },
      ...(category ? { category } : {}),
    },
    select: publicProductFields,
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  const available = await availabilityByProduct(products);

  const withAvailability = products.map((product) => ({
    ...product,
    available: available.get(product.id) ?? 0,
  }));

  res.json(
    includeSoldOut
      ? withAvailability
      : withAvailability.filter((product) => product.available > 0),
  );
});

/**
 * The seller's own listings, in every status.
 *
 * `GET /` only ever returns ACTIVE products, so without this a seller cannot
 * see the draft they just created or find out why one was rejected. Unlike the
 * public projection this includes `moderationNotes` — the rejection reason is
 * precisely what the seller needs — and the latest raffle, so the UI can tell
 * "ready to raffle" from "already running" from "sold and done with".
 *
 * MUST stay above `/:id`, or Express matches "mine" as a product id.
 */
productsRouter.get("/mine", requireUser, async (req, res) => {
  const user = localUser(req);

  const products = await prisma.product.findMany({
    // ARCHIVED is excluded: the point of archiving is that the listing leaves
    // the seller's list. The row stays for the raffles and orders that
    // reference it, but nothing here should resurrect it.
    where: { sellerId: user.id, status: { not: "ARCHIVED" } },
    select: {
      ...publicProductFields,
      moderationNotes: true,
      reviewedAt: true,
      // Every raffle this product has had, newest first — not just the
      // unfinished one, and not just the newest.
      //
      // Both halves are load-bearing for the seller's controls, and the real
      // case that forced it is a product with a COMPLETED sale *and* a fresh
      // OPEN raffle (the item sold, the seller listed another one). The newest
      // raffle drives the progress meter and the prompts; the finished ones
      // decide whether money has ever been in, which is what the edit freeze
      // turns on. With only the newest, the page offers an Edit the API then
      // refuses — and with only the unfinished one, as before, it offered a
      // Delete the API refused.
      //
      // The partial unique index allows at most one unfinished raffle, so the
      // newest is the live one whenever one is live.
      raffles: {
        select: {
          id: true,
          status: true,
          ticketPrice: true,
          totalTickets: true,
          ticketsSold: true,
          closesAt: true,
        },
        orderBy: { createdAt: "desc" },
        // A bound, because this is a nested list inside a list of 100. Ten
        // relistings is already far more than any real product has, and the
        // only cost of truncation is a stale button: the service re-checks
        // every raffle and refuses with a message that says why.
        take: 10,
      },
      // Direct-sale orders that still owe somebody a delivery or a refund.
      // `/sell` derives its Delete freeze from this count rather than
      // guessing: `assertWithdrawable` refuses on exactly this condition, and
      // a page that offers a button the API then refuses is worse than one
      // that explains why it cannot.
      _count: {
        select: {
          orderItems: {
            where: { order: { status: { notIn: [...SETTLED_ORDER_STATES] } } },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  const available = await availabilityByProduct(products);

  res.json(
    await Promise.all(
      products.map(async ({ _count, ...product }) => ({
        ...(await withVariantAvailability(product)),
        available: available.get(product.id) ?? 0,
        unsettledOrders: _count.orderItems,
      })),
    ),
  );
});

/**
 * One listing, by id OR by slug.
 *
 * Both, because the public product URL is `/products/<slug>` — a readable,
 * shareable link — while everything internal holds ids. Two lookups rather
 * than a route per key, so a link built either way resolves.
 */
productsRouter.get("/:id", async (req, res) => {
  const key = param(req, "id");

  const product =
    (await prisma.product.findUnique({
      where: { id: key },
      select: publicProductFields,
    })) ??
    (await prisma.product.findUnique({
      where: { slug: key },
      select: publicProductFields,
    }));

  if (!product) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  const available = await availabilityByProduct([product]);

  res.json({
    ...(await withVariantAvailability(product)),
    available: available.get(product.id) ?? 0,
  });
});

productsRouter.post("/", requireUser, contentLimiter, async (req, res) => {
  const parsed = createProductSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid product", issues: z.treeifyError(parsed.error) });
    return;
  }

  const user = localUser(req);
  const input = parsed.data;

  const variants = input.variants ?? [];
  const optionNames = input.optionNames ?? [];

  // With variants the parent's stock is their SUM, and that is an invariant
  // the database enforces at COMMIT (ProductVariant_rollup). Writing the
  // parent and its variants as ONE nested create is what lets the trigger see
  // a consistent picture — two separate top-level calls would be two
  // transactions, and the first would be rejected for declaring axes with no
  // variants yet.
  const stock =
    variants.length > 0
      ? variants.reduce((sum, variant) => sum + variant.stock, 0)
      : (input.stock ?? 1);

  const product = await prisma.product.create({
    data: {
      sellerId: user.id,
      title: input.title,
      slug: toSlug(input.title),
      description: input.description,
      category: input.category,
      condition: input.condition,
      kind: input.kind,
      // Null for a raffle listing, which is also what keeps it out of
      // `GET /products` — that filters on `price: { not: null }`.
      price: input.price ?? null,
      stock: input.kind === "RAFFLE" ? 1 : stock,
      optionNames,
      // Defaulted from the price when the seller was not asked separately.
      // Keeps the non-null column satisfied without putting a second money
      // field in front of them; see the schema note on this field.
      // A raffle listing has no price, so the schema requires it instead.
      retailValue: input.retailValue ?? input.price ?? 0,
      status: "DRAFT",
      images: {
        create: input.images.map((image, index) => ({
          url: image.url,
          alt: image.alt ?? null,
          position: index,
        })),
      },
      variants: {
        create: variants.map((variant, index) => ({
          optionValues: variant.optionValues,
          position: index,
          priceMinor: variant.priceMinor ?? null,
          stock: variant.stock,
        })),
      },
    },
    select: publicProductFields,
  });

  res.status(201).json(product);
});

/**
 * Seller publishes their own listing. No review step.
 *
 * This used to move the product to PENDING_REVIEW and wait for a moderator.
 * That gate was removed deliberately: a seller publishes straight to ACTIVE
 * and can open a raffle immediately.
 *
 * What that costs, so it is not rediscovered the hard way: nothing now
 * verifies a listing before it sells tickets. A fabricated item can take real
 * money from real buyers, and the only remedy is after the fact — the
 * `/moderate` route below, which is now a takedown tool rather than a gate.
 */
productsRouter.post("/:id/publish", requireUser, async (req, res) => {
  const user = localUser(req);

  const product = await prisma.product.findUnique({
    where: { id: param(req, "id") },
    select: { id: true, sellerId: true, status: true },
  });

  if (!product || product.sellerId !== user.id) {
    // Same response whether it is missing or someone else's, so this cannot
    // be used to enumerate other sellers' drafts.
    res.status(404).json({ error: "Product not found" });
    return;
  }

  if (product.status !== "DRAFT" && product.status !== "REJECTED") {
    res.status(409).json({ error: `Cannot publish a product that is ${product.status}` });
    return;
  }

  const updated = await prisma.product.update({
    where: { id: product.id },
    data: { status: "ACTIVE" },
    select: publicProductFields,
  });

  res.json(updated);
});

/**
 * Every field optional — this is a PATCH, and the seller's form may only have
 * touched the title. `images`, when present, replaces the whole gallery.
 */
const updateProductSchema = productFields
  .partial()
  .superRefine((body, ctx) => {
    // Only the rules that still make sense for a partial body. `kind` is
    // absent on an edit (a listing cannot change kind), so the
    // price-required branch would fire on every PATCH.
    if (body.optionNames !== undefined || body.variants !== undefined) {
      crossFieldRules({ kind: "DIRECT", ...body }, ctx);
    }
  })
  .refine(
  (body) => Object.keys(body).length > 0,
  "Nothing to update",
);

const MUTATION_STATUS: Record<ProductMutationError["code"], number> = {
  NOT_FOUND: 404,
  TICKETS_SOLD: 409,
  SALE_IN_PROGRESS: 409,
  CHECKOUT_IN_PROGRESS: 409,
  BREAKS_PRICING_FLOOR: 409,
  STOCK_BELOW_SOLD: 409,
  STOCK_IS_DERIVED: 409,
  HAS_SALES_WITHOUT_VARIANTS: 409,
  VARIANT_IN_USE: 409,
};

/**
 * Resolves a product the caller owns.
 *
 * Returns 404 for both "no such product" and "someone else's product", the
 * same as `/publish` — distinguishing them would let anyone enumerate other
 * sellers' listing ids.
 */
async function findOwnProduct(
  productId: string,
  userId: string,
): Promise<{ id: string } | null> {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, sellerId: true },
  });

  if (!product || product.sellerId !== userId) return null;
  return { id: product.id };
}

/**
 * Seller edits their own listing.
 *
 * Refused outright once a ticket has been paid for — see `services/products.ts`
 * for why: the listing is what buyers paid against.
 */
productsRouter.patch("/:id", requireUser, contentLimiter, async (req, res) => {
  const parsed = updateProductSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid product", issues: z.treeifyError(parsed.error) });
    return;
  }

  const user = localUser(req);
  const owned = await findOwnProduct(param(req, "id"), user.id);
  if (!owned) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  try {
    await updateProduct(owned.id, parsed.data);
  } catch (error) {
    if (error instanceof ProductMutationError) {
      res.status(MUTATION_STATUS[error.code]).json({
        error: error.message,
        code: error.code,
      });
      return;
    }
    throw error;
  }

  const updated = await prisma.product.findUniqueOrThrow({
    where: { id: owned.id },
    select: publicProductFields,
  });

  res.json(updated);
});

/**
 * Seller withdraws their own listing.
 *
 * A soft archive, not a row delete — Raffle and Order reference Product, so a
 * completed sale's history has to survive. Any raffle that nobody has paid
 * into is cancelled along with it, because `GET /raffles` filters on raffle
 * status alone and would otherwise keep selling tickets for this listing.
 *
 * Refused with SALE_IN_PROGRESS while paid tickets are outstanding, but
 * allowed once the sale has finished — see `services/products.ts` for why that
 * is narrower than the edit freeze.
 */
productsRouter.delete("/:id", requireUser, async (req, res) => {
  const user = localUser(req);
  const owned = await findOwnProduct(param(req, "id"), user.id);
  if (!owned) {
    res.status(404).json({ error: "Product not found" });
    return;
  }

  try {
    const result = await archiveProduct(owned.id, user.id);
    res.json({ id: owned.id, status: "ARCHIVED", ...result });
  } catch (error) {
    if (error instanceof ProductMutationError) {
      res.status(MUTATION_STATUS[error.code]).json({
        error: error.message,
        code: error.code,
      });
      return;
    }
    throw error;
  }
});

const moderationSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  notes: z.string().trim().max(1_000).optional(),
});

/**
 * Moderator takedown / reinstatement.
 *
 * No longer a gate — sellers publish themselves (see `/publish` above), so
 * this runs *after* a listing is already live and possibly already selling
 * tickets. "reject" pulls it from the public catalogue; it does not touch any
 * raffle already open against the product, which has to be cancelled and
 * refunded separately.
 */
productsRouter.post(
  "/:id/moderate",
  requireUser,
  requireRole("ADMIN", "MODERATOR"),
  async (req, res) => {
    const parsed = moderationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid decision", issues: z.treeifyError(parsed.error) });
      return;
    }

    const reviewer = localUser(req);
    const product = await prisma.product.findUnique({
      where: { id: param(req, "id") },
      select: { id: true, status: true },
    });

    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }

    const updated = await prisma.product.update({
      where: { id: product.id },
      data: {
        status: parsed.data.decision === "approve" ? "ACTIVE" : "REJECTED",
        moderationNotes: parsed.data.notes ?? null,
        reviewedByUserId: reviewer.id,
        reviewedAt: new Date(),
      },
      select: publicProductFields,
    });

    await prisma.auditLog.create({
      data: {
        actorUserId: reviewer.id,
        action: `product.${parsed.data.decision}`,
        entityType: "Product",
        entityId: product.id,
        metadata: { from: product.status, to: updated.status },
      },
    });

    res.json(updated);
  },
);
