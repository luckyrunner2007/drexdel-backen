-- Staff access codes (gate keepers / bouncers) tied to a single event,
-- issued by the event organiser. Authorises the offline QR-scan layout.
CREATE TABLE IF NOT EXISTS "StaffCode" (
  "id"          TEXT      NOT NULL,
  "eventId"     TEXT      NOT NULL,
  "code"        TEXT      NOT NULL,
  "title"       TEXT      NOT NULL,
  "createdById" TEXT      NOT NULL,
  "expiresAt"   TIMESTAMP NOT NULL,
  "revokedAt"   TIMESTAMP,
  "createdAt"   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "StaffCode_pkey" PRIMARY KEY ("id")
);

-- Unique code per token
CREATE UNIQUE INDEX IF NOT EXISTS "StaffCode_code_key" ON "StaffCode"("code");

-- Lookup indexes
CREATE INDEX IF NOT EXISTS "StaffCode_eventId_idx" ON "StaffCode"("eventId");
CREATE INDEX IF NOT EXISTS "StaffCode_createdById_idx" ON "StaffCode"("createdById");
CREATE INDEX IF NOT EXISTS "StaffCode_code_idx" ON "StaffCode"("code");

-- Relations
ALTER TABLE "StaffCode" ADD CONSTRAINT "StaffCode_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StaffCode" ADD CONSTRAINT "StaffCode_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;