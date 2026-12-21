-- Phase 7 (recognition): member prices and early access, gallery uploads, public testimonials.

-- Member discount, kept apart from bundle and promo discounts so the accounts add up.
ALTER TABLE "Order" ADD COLUMN "memberDiscountKobo" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Order"
  ADD CONSTRAINT "Order_member_discount_valid"
    CHECK ("memberDiscountKobo" >= 0 AND "memberDiscountKobo" <= "discountKobo");
ALTER TABLE "OrderItem" ADD COLUMN "memberDiscountKobo" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_member_discount_valid" CHECK ("memberDiscountKobo" >= 0);

-- Early access: the loyalty tier a ticket type opens early for. A value that points nowhere is dropped.
UPDATE "TicketTier" t SET "earlyAccessTierId" = NULL, "earlyAccessHours" = NULL
 WHERE t."earlyAccessTierId" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "LoyaltyTier" l WHERE l."id" = t."earlyAccessTierId");
UPDATE "TicketTier" SET "earlyAccessHours" = NULL
 WHERE "earlyAccessHours" IS NOT NULL AND "earlyAccessHours" NOT BETWEEN 1 AND 336;
ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_earlyAccessTierId_fkey" FOREIGN KEY ("earlyAccessTierId")
    REFERENCES "LoyaltyTier"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "TicketTier_early_access_hours_valid"
    CHECK ("earlyAccessHours" IS NULL OR "earlyAccessHours" BETWEEN 1 AND 336);

-- Loyalty tiers: sane thresholds, and a member discount of at most 50%.
ALTER TABLE "LoyaltyTier"
  ADD CONSTRAINT "LoyaltyTier_min_points_nonnegative" CHECK ("minPoints" >= 0),
  ADD CONSTRAINT "LoyaltyTier_discount_range"
    CHECK ("discountBps" IS NULL OR "discountBps" BETWEEN 0 AND 5000);
CREATE INDEX "LoyaltyTier_minPoints_idx" ON "LoyaltyTier"("minPoints");
-- Refunds look up the points an order earned.
CREATE INDEX "PointsTransaction_orderId_idx" ON "PointsTransaction"("orderId");

-- The same uploaded image can't be added to an album twice (a retried "save").
CREATE UNIQUE INDEX "Photo_albumId_publicId_key" ON "Photo"("albumId", "publicId");
DROP INDEX "PhotoRemovalRequest_status_idx";
CREATE INDEX "PhotoRemovalRequest_status_createdAt_idx" ON "PhotoRemovalRequest"("status", "createdAt");
CREATE INDEX "PhotoRemovalRequest_photoId_idx" ON "PhotoRemovalRequest"("photoId");

-- Testimonials need the guest's permission before they can go on the website. Nobody was asked
-- before now, so anything already approved goes back to the review list.
ALTER TABLE "Testimonial" ADD COLUMN "allowPublic" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Testimonial" SET "status" = 'PENDING', "approvedAt" = NULL, "approvedById" = NULL
 WHERE "status" = 'APPROVED';
ALTER TABLE "Testimonial"
  ADD CONSTRAINT "Testimonial_public_needs_permission" CHECK ("status" <> 'APPROVED' OR "allowPublic");

-- An enquiry nobody can answer is useless.
ALTER TABLE "PartnerEnquiry"
  ADD CONSTRAINT "PartnerEnquiry_reachable" CHECK ("email" IS NOT NULL OR "phone" IS NOT NULL);
