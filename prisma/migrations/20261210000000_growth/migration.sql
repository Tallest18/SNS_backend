-- Phase 5 (growth): one site-wide referral code per person, the leaderboard opt-in, per-party
-- referral reward rules, and indexes for promoter / promo-code stats.

-- ReferralCode: owner key (one site-wide code per contact or promoter) + leaderboard opt-in.
ALTER TABLE "ReferralCode"
  ADD COLUMN "ownerKey" TEXT,
  ADD COLUMN "leaderboardOptIn" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "leaderboardName" TEXT;

-- Existing site-wide codes: the oldest one per owner becomes that owner's code.
UPDATE "ReferralCode" rc
   SET "ownerKey" = 'promoter:' || rc."promoterId"
 WHERE rc."ownerType" = 'PROMOTER'
   AND rc."eventId" IS NULL
   AND rc."promoterId" IS NOT NULL
   AND rc."id" = (
     SELECT r2."id" FROM "ReferralCode" r2
      WHERE r2."ownerType" = 'PROMOTER' AND r2."eventId" IS NULL AND r2."promoterId" = rc."promoterId"
      ORDER BY r2."createdAt", r2."id" LIMIT 1);

UPDATE "ReferralCode" rc
   SET "ownerKey" = 'contact:' || rc."contactId"
 WHERE rc."ownerType" = 'CONTACT'
   AND rc."eventId" IS NULL
   AND rc."contactId" IS NOT NULL
   AND rc."id" = (
     SELECT r2."id" FROM "ReferralCode" r2
      WHERE r2."ownerType" = 'CONTACT' AND r2."eventId" IS NULL AND r2."contactId" = rc."contactId"
      ORDER BY r2."createdAt", r2."id" LIMIT 1);

CREATE UNIQUE INDEX "ReferralCode_ownerKey_key" ON "ReferralCode"("ownerKey");

-- Event: referral reward rule for this party (null = the site-wide rule in Setting "referral").
ALTER TABLE "Event" ADD COLUMN "referralRule" JSONB;

-- Leaderboard and reward counts per party.
CREATE INDEX "ReferralAttribution_eventId_status_idx" ON "ReferralAttribution"("eventId", "status");

-- Promoter dashboard and promo-code stats.
CREATE INDEX "Order_referralCodeId_idx" ON "Order"("referralCodeId");
CREATE INDEX "Order_promoCodeId_idx" ON "Order"("promoCodeId");
