import { Request, Response } from 'express';
import { z } from 'zod';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/db';
import { logger } from '../config/logger';
import { cacheGet, cacheSet, cacheDelete } from '../config/redis';

/**
 * PROJECT DREXDEL - ORGANIZER INSIGHTS & STAFF CODE CONTROLLER
 *
 * Serves the Organiser Hub with REAL aggregated data (no client-side mock):
 *   - GET  /v1/organizer/analytics              -> financial/social aggregates for my events
 *   - POST /v1/organizer/staff-codes            -> issue a short-lived gate code for an event
 *   - GET  /v1/organizer/staff-codes            -> list my codes (event-scoped)
 *   - POST /v1/organizer/staff-codes/:id/revoke -> revoke a code immediately
 *
 * Security:
 *  - All endpoints require auth + ORGANISER/ADMIN role.
 *  - Staff codes may only be created for events the caller owns.
 *  - Codes are generated cryptographically (never client-side).
 */

export const createStaffCodeSchema = z.object({
  eventId: z.string().min(1),
  title: z.string().trim().min(1).max(120).default('Gate Staff'),
  expiresInHours: z.number().int().min(1).max(72).default(8),
});

export const verifyStaffCodeSchema = z.object({
  code: z.string().trim().min(4).max(40),
});

const CODE_PREFIX = 'GATE_';

// Analytics are expensive (multiple aggregates over the whole organizer
// catalog) and tolerate seconds of staleness — cache briefly. Any mutation
// that changes the payload (staff-code issue/revoke) deletes the key; revenue
// changes ride out the 60 s TTL.
const ANALYTICS_CACHE_TTL_SECONDS = 60;
const analyticsCacheKey = (organizerId: string) => `organizer:analytics:${organizerId}`;

/**
 * Generate a collision-resistant, human-readable gate code.
 *
 * 4 random bytes → 8 hex chars ≈ 4.3e9 combinations. Earlier codes used 3 bytes
 * (16.7M combinations), which is brute-forceable by an authenticated user; the
 * endpoint is also behind the strict rate limiter. Verification is an exact-match
 * lookup, so legacy 6-char codes issued before this change keep working.
 */
function generateGateCode(): string {
  return `${CODE_PREFIX}${randomBytes(4).toString('hex').toUpperCase()}`;
}

