-- Reconcile schema.prisma with the migration history on a clean database.
-- These columns + indexes were added to schema.prisma (M1/M5/M6) but never
-- shipped as a migration, so `prisma migrate deploy` produced a DB that did
-- not match the Prisma client -> runtime errors on refund, dispute, and
-- email/phone verification queries.

-- Payment refund + dispute audit trail.
ALTER TABLE "Payment"
  ADD COLUMN "refundedByUserId" TEXT,
  ADD COLUMN "refundReason" TEXT,
  ADD COLUMN "disputeReason" TEXT,
  ADD COLUMN "disputedAt" TIMESTAMP(3);

-- Payment hot paths (reconciliation, status polling, dispute lists).
CREATE INDEX "Payment_userId_status_idx" ON "Payment"("userId", "status");
CREATE INDEX "Payment_eventId_idx" ON "Payment"("eventId");
CREATE INDEX "Payment_status_idx" ON "Payment"("status");

-- Durable email / phone verification state (previously Redis-only, lost on
-- restart). Backfill nothing: existing verified flags remain in Redis.
ALTER TABLE "User"
  ADD COLUMN "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "phoneVerifiedAt" TIMESTAMP(3);

-- Who scanned / verified the attendance, for the checked-in-by audit trail.
ALTER TABLE "UserAttendedEvent"
  ADD COLUMN "checkedInByUserId" TEXT;