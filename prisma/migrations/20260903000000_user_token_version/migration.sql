-- M8: per-user token version for instant global JWT revocation.
-- Bumped by changePassword / resetPassword / account deletion so every
-- previously issued 24h access token (on any device) is rejected
-- immediately by requireAuth's `ver`-claim comparison. Default 0 keeps
-- pre-existing tokens valid until natural expiry — no forced re-login
-- on deploy.
ALTER TABLE "User"
  ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
