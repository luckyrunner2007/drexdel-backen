-- C3: Admin CS console audit columns (moderation queue + user bans).
-- ADDITIVE ONLY: verified 0 DROP TABLE / 0 DROP CONSTRAINT / 0 DROP COLUMN.
-- Applied with `npm run db:migrate` (prisma migrate deploy) and asserted
-- drift-free with `npm run db:drift` (must exit 0).

ALTER TABLE "PostReport"
  ADD COLUMN "resolvedAt" TIMESTAMP(3),
  ADD COLUMN "resolution" TEXT,
  ADD COLUMN "resolutionNote" TEXT,
  ADD COLUMN "resolvedByUserId" TEXT;

ALTER TABLE "UserReport"
  ADD COLUMN "resolvedAt" TIMESTAMP(3),
  ADD COLUMN "resolution" TEXT,
  ADD COLUMN "resolutionNote" TEXT,
  ADD COLUMN "resolvedByUserId" TEXT;

ALTER TABLE "User"
  ADD COLUMN "bannedAt" TIMESTAMP(3),
  ADD COLUMN "bannedReason" TEXT,
  ADD COLUMN "bannedByUserId" TEXT;

-- Queue hot paths: `WHERE "resolvedAt" IS NULL ORDER BY "createdAt"`.
CREATE INDEX "PostReport_resolvedAt_idx" ON "PostReport"("resolvedAt");
CREATE INDEX "UserReport_resolvedAt_idx" ON "UserReport"("resolvedAt");
