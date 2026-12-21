import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db';
import { Prisma } from '@prisma/client';
import { cacheGet, cacheSet, getRedisClient } from '../config/redis';
import { logger } from '../config/logger';
import { acquireHold, releaseHold } from '../services/ticketHold';

// Validation schemas
export const createEventSchema = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(10).max(5000),
  date: z.string().datetime(),
  endDate: z.string().datetime().optional(),
  location: z.string().trim().min(3).max(500),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  category: z.string().max(50).optional(),
  coverImageUrl: z.string().url().optional(),
  ticketTiers: z.array(z.object({
    name: z.string().min(1).max(100),
    price: z.number().min(0),
    currency: z.enum(['RWF', 'USD', 'EUR']).default('RWF'),
    totalAllocation: z.number().int().min(1).max(100000),
    maxPerUser: z.number().int().min(1).max(100).default(10),
  })).min(1).max(10),
  // true  -> go live immediately (PUBLISHED). Only honoured for ADMIN.
  // false -> stay in DRAFT for later editing. Default: DRAFT.
  publishImmediately: z.boolean().optional(),
}).superRefine((data, ctx) => {
  // Schedule sanity: an event cannot be scheduled in the past (5-minute grace
  // for clock skew / "now" submissions) and must end after it starts.
  const start = new Date(data.date).getTime();
  if (Number.isFinite(start) && start < Date.now() - 5 * 60 * 1000) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['date'], message: 'Event date must be in the future.' });
  }
  if (data.endDate) {
    const end = new Date(data.endDate).getTime();
    if (Number.isFinite(end) && end <= start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endDate'], message: 'End date must be after the start date.' });
    }
  }
});

export const listEventsSchema = z.object({
  page: z.preprocess((val) => typeof val === 'string' ? Number(val) : val, z.number().int().positive().default(1)),
  limit: z.preprocess((val) => typeof val === 'string' ? Number(val) : val, z.number().int().positive().max(100).default(20)),
  category: z.string().max(50).optional(),
  // Discovery feed defaults to PUBLISHED server-side; passing an explicit
  // status overrides (e.g. staff listings). DRAFT/CANCELLED/PENDING_REVIEW are
  // NEVER shown by the public feed unless explicitly requested.
  status: z.enum(['DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'CANCELLED', 'COMPLETED']).optional(),
  // Free-text search over title + description (case-insensitive).
  q: z.string().trim().min(1).max(200).optional(),
  // Ordering: 'upcoming' (chronological by date, default) or 'trending'
  // (tickets-sold desc as a popularity proxy, then date asc).
  order: z.enum(['upcoming', 'trending']).default('upcoming'),
  lat: z.preprocess((val) => typeof val === 'string' && val.trim() !== '' ? Number(val) : val, z.number().finite().min(-90).max(90).optional()),
  lng: z.preprocess((val) => typeof val === 'string' && val.trim() !== '' ? Number(val) : val, z.number().finite().min(-180).max(180).optional()),
  radiusKm: z.preprocess((val) => typeof val === 'string' ? Number(val) : val, z.number().positive().default(50)),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
});

export const updateEventSchema = z.object({
  title: z.string().trim().min(3).max(200).optional(),
  description: z.string().trim().min(10).max(5000).optional(),
  date: z.string().datetime().optional(),
  endDate: z.string().datetime().nullable().optional(),
  location: z.string().trim().min(3).max(500).optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  category: z.string().max(50).nullable().optional(),
  coverImageUrl: z.string().url().nullable().optional(),
}).refine((d) => Object.keys(d).length > 0, { message: "At least one field must be provided." });

export const submitForReviewSchema = z.object({
  notes: z.string().trim().max(1000).optional(),
});

export const moderationDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  reason: z.string().trim().min(3).max(1000).optional(),
});

export const eventIdParams = z.object({
  id: z.string().min(1).max(64),
});

export const reserveSeatsSchema = z.object({
  tierId: z.string().min(1),
  quantity: z.number().int().min(1).max(20).default(1),
});

/** Abandoning a checkout only needs to identify which tier's hold to drop. */
export const releaseSeatsSchema = z.object({
  tierId: z.string().min(1),
});

