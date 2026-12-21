-- CHECK constraints to enforce data integrity at the database level.
-- These prevent overselling tickets and ensure non-negative amounts even
-- under concurrent load (application-level checks alone are racy).

-- TicketTier: tickets sold can never exceed total allocation
ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_ticketsSold_lte_total"
  CHECK ("ticketsSold" <= "totalAllocation");

-- TicketTier: non-negative allocation
ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_totalAllocation_nonneg"
  CHECK ("totalAllocation" >= 0);

-- TicketTier: non-negative tickets sold
ALTER TABLE "TicketTier"
  ADD CONSTRAINT "TicketTier_ticketsSold_nonneg"
  CHECK ("ticketsSold" >= 0);

-- Payment: non-negative amount
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_amount_nonneg"
  CHECK ("amount" >= 0);

-- Event: start must be before end (when both are set).
-- The Event model stores the start as `date` (NOT `startDate`); using the wrong
-- column name here would make `prisma migrate deploy` fail on a clean database.
ALTER TABLE "Event"
  ADD CONSTRAINT "Event_start_before_end"
  CHECK ("endDate" IS NULL OR "date" < "endDate");

-- User: non-negative escrow balance
ALTER TABLE "User"
  ADD CONSTRAINT "User_escrowBalance_nonneg"
  CHECK ("escrowBalance" >= 0);
