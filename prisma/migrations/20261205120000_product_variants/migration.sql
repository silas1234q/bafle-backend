-- Product variants, listing kind, and category slugs.
--
-- A listing can now sell several combinations of its options ("Size 42 /
-- Colour White"), each with its own stock and an optional price override.
--
-- Everything here is ADDITIVE except the category backfill. No column is
-- dropped, nothing existing gains a NOT NULL, and no product has a variant
-- when this finishes. "Listings without variants keep behaving exactly as
-- before" is therefore a property of this file, not only of the code that
-- ships with it.
--
-- ONE-WAY after the first varianted sale. Dropping "OrderItem"."variantId"
-- would destroy which combination a buyer actually bought, and the title
-- snapshot is a display string, not a recoverable key.

-- CreateEnum
CREATE TYPE "ProductKind" AS ENUM ('DIRECT', 'RAFFLE');

-- AlterTable
--
-- Every existing row is DIRECT: `price` has been required on create since
-- direct sales shipped, so every listing that exists is sold outright.
ALTER TABLE "Product" ADD COLUMN "kind" "ProductKind" NOT NULL DEFAULT 'DIRECT';

-- AlterTable
--
-- NOT the bare TEXT[] that `migrate dev` emits. Prisma reads a NULL array as
-- [], so a nullable column looks fine from TypeScript — but cardinality(NULL)
-- is NULL, which would make "Product_optionNames_arity" below pass vacuously
-- on every pre-existing row. The explicit NOT NULL DEFAULT is what makes that
-- constraint mean something.
--
-- It is also the entire backfill: every existing Product gets '{}', which is
-- "no variants", which is today's behaviour. A constant DEFAULT on ADD COLUMN
-- is metadata-only in PG11+, so there is no table rewrite.
ALTER TABLE "Product"
    ADD COLUMN "optionNames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "ProductVariant" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "optionValues" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "priceMinor" INTEGER,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "stockSold" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "variantId" TEXT;

-- CreateIndex
CREATE INDEX "ProductVariant_productId_idx" ON "ProductVariant"("productId");

-- CreateIndex
--
-- Load-bearing, not housekeeping. `heldVariantUnits` groups OrderItem by
-- variantId and runs inside the checkout transaction WHILE HOLDING the
-- product row locks. Unindexed that is a sequential scan of every order line
-- ever written, under a lock, on the hot path.
CREATE INDEX "OrderItem_variantId_idx" ON "OrderItem"("variantId");

-- CreateIndex
--
-- Hand-written: Prisma cannot put a scalar list in `@@unique`, the same gap
-- that keeps "Raffle_one_live_per_product" in SQL. Two variants with the same
-- option values are two rows competing to be the same combination, and
-- whichever one checkout happened to pick would hold half the stock.
-- Restore it by hand if a later `migrate diff` tries to churn it away.
CREATE UNIQUE INDEX "ProductVariant_productId_optionValues_key"
    ON "ProductVariant" ("productId", "optionValues");

-- AddForeignKey
--
-- CASCADE from Product is safe because production never row-deletes a
-- product — `archiveProduct` sets ARCHIVED precisely because Raffle and Order
-- hold keys to it. The cascade is for the test suites, which do delete, and
-- they already delete orders before products so the RESTRICT below cannot
-- block it.
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
--
-- RESTRICT, not the SET NULL that `migrate dev` generates for a newly
-- optional relation. The same correction direct_sales made by hand on
-- Order.raffleId, for the same reason: this column is optional so a
-- variantless order line can exist, NOT so a delete can quietly detach an
-- order line from the combination it was for. Silent detachment corrupts the
-- record of what somebody bought; a refused delete is a visible problem.
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variantId_fkey"
    FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Category slugs.
--
-- `category` stays a String column, but it now holds a slug from a fixed list
-- (src/lib/categories.ts) instead of whatever the seller's browser submitted.
-- Until now the display string WAS the stored value and nothing validated it,
-- so `GET /products?category=` could never be relied on.
--
-- Anything unrecognised becomes 'other' rather than failing the migration: a
-- real listing is not worth losing to a mistyped category.
-- ---------------------------------------------------------------------------
UPDATE "Product" SET "category" = CASE lower(trim("category"))
    WHEN 'phones'               THEN 'phones'
    WHEN 'laptops & computers'  THEN 'computers'
    WHEN 'audio'                THEN 'audio'
    WHEN 'tvs & home'           THEN 'tv-home'
    WHEN 'appliances'           THEN 'appliances'
    WHEN 'fashion'              THEN 'fashion'
    WHEN 'gaming'               THEN 'gaming'
    WHEN 'vehicles'             THEN 'vehicles'
    ELSE 'other'
END;

-- ---------------------------------------------------------------------------
-- Hand-authored invariants. Prisma's schema language expresses none of these.
-- ---------------------------------------------------------------------------

-- Mirrors the Product trio added by direct_sales, for the same reasons.
-- `stock >= 0` and not `> 0`, so a seller can take one colour off the shelf
-- without deleting the variant and losing its sales history.
ALTER TABLE "ProductVariant"
    ADD CONSTRAINT "ProductVariant_priceMinor_positive" CHECK ("priceMinor" IS NULL OR "priceMinor" > 0),
    ADD CONSTRAINT "ProductVariant_stock_nonnegative"   CHECK ("stock" >= 0),
    ADD CONSTRAINT "ProductVariant_stockSold_in_range"  CHECK ("stockSold" >= 0 AND "stockSold" <= "stock");

-- One or two axes. Zero is "no variants"; three has no honest rendering in a
-- two-dimensional swatch grid, so it is refused rather than half-supported.
ALTER TABLE "Product"
    ADD CONSTRAINT "Product_optionNames_arity" CHECK (cardinality("optionNames") BETWEEN 0 AND 2);

-- "Product"."stock" and "stockSold" are the SUM of the product's variants.
-- That is an invariant and not a cache: the availability helpers in
-- services/cart.ts read the Product row, so a drifted sum means the shop
-- either advertising stock no variant can supply, or hiding stock that does.
--
-- Also checked here, because each spans two tables and a CHECK cannot:
--   - a product with variants declares axes, and one with axes has variants
--   - every variant carries exactly one value per declared axis
--
-- Deferred to COMMIT, the same mechanism as "LedgerEntry_balanced" in the
-- init migration and for the same reason: a transaction has to be able to
-- write the variants and correct the parent's totals in either order and be
-- judged as a whole. Without the deferral, "add a third colour" could not be
-- expressed as a nested write at all.
CREATE OR REPLACE FUNCTION "check_product_variant_rollup"() RETURNS TRIGGER AS $variants$
DECLARE
    pid           TEXT;
    axis_count    INTEGER;
    variant_count INTEGER;
    sum_stock     BIGINT;
    sum_sold      BIGINT;
    parent_stock  INTEGER;
    parent_sold   INTEGER;
    bad_arity     INTEGER;
BEGIN
    -- plpgsql only evaluates the branch it takes, so NEW."productId" is never
    -- touched for a Product-table event. The Product trigger below is INSERT
    -- OR UPDATE only, so NEW is always assigned on that side.
    IF TG_TABLE_NAME = 'ProductVariant' THEN
        pid := COALESCE(NEW."productId", OLD."productId");
    ELSE
        pid := NEW."id";
    END IF;

    SELECT cardinality("optionNames"), "stock", "stockSold"
      INTO axis_count, parent_stock, parent_sold
      FROM "Product"
     WHERE "id" = pid;

    -- Product deleted outright and its variants cascaded with it. Nothing
    -- left to reconcile — the same escape as check_ledger_balanced's
    -- entry_count = 0 branch.
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT COUNT(*), COALESCE(SUM("stock"), 0), COALESCE(SUM("stockSold"), 0)
      INTO variant_count, sum_stock, sum_sold
      FROM "ProductVariant"
     WHERE "productId" = pid;

    IF variant_count = 0 THEN
        -- No variants: the Product row IS the sellable unit, exactly as it
        -- was before this table existed, and its own CHECKs already govern
        -- it. The only extra rule is that it must not claim axes it cannot
        -- fill.
        IF axis_count <> 0 THEN
            RAISE EXCEPTION
                'Product % declares % option axis/axes but has no variants', pid, axis_count;
        END IF;
        RETURN NULL;
    END IF;

    IF axis_count = 0 THEN
        RAISE EXCEPTION
            'Product % has % variant(s) but declares no option axes', pid, variant_count;
    END IF;

    SELECT COUNT(*) INTO bad_arity
      FROM "ProductVariant"
     WHERE "productId" = pid
       AND cardinality("optionValues") <> axis_count;

    IF bad_arity > 0 THEN
        RAISE EXCEPTION
            'Product % has % variant(s) whose optionValues do not match its % axis/axes',
            pid, bad_arity, axis_count;
    END IF;

    IF sum_stock <> parent_stock OR sum_sold <> parent_sold THEN
        RAISE EXCEPTION
            'Product % totals (stock %, sold %) do not match its variants (stock %, sold %)',
            pid, parent_stock, parent_sold, sum_stock, sum_sold;
    END IF;

    RETURN NULL;
END;
$variants$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "ProductVariant_rollup"
    AFTER INSERT OR UPDATE OR DELETE ON "ProductVariant"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION "check_product_variant_rollup"();

-- No DELETE here: deleting a product cascades its variants, and the escape
-- above handles that from the child side. Omitting it also keeps NEW always
-- assigned, so NEW."id" needs no COALESCE.
CREATE CONSTRAINT TRIGGER "Product_variant_rollup"
    AFTER INSERT OR UPDATE OF "stock", "stockSold", "optionNames" ON "Product"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION "check_product_variant_rollup"();