/**
 * POST /v1/events/:id/reserve
 * Pre-check ticket availability for a tier and place a short-lived hold so
 * concurrent buyers can't oversell between the availability check and the
 * payment being confirmed. The hold is released by the payment-confirmation
 * flow (issueTicket), by the abandon endpoint below, or by TTL expiry.
 */
export const reserveEventTier = async (req: Request, res: Response) => {
  try {
    const eventId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = (req as any).validatedBody || reserveSeatsSchema.parse(req.body);
    const userId = req.user!.sub;

    // On-sale gate: seats may only be held for a PUBLISHED event. Without this
    // a DRAFT/PENDING_REVIEW (or cancelled) event's inventory could be held and
    // sold through a direct API call before approval.
    const event = await prisma.event.findFirst({
      where: { id: eventId },
      select: { id: true, status: true },
    });
    if (!event) {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }
    if (event.status !== 'PUBLISHED') {
      return res.status(409).json({
        success: false,
        message: 'This event is not on sale yet.',
        status: event.status,
      });
    }

    const tier = await prisma.ticketTier.findFirst({
      where: { id: data.tierId, eventId, isActive: true },
    });
    if (!tier) {
      return res.status(404).json({ success: false, message: 'Ticket tier not found' });
    }

    const available = tier.totalAllocation - tier.ticketsSold;
    if (available < data.quantity) {
      return res.status(409).json({
        success: false,
        message: `Only ${available} ticket(s) remaining`,
        remainingAllocation: available,
      });
    }

    // Atomic per-buyer hold. The counter is incremented before the capacity
    // check and rolled back on overflow, so two simultaneous buyers can never
    // both be told the last seat is theirs.
    const hold = await acquireHold(tier.id, userId, data.quantity, available);
    if (!hold.acquired) {
      return res.status(409).json({
        success: false,
        message: `Only ${hold.remainingAllocation} ticket(s) remaining`,
        remainingAllocation: hold.remainingAllocation,
      });
    }
    if (hold.degraded) {
      logger.warn({ eventId, tierId: tier.id, userId }, 'Seat hold degraded: Redis unavailable');
    }

    return res.status(200).json({
      success: true,
      remainingAllocation: hold.remainingAllocation,
      held: hold.held,
    });
  } catch (error) {
    logger.error({ err: error }, 'Reserve seats error');
    return res.status(500).json({ error: 'Failed to reserve seats' });
  }
};

/**
 * POST /v1/events/:id/release
 * Abandon a checkout: frees exactly the caller's own held seats so other buyers
 * can purchase them immediately instead of waiting out the 10-minute TTL.
 * Idempotent — releasing with no hold is a successful no-op.
 */
export const releaseEventTier = async (req: Request, res: Response) => {
  try {
    const eventId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = (req as any).validatedBody || releaseSeatsSchema.parse(req.body ?? {});
    const userId = req.user!.sub;

    // Ownership/scope check: the tier must belong to the event in the path, so
    // a caller cannot free (or probe) another event's inventory.
    const tier = await prisma.ticketTier.findFirst({
      where: { id: data.tierId, eventId },
      select: { id: true },
    });
    if (!tier) {
      return res.status(404).json({ success: false, message: 'Ticket tier not found' });
    }

    const released = await releaseHold(tier.id, userId);
    return res.status(200).json({ success: true, released });
  } catch (error) {
    logger.error({ err: error }, 'Release seats error');
    return res.status(500).json({ error: 'Failed to release seats' });
  }
};