export class OrganizerController {
  /** GET /v1/organizer/analytics */
  async getAnalytics(req: Request, res: Response): Promise<void> {
    try {
      const me = req.user!.sub;

      const cacheKey = analyticsCacheKey(me);
      const cached = await cacheGet(cacheKey);
      if (cached) {
        try {
          res.status(200).json(JSON.parse(cached));
          return;
        } catch {
          // Corrupt cache entry — ignore and recompute below.
        }
      }

      const eventAgg = await prisma.event.aggregate({
        where: { organizerId: me },
        _count: { _all: true },
        _sum: { ticketsSold: true, totalCapacity: true },
      });

      const events = await prisma.event.findMany({
        where: { organizerId: me },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          status: true,
          date: true,
          ticketsSold: true,
          totalCapacity: true,
          grossRevenue: true,
        },
      });

      // Followers = subscriber count (real social graph).
      const followersCount = await prisma.userFollow.count({
        where: { followeeId: me, status: 'ACCEPTED' },
      });

      // ── Revenue by currency, from the payments ledger (source of truth) ──
      // Event.grossRevenue is a currency-agnostic denormalized counter, so a
      // dashboard that shows one "total revenue" label would silently add USD
      // to RWF. Instead, net real payments per (event, currency): COMPLETED
      // payments add their amount; REFUNDED payments subtract their net
      // (amount − refundedAmount, which is 0 for a full refund).
      const eventIds = events.map((e) => e.id);
      const netByEventCurrency = new Map<string, Map<string, number>>();
      const addNet = (eventId: string, currency: string, delta: number) => {
        if (!netByEventCurrency.has(eventId)) netByEventCurrency.set(eventId, new Map());
        const byCurrency = netByEventCurrency.get(eventId)!;
        byCurrency.set(currency, (byCurrency.get(currency) || 0) + delta);
      };

      if (eventIds.length) {
        const [completedRows, refundedRows] = await Promise.all([
          prisma.payment.groupBy({
            by: ['eventId', 'currency'],
            where: { eventId: { in: eventIds }, status: 'COMPLETED' },
            _sum: { amount: true },
          }),
          prisma.payment.groupBy({
            by: ['eventId', 'currency'],
            where: { eventId: { in: eventIds }, status: 'REFUNDED' },
            _sum: { amount: true, refundedAmount: true },
          }),
        ]);
        for (const row of completedRows) {
          addNet(row.eventId, row.currency, Number(row._sum.amount) || 0);
        }
        for (const row of refundedRows) {
          addNet(
            row.eventId,
            row.currency,
            -((Number(row._sum.amount) || 0) - (Number(row._sum.refundedAmount) || 0))
          );
        }
      }

      // All-time net revenue per currency across the whole catalog.
      const revenueByCurrency: Record<string, number> = {};
      for (const byCurrency of netByEventCurrency.values()) {
        for (const [cur, v] of byCurrency) revenueByCurrency[cur] = (revenueByCurrency[cur] || 0) + v;
      }
      const revenueCurrencies = Object.keys(revenueByCurrency).sort();
      // A single headline number is only meaningful when every sale was in one
      // currency; otherwise the mobile client renders the per-currency buckets.
      const singleCurrency = revenueCurrencies.length === 1 ? revenueCurrencies[0] : null;

      // ── Engagement, grouped per event with single joined aggregates ──
      // (one GROUP BY each for likes / comments / posts instead of loading
      // every post ID into memory — scales to any catalog size).
      const likesByEvent = new Map<string, number>();
      const commentsByEvent = new Map<string, number>();
      const postsByEvent = new Map<string, number>();
      if (eventIds.length) {
        const idList = Prisma.join(eventIds);
        const [likeRows, commentRows, postRows] = await Promise.all([
          prisma.$queryRaw<{ eventId: string; total: bigint }[]>(Prisma.sql`
            SELECT p."eventId" AS "eventId", COUNT(*)::bigint AS total
            FROM "Like" l JOIN "Post" p ON p."id" = l."postId"
            WHERE p."eventId" IN (${idList}) GROUP BY p."eventId"`),
          prisma.$queryRaw<{ eventId: string; total: bigint }[]>(Prisma.sql`
            SELECT p."eventId" AS "eventId", COUNT(*)::bigint AS total
            FROM "Comment" c JOIN "Post" p ON p."id" = c."postId"
            WHERE c."isSoftDeleted" = false AND p."eventId" IN (${idList}) GROUP BY p."eventId"`),
          prisma.$queryRaw<{ eventId: string; total: bigint }[]>(Prisma.sql`
            SELECT "eventId" AS "eventId", COUNT(*)::bigint AS total
            FROM "Post" WHERE "eventId" IN (${idList}) GROUP BY "eventId"`),
        ]);
        for (const r of likeRows) likesByEvent.set(r.eventId, Number(r.total));
        for (const r of commentRows) commentsByEvent.set(r.eventId, Number(r.total));
        for (const r of postRows) postsByEvent.set(r.eventId, Number(r.total));
      }

      const eventInsights = events.map((e) => {
        const eventRevenueByCurrency = netByEventCurrency.get(e.id);
        const breakdown: Record<string, number> = eventRevenueByCurrency
          ? Object.fromEntries(eventRevenueByCurrency)
          : {};
        // Headline per-event number = the currency with the largest net
        // revenue; mixed-currency events also carry the full breakdown.
        const dominant = Object.entries(breakdown).sort((a, b) => b[1] - a[1])[0];
        return {
          id: e.id,
          title: e.title,
          status: e.status,
          date: e.date.toISOString(),
          ticketsSold: e.ticketsSold,
          capacity: e.totalCapacity,
          revenue: dominant ? dominant[1] : 0,
          revenueCurrency: dominant ? dominant[0] : null,
          revenueByCurrency: breakdown,
          postsCount: postsByEvent.get(e.id) || 0,
          likes: likesByEvent.get(e.id) || 0,
          comments: commentsByEvent.get(e.id) || 0,
        };
      });

      const activeStaffCodes = await prisma.staffCode.findMany({
        where: { createdById: me, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
        include: { event: { select: { id: true, title: true } } },
      });

      const payload = {
        success: true,
        organizerId: me,
        currency: singleCurrency ?? (revenueCurrencies.length > 1 ? 'MIXED' : await this.firstPaidCurrency(eventIds)),
        totalRevenueAllTime: singleCurrency ? revenueByCurrency[singleCurrency] : 0,
        revenueByCurrency,
        totalTicketsSoldAllTime: eventAgg._sum.ticketsSold || 0,
        totalCapacity: eventAgg._sum.totalCapacity || 0,
        eventCount: eventAgg._count._all,
        followersCount,
        totalLikes: Array.from(likesByEvent.values()).reduce((a, b) => a + b, 0),
        totalComments: Array.from(commentsByEvent.values()).reduce((a, b) => a + b, 0),
        activeStaffAccessCodes: activeStaffCodes.map((sc) => ({
          id: sc.id,
          eventId: sc.eventId,
          eventTitle: sc.event.title,
          code: sc.code,
          title: sc.title,
          expiresAt: sc.expiresAt.toISOString(),
          createdAt: sc.createdAt.toISOString(),
        })),
        events: eventInsights,
      };

      await cacheSet(cacheKey, JSON.stringify(payload), ANALYTICS_CACHE_TTL_SECONDS);
      res.status(200).json(payload);
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Organizer analytics error');
      res.status(500).json({ error: 'Failed to load organizer analytics' });
    }
  }

