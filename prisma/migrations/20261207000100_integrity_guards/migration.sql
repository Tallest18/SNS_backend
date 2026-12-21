-- -----------------------------------------------------------------------------
-- Integrity guards that Prisma's schema language can't express.
-- These hold even if application code has a bug. Tested by src/db-constraints.test.ts
-- and src/modules/audit/audit.test.ts.
-- -----------------------------------------------------------------------------

-- -- Inventory: never oversell (Section 3) --
ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_quantities_nonnegative"
    CHECK ("capacity" >= 0 AND "quantitySold" >= 0 AND "quantityHeld" >= 0),
  ADD CONSTRAINT "TicketTier_no_oversell"
    CHECK ("quantitySold" + "quantityHeld" <= "capacity"),
  ADD CONSTRAINT "TicketTier_price_nonnegative"
    CHECK ("priceKobo" >= 0),
  ADD CONSTRAINT "TicketTier_order_limits"
    CHECK ("minPerOrder" >= 1 AND "maxPerOrder" >= "minPerOrder"),
  ADD CONSTRAINT "TicketTier_seats_positive"
    CHECK ("seatsPerUnit" >= 1),
  ADD CONSTRAINT "TicketTier_bundle_valid"
    CHECK (
      ("bundleBuyQty" IS NULL AND "bundlePayQty" IS NULL)
      OR ("bundlePayQty" >= 1 AND "bundleBuyQty" > "bundlePayQty")
    );

ALTER TABLE "Reservation"
  ADD CONSTRAINT "Reservation_quantity_positive" CHECK ("quantity" >= 1);

-- -- Money: integer kobo, never negative, NGN only --
ALTER TABLE "Order"
  ADD CONSTRAINT "Order_amounts_nonnegative"
    CHECK ("subtotalKobo" >= 0 AND "discountKobo" >= 0 AND "feeKobo" >= 0 AND "totalKobo" >= 0),
  ADD CONSTRAINT "Order_currency_ngn" CHECK ("currency" = 'NGN');

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_amounts_valid"
    CHECK (
      "quantity" >= 1 AND "unitPriceKobo" >= 0 AND "subtotalKobo" >= 0
      AND "bundleDiscountKobo" >= 0 AND "promoDiscountKobo" >= 0 AND "totalKobo" >= 0
    );

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_amount_nonnegative" CHECK ("amountKobo" >= 0),
  ADD CONSTRAINT "Payment_currency_ngn" CHECK ("currency" = 'NGN');

ALTER TABLE "Refund"
  ADD CONSTRAINT "Refund_amount_positive" CHECK ("amountKobo" > 0);

-- -- Promo codes --
ALTER TABLE "PromoCode"
  ADD CONSTRAINT "PromoCode_discount_valid"
    CHECK (
      ("discountType" = 'PERCENT' AND "percentOff" BETWEEN 1 AND 100 AND "amountOffKobo" IS NULL)
      OR ("discountType" = 'FIXED' AND "amountOffKobo" > 0 AND "percentOff" IS NULL)
    ),
  ADD CONSTRAINT "PromoCode_usage_within_limit"
    CHECK ("usedCount" >= 0 AND ("maxUses" IS NULL OR "usedCount" <= "maxUses"));

-- -- Tickets --
ALTER TABLE "Ticket"
  ADD CONSTRAINT "Ticket_token_version_positive" CHECK ("tokenVersion" >= 1),
  ADD CONSTRAINT "Ticket_checked_in_has_time"
    CHECK ("status" <> 'CHECKED_IN' OR "checkedInAt" IS NOT NULL);

-- -- Other invariants --
ALTER TABLE "Event"
  ADD CONSTRAINT "Event_min_age_valid" CHECK ("minAge" BETWEEN 0 AND 100),
  ADD CONSTRAINT "Event_limits_valid" CHECK ("maxTicketsPerBuyer" >= 1 AND "compTicketLimit" >= 0);

ALTER TABLE "Testimonial"
  ADD CONSTRAINT "Testimonial_rating_range" CHECK ("rating" BETWEEN 1 AND 5);

ALTER TABLE "LoyaltyAccount"
  ADD CONSTRAINT "LoyaltyAccount_balance_nonnegative"
    CHECK ("pointsBalance" >= 0 AND "lifetimePoints" >= 0);

ALTER TABLE "Promoter"
  ADD CONSTRAINT "Promoter_commission_range"
    CHECK ("commissionBps" IS NULL OR "commissionBps" BETWEEN 0 AND 10000);

ALTER TABLE "OtpChallenge"
  ADD CONSTRAINT "OtpChallenge_attempts_valid" CHECK ("attempts" >= 0 AND "attempts" <= "maxAttempts");

-- A contact must be reachable (phone or email) unless its data was deleted on request (NDPA).
ALTER TABLE "Contact"
  ADD CONSTRAINT "Contact_reachable"
    CHECK ("phone" IS NOT NULL OR "email" IS NOT NULL OR "anonymisedAt" IS NOT NULL);

-- -- Append-only audit log (Section 3A.5) --
-- Rows can be inserted, never changed or removed, not even with TRUNCATE.
-- (Test resets bypass this with session_replication_role, which needs a superuser; the production
-- app database user must NOT be a superuser: see SECURITY.md.)
CREATE OR REPLACE FUNCTION sns_audit_log_is_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "AuditLog_block_update_delete"
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION sns_audit_log_is_append_only();

CREATE TRIGGER "AuditLog_block_truncate"
  BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION sns_audit_log_is_append_only();