export const getAllEvents = async (req: Request, res: Response) => {
  try {
    const query = (req as any).validatedQuery || listEventsSchema.parse(req.query);
    const { page, limit, category, status, q, order, lat, lng, radiusKm, fromDate, toDate } = query;
    const skip = (page - 1) * limit;

    // Cache key includes EVERY filter so a geo/date/search filtered request
    // can never be served a response computed for different params.
    // (v2: added q/order/geo/date — invalidates stale v1 keys.)
    const cacheKey = [
      'events:list:v2',
      page,
      limit,
      status || 'PUBLISHED',
      category || 'all',
      q ? `q:${encodeURIComponent(q.toLowerCase())}` : 'noq',
      order || 'upcoming',
      lat ?? 'geo',
      lng ?? 'geo',
      radiusKm || 50,
      fromDate || 'all',
      toDate || 'all',
    ].join(':');
    const cached = await cacheGet(cacheKey);
    
    if (cached) {
      return res.status(200).json(JSON.parse(cached));
    }

    const where: any = {
      // Public discovery feed shows PUBLISHED events only; drafts and
      // cancelled events are excluded unless an explicit status is given.
      status: status || 'PUBLISHED',
    };
    if (category) where.category = category;
    if (q) {
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }
    if (fromDate || toDate) {
      where.date = {};
      if (fromDate) where.date.gte = new Date(fromDate);
      if (toDate) where.date.lte = new Date(toDate);
    }

    // Geo query (simplified — scale: use PostGIS for accurate radius).
    // Explicit Number.isFinite guards required: Kigali (lat ≈ -1.9) is truthy,
    // but the equator (lat 0) and prime meridian (lng 0) are VALID and falsy.
    if (typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng)) {
      // Approximate bounding box for performance
      const kmPerDegree = 111;
      const latDelta = radiusKm / kmPerDegree;
      const lngDelta = radiusKm / (kmPerDegree * Math.cos(lat * Math.PI / 180));
      
      where.latitude = { gte: lat - latDelta, lte: lat + latDelta };
      where.longitude = { gte: lng - lngDelta, lte: lng + lngDelta };
    }

    // Ordering: 'trending' uses tickets-sold (kept atomic by issueTicket) as a
    // popularity proxy, then arrival date. 'upcoming' is strictly chronological.
    const orderBy: Array<{ ticketsSold?: 'asc' | 'desc'; date?: 'asc' | 'desc' }> =
      order === 'trending'
        ? [{ ticketsSold: 'desc' }, { date: 'asc' }]
        : [{ date: 'asc' }];

    const [events, total] = await Promise.all([
      prisma.event.findMany({
        where,
        include: {
          ticketTiers: {
            where: { isActive: true },
            select: {
              id: true,
              name: true,
              price: true,
              currency: true,
              totalAllocation: true,
              ticketsSold: true,
              maxPerUser: true,
            }
          },
          organizer: {
            select: { id: true, name: true }
          }
        },
        orderBy,
        skip,
        take: limit,
      }),
      prisma.event.count({ where })
    ]);

    const result = {
      data: events,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + events.length < total
      }
    };

    // Cache for 5 minutes (scale: invalidate on event update)
    await cacheSet(cacheKey, JSON.stringify(result), 300);

    return res.status(200).json(result);
    
  } catch (error) {
    logger.error({ err: error }, 'Events list error');
    return res.status(500).json({ error: 'Failed to fetch events' });
  }
};

export const createEvent = async (req: Request, res: Response) => {
  try {
    const data = (req as any).validatedBody || createEventSchema.parse(req.body);
    const organizerId = req.user!.sub;
    const isAdmin = req.user!.role === 'ADMIN';

    // Decide the starting status:
    //  - DRAFT is the safe default — organisers build the event, then publish.
    //  - publishImmediately=true forces PUBLISHED; ONLY an ADMIN may do this.
    let status: 'DRAFT' | 'PUBLISHED' = 'DRAFT';
    if (data.publishImmediately === true) {
      if (!isAdmin) {
        return res.status(403).json({ error: 'Only admins can publish events immediately. Organisers must submit for review.' });
      }
      status = 'PUBLISHED';
    }

    const totalCapacity = data.ticketTiers.reduce((sum: number, t: any) => sum + t.totalAllocation, 0);

    const event = await prisma.$transaction(async (tx) => {
      const created = await tx.event.create({
        data: {
          title: data.title,
          description: data.description,
          date: new Date(data.date),
          endDate: data.endDate ? new Date(data.endDate) : null,
          location: data.location,
          latitude: data.latitude,
          longitude: data.longitude,
          category: data.category,
          coverImageUrl: data.coverImageUrl,
          status,
          totalCapacity,
          organizerId,
          ticketTiers: {
            create: data.ticketTiers.map((tier: any) => ({
              name: tier.name,
              price: tier.price,
              currency: tier.currency,
              totalAllocation: tier.totalAllocation,
              maxPerUser: tier.maxPerUser,
            }))
          }
        },
        include: { ticketTiers: true }
      });

      return created;
    });

    // Only a freshly PUBLISHED event invalidates the public list cache.
    if (status === 'PUBLISHED') {
      await invalidateEventListCache();
    }

    logger.info({ eventId: event.id, status, organizerId }, 'Event created');
    return res.status(201).json(event);

  } catch (error) {
    logger.error({ err: error }, 'Events create error');
    return res.status(500).json({ error: 'Failed to create event' });
  }
};

