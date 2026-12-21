-- M9: publication/moderation workflow — events submitted for admin review land
-- in PENDING_REVIEW until approved. Organiser self-service events may bypass
-- moderation and go straight to PUBLISHED (controlled per-request).
--
-- NOTE ON DRIFT: schema.prisma declared PENDING_REVIEW but the init migration
-- created the enum WITHOUT it, and no later migration added it — so pending
-- events could not be persisted. This ADD VALUE closes that drift. The value
-- is deliberately not referenced in this migration (PostgreSQL transaction
-- rules for freshly added enum values).
ALTER TYPE "EventStatus" ADD VALUE IF NOT EXISTS 'PENDING_REVIEW';

-- Moderation audit columns: submission time, review decision (who/when) and
-- the rejection reason handed back to the organiser.
ALTER TABLE "Event"
  ADD COLUMN "submittedForReviewAt" TIMESTAMP(3),
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "reviewedByUserId" TEXT,
  ADD COLUMN "moderationNote" TEXT;

-- Moderation queue scan: status + FIFO by submission time.
CREATE INDEX "Event_status_submittedForReviewAt_idx"
  ON "Event"("status", "submittedForReviewAt");
