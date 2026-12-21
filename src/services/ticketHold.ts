/**
 * PROJECT DREXDEL - TICKET HOLD SERVICE
 * FILE: src/services/ticketHold.ts
 *
 * Short-lived seat holds that bridge the gap between the pre-checkout
 * availability call (POST /v1/events/:id/reserve) and the moment payment is
 * confirmed. Without a hold, two buyers can both see "1 ticket left" and both
 * pay, and the loser only finds out when issueTicket rejects the second
 * conditional inventory update.
 *
 * ## Key layout (Redis)
 *   hold:{tierId}:busy     aggregate seats currently held for the tier
 *   hold:{tierId}:{userId} seats held by ONE buyer (so their portion can be
 *                          released precisely without freeing anyone else's)
 *
 * ## Concurrency contract
 * The aggregate counter is mutated with Redis INCRBY/DECRBY (atomic) rather
 * than read-modify-write, so simultaneous reservations cannot clobber each
 * other. The counter is incremented FIRST and rolled back when the resulting
 * total exceeds allocation, which is what makes the check safe under load:
 * the counter is only ever left holding a total that fits within availability.
 *
 * The database conditional update inside `issueTicket` remains the final,
 * authoritative oversell guard — Redis holds only reduce contention. A Redis
 * outage therefore degrades throughput, never correctness. Every helper here
 * is therefore fail-open (returns null/0) and callers must treat "no hold" as
 * "not held".
 */

import { cacheGet, cacheSet, cacheDelete, cacheIncrBy, cacheDecrBy } from '../config/redis';
import { logger } from '../config/logger';

/** Hold lifetime in seconds — matches the checkout window. */
export const HOLD_TTL_SECONDS = 600; // 10 minutes

const busyKey = (tierId: string) => `hold:${tierId}:busy`;
const buyerKey = (tierId: string, userId: string) => `hold:${tierId}:${userId}`;

export interface HoldResult {
  /** Seats this buyer now holds (0 when the hold was refused). */
  held: number;
  /** Seats still purchasable by someone else after this hold. */
  remainingAllocation: number;
  /** False when the requested quantity no longer fits within availability. */
  acquired: boolean;
  /** True when Redis was unavailable and no hold could be recorded. */
  degraded: boolean;
}

function parseCount(raw: string | null): number {
  if (!raw) return 0;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Places (or adjusts) a hold for one buyer.
 *
 * Idempotent per buyer: a repeat call replaces that buyer's previous hold and
 * only adds the *difference* to the aggregate, so calling reserve twice for the
 * same seats does not dead-lock inventory for the whole hold window.
 *
 * @param available seats purchasable ignoring holds (totalAllocation - ticketsSold)
 */
export async function acquireHold(
  tierId: string,
  userId: string,
  quantity: number,
  available: number,
): Promise<HoldResult> {
  try {
    const aggregateKey = busyKey(tierId);
    const ownKey = buyerKey(tierId, userId);

  // Previous hold by this same buyer (best-effort; 0 when none/Redis down).
  const previousHeld = parseCount(await cacheGet(ownKey));
  const delta = quantity - previousHeld;

  // Fast path: nothing to change — the buyer already holds this many seats.
  if (delta === 0) {
    const aggregate = await cacheGet(aggregateKey);
    return {
      held: quantity,
      remainingAllocation: Math.max(0, available - parseCount(aggregate)),
      acquired: true,
      degraded: aggregate === null,
    };
  }

  // Atomic increment: concurrent buyers cannot clobber each other's holds.
  const aggregateAfter = await cacheIncrBy(aggregateKey, delta, HOLD_TTL_SECONDS);

  // Redis unavailable — no hold recorded. Fail open; the DB guard still holds.
  if (aggregateAfter === null) {
    logger.warn({ tierId, userId }, 'Ticket hold skipped: Redis unavailable (DB guard remains authoritative)');
    return { held: 0, remainingAllocation: Math.max(0, available), acquired: true, degraded: true };
  }

  // The increment has already happened, so this check is evaluated against the
  // true concurrent total: if it overflows, nobody else can have filled the
  // gap in between and the rollback returns the exact seats we reserved.
  if (aggregateAfter > available) {
    await cacheDecrBy(aggregateKey, delta);
    if (previousHeld === 0) {
      await cacheDelete(ownKey);
    } else {
      await cacheSet(ownKey, String(previousHeld), HOLD_TTL_SECONDS);
    }
    return {
      held: previousHeld,
      remainingAllocation: Math.max(0, available - (aggregateAfter - delta)),
      acquired: false,
      degraded: false,
    };
  }

  // Record this buyer's slice so a later release frees exactly their seats.
  await cacheSet(ownKey, String(quantity), HOLD_TTL_SECONDS);

  return {
    held: quantity,
    remainingAllocation: Math.max(0, available - aggregateAfter),
    acquired: true,
    degraded: false,
  };
  } catch (err: any) {
    // A hold is an optimisation, never a correctness requirement: if Redis
    // misbehaves the reservation proceeds and the DB conditional update in
    // issueTicket remains the authoritative oversell guard.
    logger.warn({ err: err?.message, tierId, userId }, 'Ticket hold failed; continuing without a hold');
    return { held: 0, remainingAllocation: Math.max(0, available), acquired: true, degraded: true };
  }
}

/**
 * Releases the seats held by one buyer. Safe to call repeatedly, on success
 * (the tickets are now real inventory), on abandonment (the user backed out of
 * checkout), or on payment failure.
 *
 * @returns the number of seats released (0 when the buyer had no hold)
 */
export async function releaseHold(tierId: string, userId: string): Promise<number> {
  if (!tierId || !userId) return 0;
  try {
    const ownKey = buyerKey(tierId, userId);

    const held = parseCount(await cacheGet(ownKey));
    if (held === 0) return 0;

    // Delete the buyer's slice first: if the decrement below fails we would
    // rather leak a few seats until TTL than double-decrement on a retry.
    await cacheDelete(ownKey);
    const after = await cacheDecrBy(busyKey(tierId), held);

    // Guard the counter against going negative if it was flushed mid-window.
    if (after !== null && after < 0) {
      await cacheSet(busyKey(tierId), '0', HOLD_TTL_SECONDS);
    }

    return held;
  } catch (err: any) {
    // Never let a cache hiccup turn a successful payment into a failure.
    logger.warn({ err: err?.message, tierId, userId }, 'Ticket hold release failed; seats expire via TTL');
    return 0;
  }
}

/** Seats currently held for a tier (0 when none / Redis unavailable). */
export async function getHeldCount(tierId: string): Promise<number> {
  try {
    return parseCount(await cacheGet(busyKey(tierId)));
  } catch {
    return 0;
  }
}

/** Test/debug helper: drop every trace of a buyer's hold without decrementing. */
export async function clearHold(tierId: string, userId: string): Promise<void> {
  try {
    await cacheDelete(buyerKey(tierId, userId));
    await cacheDelete(busyKey(tierId));
  } catch {
    /* nothing to clear */
  }
}