/**
 * Shared cache-invalidation helper: drops every cached event-list page AND the
 * specific event's detail entry so status transitions (publish/approve/reject/
 * unpublish/edit) are reflected immediately instead of after the 5-minute TTL.
 * Failure is logged, never thrown — stale list data is acceptable up to the TTL.
 */
async function invalidateEventCaches(eventId?: string): Promise<void> {
  try {
    const client = await getRedisClient();
    if (!client) return;
    const keys = await client.keys('events:list:*');
    if (keys.length > 0) await client.del(keys);
    if (eventId) await client.del(`event:${eventId}`);
  } catch (cacheError) {
    logger.warn({ err: cacheError }, 'Failed to invalidate event caches');
  }
}

/** List-only invalidation (kept for call sites that have no single event id). */
async function invalidateEventListCache(): Promise<void> {
  await invalidateEventCaches();
}

export const getEventById = async (req: Request, res: Response) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const cacheKey = `event:${id}`;
    
    const cached = await cacheGet(cacheKey);
    if (cached) {
      try {
        return res.status(200).json(JSON.parse(cached));
      } catch (cacheError) {
        logger.warn({ err: cacheError }, 'Failed to parse cached event data');
      }
    }

    // Only PUBLISHED and COMPLETED events are publicly viewable — a DRAFT or
    // CANCELLED event must not be reachable by id (e.g. via a leaked link).
    const event = await prisma.event.findFirst({
      where: { id, status: { in: ['PUBLISHED', 'COMPLETED'] } },
      include: {
        ticketTiers: {
          where: { isActive: true },
          select: {
            id: true,
            name: true,
            price: true,
            currency: true,
            totalAllocation: true,
            ticketsSold: true,
            maxPerUser: true,
          }
        },
        organizer: {
          select: { id: true, name: true }
        }
      }
    });

    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    try {
      await cacheSet(cacheKey, JSON.stringify(event), 300);
    } catch (cacheError) {
      logger.warn({ err: cacheError }, 'Failed to cache event data');
    }

    return res.status(200).json(event);
    
  } catch (error) {
    logger.error({ err: error }, 'Events get by ID error');
    return res.status(500).json({ error: 'Failed to fetch event' });
  }
};

/** POST /v1/events/:id/submit — organiser submits DRAFT → PENDING_REVIEW; admin ?force=true → PUBLISHED. */
export const publishEvent = async (req: Request, res: Response) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const userId = req.user!.sub;
    const isAdmin = req.user!.role === 'ADMIN';
    const force = req.query.force === 'true';

    // Optional organiser notes accompany a review submission.
    const parse = (req as any).validatedBody
      ? { success: true as const, data: (req as any).validatedBody }
      : submitForReviewSchema.safeParse(req.body || {});
    const notes: string | undefined = parse.success ? parse.data?.notes : undefined;

    const existing = await prisma.event.findFirst({ where: { id, organizerId: userId } });
    if (!existing) {
      return res.status(404).json({ error: 'Event not found.' });
    }

    if (force) {
      if (!isAdmin) {
        return res.status(403).json({ error: 'Only admins can force-publish.' });
      }
      if (existing.status === 'PUBLISHED') {
        return res.status(200).json({ success: true, status: 'PUBLISHED', event: existing });
      }
      const published = await prisma.event.update({
        where: { id },
        data: {
          status: 'PUBLISHED',
          submittedForReviewAt: existing.submittedForReviewAt ?? new Date(),
          reviewedAt: new Date(),
          reviewedByUserId: userId,
          moderationNote: null,
        },
      });
      await invalidateEventCaches(id);
      logger.info({ eventId: id, reviewerId: userId }, 'Event force-published by admin');
      return res.status(200).json({ success: true, status: 'PUBLISHED', event: published });
    }

    if (existing.status !== 'DRAFT') {
      return res.status(409).json({ error: `Only a DRAFT can be submitted for review (current status: ${existing.status}).` });
    }

    // DRAFT → PENDING_REVIEW: stamp the queue time and keep the organiser's
    // notes for the reviewer. Any previous rejection reason is cleared so the
    // admin queue reflects the latest submission.
    const submitted = await prisma.event.update({
      where: { id },
      data: {
        status: 'PENDING_REVIEW',
        submittedForReviewAt: new Date(),
        moderationNote: notes ?? null,
        reviewedAt: null,
        reviewedByUserId: null,
      },
    });
    logger.info({ eventId: id, organizerId: userId }, 'Event submitted for admin review');
    return res.status(200).json({ success: true, status: 'PENDING_REVIEW', event: submitted });
  } catch (error) {
    logger.error({ err: error, path: req.path }, 'Publish event error');
    return res.status(500).json({ error: 'Failed to publish event.' });
  }
};

