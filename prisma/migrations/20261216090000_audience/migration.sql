-- Phase 6 (audience): current consent per channel on the contact, broadcast targets and claims,
-- and once-only markers for automated messages.

-- Contact: current marketing consent, for segments. Kept in step by the trigger below.
ALTER TABLE "Contact"
  ADD COLUMN "marketingWhatsapp" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "marketingEmail" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "marketingSms" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Contact_lastAttendedAt_idx" ON "Contact"("lastAttendedAt");

-- Whoever writes a ConsentRecord (checkout, waitlist, import, STOP reply, unsubscribe link...), the
-- newest row per channel is what counts. Doing this in the database means no code path can forget it.
CREATE OR REPLACE FUNCTION sns_sync_marketing_consent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "ConsentRecord" c
     WHERE c."contactId" = NEW."contactId" AND c."channel" = NEW."channel"
       AND c."createdAt" > NEW."createdAt"
  ) THEN
    RETURN NULL;
  END IF;
  UPDATE "Contact"
     SET "marketingWhatsapp" = CASE WHEN NEW."channel" = 'WHATSAPP' THEN NEW."granted" ELSE "marketingWhatsapp" END,
         "marketingEmail"    = CASE WHEN NEW."channel" = 'EMAIL'    THEN NEW."granted" ELSE "marketingEmail" END,
         "marketingSms"      = CASE WHEN NEW."channel" = 'SMS'      THEN NEW."granted" ELSE "marketingSms" END
   WHERE "id" = NEW."contactId";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "ConsentRecord_sync_contact"
  AFTER INSERT ON "ConsentRecord"
  FOR EACH ROW EXECUTE FUNCTION sns_sync_marketing_consent();

-- Existing contacts: copy the newest record per channel.
UPDATE "Contact" ct
   SET "marketingWhatsapp" = COALESCE((SELECT cr."granted" FROM "ConsentRecord" cr
         WHERE cr."contactId" = ct."id" AND cr."channel" = 'WHATSAPP' ORDER BY cr."createdAt" DESC LIMIT 1), false),
       "marketingEmail" = COALESCE((SELECT cr."granted" FROM "ConsentRecord" cr
         WHERE cr."contactId" = ct."id" AND cr."channel" = 'EMAIL' ORDER BY cr."createdAt" DESC LIMIT 1), false),
       "marketingSms" = COALESCE((SELECT cr."granted" FROM "ConsentRecord" cr
         WHERE cr."contactId" = ct."id" AND cr."channel" = 'SMS' ORDER BY cr."createdAt" DESC LIMIT 1), false);

-- When each person last came to a party (kept up to date by the check-in job from now on).
UPDATE "Contact" ct
   SET "lastAttendedAt" = t."last"
  FROM (SELECT "holderContactId" AS "id", MAX("checkedInAt") AS "last" FROM "Ticket"
         WHERE "status" = 'CHECKED_IN' AND "holderContactId" IS NOT NULL GROUP BY "holderContactId") t
 WHERE ct."id" = t."id" AND t."last" IS NOT NULL
   AND (ct."lastAttendedAt" IS NULL OR ct."lastAttendedAt" < t."last");

-- Data deletion requests: the admin works through the open ones.
CREATE INDEX "DataDeletionRequest_status_createdAt_idx" ON "DataDeletionRequest"("status", "createdAt");
CREATE INDEX "DataDeletionRequest_contactId_idx" ON "DataDeletionRequest"("contactId");

-- Broadcast: the party it is about, and the page its link opens (a path on our own site).
ALTER TABLE "Broadcast"
  ADD COLUMN "eventId" TEXT,
  ADD COLUMN "linkPath" TEXT;
ALTER TABLE "Broadcast"
  ADD CONSTRAINT "Broadcast_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  -- "/e/party" is fine; "//evil.com", "https://evil.com" and "/\evil.com" are not.
  ADD CONSTRAINT "Broadcast_link_is_own_path" CHECK ("linkPath" IS NULL OR "linkPath" ~ '^/($|[^/\\])');

-- MessageLog: one message per person, per channel, per broadcast, claimed before it is sent.
ALTER TABLE "MessageLog" ADD COLUMN "claimedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "MessageLog_broadcastId_contactId_channel_key"
  ON "MessageLog"("broadcastId", "contactId", "channel");

-- Once-only markers for automated messages (reminders, thank-yous, milestones).
CREATE TABLE "OnceKey" (
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnceKey_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "OnceKey_createdAt_idx" ON "OnceKey"("createdAt");

-- People who signed up with the "first access on WhatsApp" form.
ALTER TYPE "ContactSource" ADD VALUE 'SUBSCRIBE' BEFORE 'REFERRAL';

-- Hashes of numbers / emails that must never get marketing again, even if they're imported later.
CREATE TABLE "SuppressedDestination" (
    "hash" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SuppressedDestination_pkey" PRIMARY KEY ("hash")
);