  /** POST /v1/organizer/staff-codes */
  async createStaffCode(req: Request, res: Response): Promise<void> {
    try {
      const me = req.user!.sub;
      const data = (req as any).validatedBody || createStaffCodeSchema.parse(req.body);

      const event = await prisma.event.findFirst({ where: { id: data.eventId, organizerId: me } });
      if (!event) {
        res.status(404).json({ error: 'Event not found or you do not own it' });
        return;
      }

      const expiresAt = new Date(Date.now() + data.expiresInHours * 60 * 60 * 1000);

      // Generate a code with a few collision retries.
      let code = generateGateCode();
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const created = await prisma.staffCode.create({
            data: { eventId: event.id, code, title: data.title, createdById: me, expiresAt },
            include: { event: { select: { id: true, title: true } } },
          });
          // The issued code appears in the analytics payload — bust the cache.
          await cacheDelete(analyticsCacheKey(me));
          res.status(201).json({
            success: true,
            staffCode: {
              id: created.id,
              eventId: created.eventId,
              eventTitle: created.event.title,
              code: created.code,
              title: created.title,
              expiresAt: created.expiresAt.toISOString(),
              createdAt: created.createdAt.toISOString(),
            },
          });
          return;
        } catch (e: any) {
          if (e?.code === 'P2002') {
            code = generateGateCode();
            continue;
          }
          throw e;
        }
      }
      res.status(500).json({ error: 'Failed to generate a unique staff code' });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Create staff code error');
      res.status(500).json({ error: 'Failed to create staff code' });
    }
  }

  /** GET /v1/organizer/staff-codes */
  async listStaffCodes(req: Request, res: Response): Promise<void> {
    try {
      const me = req.user!.sub;
      const codes = await prisma.staffCode.findMany({
        where: { createdById: me },
        orderBy: { createdAt: 'desc' },
        include: { event: { select: { id: true, title: true } } },
      });

      res.status(200).json({
        success: true,
        staffCodes: codes.map((sc) => ({
          id: sc.id,
          eventId: sc.eventId,
          eventTitle: sc.event.title,
          code: sc.code,
          title: sc.title,
          expiresAt: sc.expiresAt.toISOString(),
          revokedAt: sc.revokedAt ? sc.revokedAt.toISOString() : null,
          active: !sc.revokedAt && sc.expiresAt.getTime() > Date.now(),
          createdAt: sc.createdAt.toISOString(),
        })),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'List staff codes error');
      res.status(500).json({ error: 'Failed to list staff codes' });
    }
  }

  /** POST /v1/organizer/staff-codes/:id/revoke */
  async revokeStaffCode(req: Request, res: Response): Promise<void> {
    try {
      const me = req.user!.sub;
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

      const existing = await prisma.staffCode.findFirst({ where: { id, createdById: me } });
      if (!existing) {
        res.status(404).json({ error: 'Staff code not found' });
        return;
      }
      if (existing.revokedAt) {
        res.status(200).json({ success: true, revoked: true });
        return;
      }

      await prisma.staffCode.update({ where: { id }, data: { revokedAt: new Date() } });
      // Revocation changes the analytics payload — bust the cache.
      await cacheDelete(analyticsCacheKey(me));
      res.status(200).json({ success: true, revoked: true });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Revoke staff code error');
      res.status(500).json({ error: 'Failed to revoke staff code' });
    }
  }

  /** Resolve a representative currency from the first event with paid sales. */
  private async firstPaidCurrency(eventIds: string[]): Promise<string> {
    if (eventIds.length === 0) return 'RWF';
    const paid = await prisma.ticketTier.findFirst({
      where: { eventId: { in: eventIds }, price: { gt: 0 } },
      orderBy: { ticketsSold: 'desc' },
      select: { currency: true },
    });
    return paid ? paid.currency : 'RWF';
  }

  /**
   * POST /v1/staff/verify-code
   * Any authenticated user (e.g. a bouncer with a CASUAL account) checks a gate
   * code before entering scan mode. Returns the event scope + expiry so the
   * scanner can show what it is authorised for — but never revenue data.
   */
  async verifyStaffCode(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || verifyStaffCodeSchema.parse(req.body);

      const staffCode = await prisma.staffCode.findUnique({
        where: { code: data.code },
        include: { event: { select: { id: true, title: true } } },
      });

      if (!staffCode) {
        res.status(404).json({ success: false, valid: false, message: 'Unknown gate code' });
        return;
      }
      if (staffCode.revokedAt) {
        res.status(403).json({ success: false, valid: false, message: 'This gate code has been revoked' });
        return;
      }
      if (staffCode.expiresAt.getTime() <= Date.now()) {
        res.status(403).json({ success: false, valid: false, message: 'This gate code has expired' });
        return;
      }

      logger.info(
        { staffCodeId: staffCode.id, eventId: staffCode.eventId, userId: req.user!.sub },
        'Gate code verified for scan mode'
      );

      res.status(200).json({
        success: true,
        valid: true,
        eventId: staffCode.eventId,
        eventTitle: staffCode.event.title,
        title: staffCode.title,
        expiresAt: staffCode.expiresAt.toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Verify staff code error');
      res.status(500).json({ error: 'Failed to verify gate code' });
    }
  }
}

export const organizerController = new OrganizerController();