/** POST /v1/events/:id/moderate — ADMIN approves/rejects a PENDING_REVIEW event. */
export const moderateEvent = async (req: Request, res: Response) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = (req as any).validatedBody || moderationDecisionSchema.parse(req.body);

    const existing = await prisma.event.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    if (existing.status !== 'PENDING_REVIEW') {
      return res.status(409).json({ error: `Event is not awaiting review (current status: ${existing.status}).` });
    }

    if (data.decision === 'approve') {
      const published = await prisma.event.update({
        where: { id },
        data: {
          status: 'PUBLISHED',
          reviewedAt: new Date(),
          reviewedByUserId: req.user!.sub,
          moderationNote: null, // approval clears any prior rejection reason
        },
      });
      await invalidateEventCaches(id);
      logger.info({ eventId: id, reviewerId: req.user!.sub }, 'Event approved by admin');
      return res.status(200).json({ success: true, status: 'PUBLISHED', event: published });
    }

    // Rejection REQUIRES a reason — it is handed back to the organiser, who
    // must know what to fix before resubmitting.
    if (!data.reason || data.reason.trim().length < 3) {
      return res.status(400).json({ error: 'A rejection reason is required (min 3 characters).' });
    }

    const rejected = await prisma.event.update({
      where: { id },
      data: {
        status: 'DRAFT',
        reviewedAt: new Date(),
        reviewedByUserId: req.user!.sub,
        moderationNote: data.reason.trim(),
      },
    });
    await invalidateEventCaches(id);
    logger.info({ eventId: id, reviewerId: req.user!.sub, reason: data.reason }, 'Event rejected by admin — returned to DRAFT');
    return res.status(200).json({ success: true, status: 'DRAFT', reason: data.reason.trim(), event: rejected });
  } catch (error) {
    logger.error({ err: error, path: req.path }, 'Moderate event error');
    return res.status(500).json({ error: 'Failed to moderate event.' });
  }
};

/** POST /v1/events/:id/unpublish — organiser or admin pulls a live event back to DRAFT. */
export const unpublishEvent = async (req: Request, res: Response) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const userId = req.user!.sub;

    // Organisers can unpublish their own; admins can unpublish any.
    const where = req.user!.role === 'ADMIN' ? { id } : { id, organizerId: userId };
    const existing = await prisma.event.findFirst({ where });
    if (!existing) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    if (existing.status !== 'PUBLISHED') {
      return res.status(409).json({ error: `Only a PUBLISHED event can be unpublished (current status: ${existing.status}).` });
    }

    const draft = await prisma.event.update({ where: { id }, data: { status: 'DRAFT' } });
    await invalidateEventCaches(id);
    logger.info({ eventId: id }, 'Event unpublished — back to DRAFT');
    return res.status(200).json({ success: true, status: 'DRAFT', event: draft });
  } catch (error) {
    logger.error({ err: error, path: req.path }, 'Unpublish event error');
    return res.status(500).json({ error: 'Failed to unpublish event.' });
  }
};

/**
 * PATCH /v1/events/:id — organiser edits their own event content.
 *
 * Editable only while the event is DRAFT or PENDING_REVIEW: once it is live
 * (PUBLISHED) the essentials must not change silently under sold tickets;
 * the organiser unpublishes/re-submits instead. Editing a PENDING_REVIEW event
 * pulls it back to DRAFT so the reviewer sees the FINAL content on resubmit.
 */
