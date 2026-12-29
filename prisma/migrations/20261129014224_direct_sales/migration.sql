-- Direct sales: a product can be bought outright, in a cart, instead of only
-- being raffled. Everything here is additive except two DROP NOT NULLs on
-- Order, so the live raffle, its order and its payout are untouched.

-- AlterEnum
ALTER TYPE "LedgerTransactionType" ADD VALUE 'ITEM_PURCHASE';

-- AlterEnum
ALTER TYPE "OrderStatus" ADD VALUE 'PENDING_PAYMENT';

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_productId_fkey";

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_raffleId_fkey";

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "paymentId" TEXT,
ADD COLUMN     "platformFeeBps" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reservationExpiresAt" TIMESTAMP(3),
ADD COLUMN     "subtotalMinor" INTEGER,
ALTER COLUMN "raffleId" DROP NOT NULL,
ALTER COLUMN "productId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "price" INTEGER,
ADD COLUMN     "stock" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "stockSold" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "titleSnapshot" TEXT NOT NULL,
    "unitPriceMinor" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "lineTotalMinor" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrderItem_orderId_idx" ON "OrderItem"("orderId");

-- CreateIndex
CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");

-- CreateIndex
CREATE INDEX "Order_status_reservationExpiresAt_idx" ON "Order"("status", "reservationExpiresAt");

-- AddForeignKey
--
-- RESTRICT, not the SET NULL that `migrate dev` generates for a now-optional
-- relation. These two columns became nullable to let a direct order exist
-- without a raffle, NOT to let a delete quietly detach an order from the
-- raffle or product it was actually for — that would turn a deletion into
-- silent corruption of a sale's history. Restored by hand; restore it again if
-- a later `migrate diff` tries to churn it back.
ALTER TABLE "Order" ADD CONSTRAINT "Order_raffleId_fkey" FOREIGN KEY ("raffleId") REFERENCES "Raffle"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===========================================================================
-- Hand-authored invariants. Prisma's schema language cannot express CHECK
-- constraints, so they live here, in the same style as the init migration.
-- ===========================================================================

-- Money and count sanity on a listing. `stock >= 0` rather than `> 0` so a
-- seller can set a listing to zero stock without deleting it.
ALTER TABLE "Product"
    ADD CONSTRAINT "Product_price_positive" CHECK ("price" IS NULL OR "price" > 0),
    ADD CONSTRAINT "Product_stock_nonnegative" CHECK ("stock" >= 0),
    ADD CONSTRAINT "Product_stockSold_in_range" CHECK ("stockSold" >= 0 AND "stockSold" <= "stock");

ALTER TABLE "Order"
    ADD CONSTRAINT "Order_subtotalMinor_positive" CHECK ("subtotalMinor" IS NULL OR "subtotalMinor" > 0),
    ADD CONSTRAINT "Order_platformFeeBps_in_range" CHECK ("platformFeeBps" >= 0 AND "platformFeeBps" <= 10000);

-- An order is exactly one of two kinds, and a half-built one of either is a
-- bug that would surface much later as a payout with no money behind it:
--
--   raffle order  — has the raffle it was drawn from and the product
--   direct order  — has the cart payment that funded it and its own subtotal
--
-- `releaseEscrow` branches on "raffleId IS NOT NULL" and reads subtotalMinor
-- in the other branch, so this is the constraint that makes that branch total.
ALTER TABLE "Order"
    ADD CONSTRAINT "Order_kind_wellformed" CHECK (
        ("raffleId" IS NOT NULL AND "productId" IS NOT NULL)
        OR ("paymentId" IS NOT NULL AND "subtotalMinor" IS NOT NULL)
    );

-- lineTotalMinor is stored rather than derived, so the DB keeps it honest.
-- Without this an order could claim a total its own lines do not add up to,
-- and the subtotal that funds the payout is built from these.
ALTER TABLE "OrderItem"
    ADD CONSTRAINT "OrderItem_quantity_positive" CHECK ("quantity" > 0),
    ADD CONSTRAINT "OrderItem_unitPriceMinor_positive" CHECK ("unitPriceMinor" > 0),
    ADD CONSTRAINT "OrderItem_lineTotal_consistent" CHECK ("lineTotalMinor" = "unitPriceMinor" * "quantity");