export const updateEvent = async (req: Request, res: Response) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const userId = req.user!.sub;
    const data = (req as any).validatedBody || updateEventSchema.parse(req.body);

    const where = req.user!.role === 'ADMIN' ? { id } : { id, organizerId: userId };
    const existing = await prisma.event.findFirst({ where });
    if (!existing) {
      return res.status(404).json({ error: 'Event not found.' });
    }
    if (!['DRAFT', 'PENDING_REVIEW'].includes(existing.status)) {
      return res.status(409).json({
        error: `Only DRAFT or PENDING_REVIEW events can be edited (current status: ${existing.status}). Unpublish it first.`,
      });
    }

    // Schedule sanity: endDate (if provided) must be after the effective start.
    const effectiveStart = data.date ? new Date(data.date).getTime() : new Date(existing.date).getTime();
    if (data.endDate) {
      if (new Date(data.endDate).getTime() <= effectiveStart) {
        return res.status(400).json({ error: 'End date must be after the start date.' });
      }
    }

    const updated = await prisma.event.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.date !== undefined ? { date: new Date(data.date) } : {}),
        ...(data.endDate !== undefined ? { endDate: data.endDate ? new Date(data.endDate) : null } : {}),
        ...(data.location !== undefined ? { location: data.location } : {}),
        ...(data.latitude !== undefined ? { latitude: data.latitude } : {}),
        ...(data.longitude !== undefined ? { longitude: data.longitude } : {}),
        ...(data.category !== undefined ? { category: data.category } : {}),
        ...(data.coverImageUrl !== undefined ? { coverImageUrl: data.coverImageUrl } : {}),
        // Content changed → re-review required.
        ...(existing.status === 'PENDING_REVIEW' ? { status: 'DRAFT', submittedForReviewAt: null } : {}),
      },
    });

    await invalidateEventCaches(id);
    logger.info({ eventId: id, organizerId: userId, status: updated.status }, 'Event updated');
    return res.status(200).json({ success: true, event: updated });
  } catch (error: any) {
    if (error?.name === 'ZodError') {
      return res.status(400).json({ error: 'Invalid event update payload.' });
    }
    logger.error({ err: error, path: req.path }, 'Update event error');
    return res.status(500).json({ error: 'Failed to update event.' });
  }
};

/** GET /v1/events/mine — the authenticated organiser's own events, every status. */
export const getMyEvents = async (req: Request, res: Response) => {
  try {
    const me = req.user!.sub;
    const events = await prisma.event.findMany({
      where: { organizerId: me },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, title: true, status: true, date: true, endDate: true,
        category: true, ticketsSold: true, totalCapacity: true, grossRevenue: true,
        createdAt: true,
      },
    });
    return res.status(200).json({ success: true, events });
  } catch (error) {
    logger.error({ err: error, path: req.path }, 'Get my events error');
    return res.status(500).json({ error: 'Failed to load your events.' });
  }
};

/**
 * GET /v1/admin/events — admin moderation queue + event directory.
 * Query: status (default PENDING_REVIEW), page, limit.
 */
export const adminListEvents = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const rawStatus = typeof req.query.status === 'string' ? req.query.status : 'PENDING_REVIEW';
    // Validate against the enum: an unknown value must be a 400, not a Prisma
    // throw that surfaces as an opaque 500.
    const allowed = ['DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'CANCELLED', 'COMPLETED'] as const;
    if (!allowed.includes(rawStatus as (typeof allowed)[number])) {
      return res.status(400).json({ error: `Invalid status filter. Allowed: ${allowed.join(', ')}` });
    }
    const statusFilter = rawStatus as (typeof allowed)[number];
    const where = { status: statusFilter };

    const [events, total] = await Promise.all([
      prisma.event.findMany({
        where,
        // Reviewers work the queue oldest-submission-first; other views are
        // most-recent-first for convenience.
        orderBy: statusFilter === 'PENDING_REVIEW'
          ? { submittedForReviewAt: 'asc' }
          : { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true, title: true, status: true, date: true, category: true,
          organizerId: true, createdAt: true,
          submittedForReviewAt: true, reviewedAt: true, reviewedByUserId: true,
          moderationNote: true,
          organizer: { select: { id: true, name: true, email: true } },
        },
      }),
      prisma.event.count({ where }),
    ]);

    return res.status(200).json({
      success: true,
      data: events,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasMore: skip + events.length < total },
    });
  } catch (error) {
    logger.error({ err: error, path: req.path }, 'Admin list events error');
    return res.status(500).json({ error: 'Failed to list events.' });
  }
};

/** POST /v1/events/:id/unpublish — organiser or admin pulls a live event back to DRAFT. */
