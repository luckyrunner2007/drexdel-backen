import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * EVENT CREATION + PUBLICATION/MODERATION WORKFLOW TESTS (M9)
 * Covers the whole lifecycle through the real Express app:
 *  - creation lands in DRAFT by default; only ADMIN may publishImmediately
 *  - schedule sanity (future date, endDate after start)
 *  - discovery feed shows PUBLISHED only; getEventById 404s unpublished
 *  - submit (DRAFT → PENDING_REVIEW) with notes + queue stamp
 *  - admin approve (→ PUBLISHED + audit) / reject (→ DRAFT + reason required)
 *  - admin force-publish, unpublish, own-event edit rules, /events/mine
 *  - admin queue default PENDING_REVIEW (FIFO) + invalid status → 400
 *  - on-sale gate: seats cannot be reserved for a non-PUBLISHED event
 */

const mockStore = new Map<string, string>();

/**
 * Single Prisma mock shared by direct calls AND $transaction callbacks, so
 * `tx.event.create` assertions see the same jest.fn as `prisma.event.create`.
 * (Named with the `mock` prefix so jest.mock factories can reference it.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockPrisma: any = {
  user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  event: {
    create: jest.fn(),
    update: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  },
  ticketTier: { findFirst: jest.fn() },
  $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
};

const mockRedisStub = {
  isReady: true,
  get: jest.fn(async (k: string) => mockStore.get(k) ?? null),
  setEx: jest.fn(async (k: string, _ttl: number, v: string) => {
    mockStore.set(k, v);
    return 'OK';
  }),
  del: jest.fn(async (...keys: string[] | string[][]) => {
    const flat: string[] = (keys as any[]).flat();
    let n = 0;
    for (const k of flat) if (mockStore.delete(k)) n++;
    return n;
  }),
  keys: jest.fn(async (pattern: string) => {
    const prefix = pattern.replace(/\*$/, '');
    return [...mockStore.keys()].filter((k) => k.startsWith(prefix));
  }),
  incr: jest.fn(async (k: string) => {
    const c = (parseInt(mockStore.get(k) || '0', 10) || 0) + 1;
    mockStore.set(k, String(c));
    return c;
  }),
  // Atomic counters used by the ticket-hold service.
  incrBy: jest.fn(async (k: string, delta: number) => {
    const next = (parseInt(mockStore.get(k) || '0', 10) || 0) + delta;
    mockStore.set(k, String(next));
    return next;
  }),
  decrBy: jest.fn(async (k: string, delta: number) => {
    const next = (parseInt(mockStore.get(k) || '0', 10) || 0) - delta;
    mockStore.set(k, String(next));
    return next;
  }),
  pExpire: jest.fn(async () => 1),
  pTTL: jest.fn(async () => 900000),
  expire: jest.fn(async (_k: string, _ttl: number) => 1),
  ttl: jest.fn(async () => 900),
  ping: jest.fn(async () => 'PONG'),
};

jest.mock('../src/config/db', () => ({
  prisma: mockPrisma,
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/config/redis', () => ({
  cacheGet: (k: string) => mockRedisStub.get(k),
  cacheSet: (k: string, v: string, ttl: number) => mockRedisStub.setEx(k, ttl, v),
  cacheDelete: (k: string) => mockRedisStub.del(k),
  // Mirrors the production atomic-counter helpers so the ticket-hold path is
  // genuinely exercised instead of silently degrading.
  cacheIncrBy: async (k: string, delta: number, ttl: number) => {
    const v = await mockRedisStub.incrBy(k, delta);
    if (ttl > 0) await mockRedisStub.expire(k, ttl);
    return v;
  },
  cacheDecrBy: async (k: string, delta: number) => mockRedisStub.decrBy(k, delta),
  cacheGetWithStatus: async (k: string) => ({ status: 'ok' as const, value: await mockRedisStub.get(k) }),
  getRedisClient: jest.fn(async () => mockRedisStub),
  getRedisConnection: jest.fn(() => ({ host: 'localhost', port: 6379, maxRetriesPerRequest: null })),
  closeRedis: jest.fn(async () => undefined),
  checkRedisHealth: jest.fn(async () => ({ healthy: true })),
}));

jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: {
    storage: { from: jest.fn().mockReturnValue({ upload: jest.fn(), getPublicUrl: jest.fn() }) },
    from: jest.fn().mockReturnValue({ select: jest.fn() }),
  },
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
}));

jest.mock('bcrypt', () => ({
  __esModule: true,
  default: { compare: jest.fn().mockResolvedValue(true), hash: jest.fn().mockResolvedValue('hashed') },
}));

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
process.env.NODE_ENV = 'test';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

const TEST_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

const organizer = { id: 'org-1', role: 'ORGANISER' };
const casual = { id: 'casual-1', role: 'CASUAL' };
const admin = { id: 'admin-1', role: 'ADMIN' };

function tokenFor(u: { id: string; role: string; tokenVersion?: number }): string {
  return `Bearer ${jwt.sign({ sub: u.id, role: u.role, ver: u.tokenVersion ?? 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;
}

/** requireAuth resolves the caller (role + version + lock state). */
function asUser(u: { id: string; role: string; tokenVersion?: number; isAccountLocked?: boolean }) {
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({
    id: u.id,
    role: u.role,
    tokenVersion: u.tokenVersion ?? 0,
    isAccountLocked: u.isAccountLocked ?? false,
  });
}

const futureDate = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
const laterDate = new Date(Date.now() + 8 * 24 * 3600 * 1000).toISOString();

const createPayload = () => ({
  title: 'Kigali Tech Night',
  description: 'An evening of talks and demos for the local developer community.',
  date: futureDate,
  location: 'Norrsken House, Kigali',
  category: 'ai_conference',
  ticketTiers: [{ name: 'General', price: 5000, currency: 'RWF', totalAllocation: 100 }],
});

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  (prisma.event.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.event.count as jest.Mock).mockResolvedValue(0);
});

describe('event creation — publication policy', () => {
  it('creates a DRAFT by default (needs moderation) and never touches the feed', async () => {
    asUser(casual);
    (prisma.event.create as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'DRAFT' });

    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(casual))
      .send(createPayload());

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('DRAFT');
    const data = (prisma.event.create as jest.Mock).mock.calls[0][0].data;
    expect(data.status).toBe('DRAFT');
    expect(data.organizerId).toBe(casual.id);
    expect(data.totalCapacity).toBe(100);
  });

  it('rejects publishImmediately from a non-admin (403) — no self-publishing', async () => {
    asUser(casual);
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(casual))
      .send({ ...createPayload(), publishImmediately: true });

    expect(res.status).toBe(403);
    expect(prisma.event.create).not.toHaveBeenCalled();
  });

  it('lets an ADMIN publish immediately', async () => {
    asUser(admin);
    (prisma.event.create as jest.Mock).mockResolvedValue({ id: 'evt-2', status: 'PUBLISHED' });

    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(admin))
      .send({ ...createPayload(), publishImmediately: true });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('PUBLISHED');
  });

  it('requires authentication', async () => {
    const res = await request(app).post('/v1/events/create').send(createPayload());
    expect(res.status).toBe(401);
  });

  it('rejects a past event date (schedule sanity)', async () => {
    asUser(organizer);
    const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(organizer))
      .send({ ...createPayload(), date: past });
    expect(res.status).toBe(400);
  });

  it('rejects an endDate before the start date', async () => {
    asUser(organizer);
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(organizer))
      .send({ ...createPayload(), date: laterDate, endDate: futureDate });
    expect(res.status).toBe(400);
  });

  it('requires at least one ticket tier', async () => {
    asUser(organizer);
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', tokenFor(organizer))
      .send({ ...createPayload(), ticketTiers: [] });
    expect(res.status).toBe(400);
  });
});

describe('discovery visibility of unpublished events', () => {
  it('the public feed queries PUBLISHED only by default', async () => {
    await request(app).get('/v1/events');
    const where = (prisma.event.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.status).toBe('PUBLISHED');
  });

  it('getEventById 404s an unpublished event (never publicly reachable)', async () => {
    (prisma.event.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app).get('/v1/events/evt-draft');
    expect(res.status).toBe(404);
    const where = (prisma.event.findFirst as jest.Mock).mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['PUBLISHED', 'COMPLETED'] });
  });
});

describe('submit for review (DRAFT → PENDING_REVIEW)', () => {
  it('stamps the queue time, stores organiser notes, clears prior review data', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: organizer.id, status: 'DRAFT' });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PENDING_REVIEW' });

    const res = await request(app)
      .post('/v1/events/evt-1/submit')
      .set('Authorization', tokenFor(organizer))
      .send({ notes: 'All permissions secured.' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('PENDING_REVIEW');
    const data = (prisma.event.update as jest.Mock).mock.calls[0][0].data;
    expect(data.status).toBe('PENDING_REVIEW');
    expect(data.submittedForReviewAt).toBeInstanceOf(Date);
    expect(data.moderationNote).toBe('All permissions secured.');
    expect(data.reviewedAt).toBeNull();
    expect(data.reviewedByUserId).toBeNull();
  });

  it('refuses to submit an event that is not the caller\'s (404)', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app)
      .post('/v1/events/someone-elses/submit')
      .set('Authorization', tokenFor(organizer))
      .send({});
    expect(res.status).toBe(404);
  });

  it('refuses to re-submit a non-DRAFT event (409)', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: organizer.id, status: 'PUBLISHED' });
    const res = await request(app)
      .post('/v1/events/evt-1/submit')
      .set('Authorization', tokenFor(organizer))
      .send({});
    expect(res.status).toBe(409);
  });
});

describe('admin moderation', () => {
  it('approve → PUBLISHED with review audit + full cache invalidation', async () => {
    asUser(admin);
    (prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PENDING_REVIEW' });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PUBLISHED' });
    mockStore.set('event:evt-1', 'stale-detail');
    mockStore.set('events:list:v2:1:20:PUBLISHED:all:noq:upcoming:geo:geo:50:all:all', 'stale-list');

    const res = await request(app)
      .post('/v1/events/evt-1/moderate')
      .set('Authorization', tokenFor(admin))
      .send({ decision: 'approve' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('PUBLISHED');
    const data = (prisma.event.update as jest.Mock).mock.calls[0][0].data;
    expect(data.status).toBe('PUBLISHED');
    expect(data.reviewedAt).toBeInstanceOf(Date);
    expect(data.reviewedByUserId).toBe(admin.id);
    expect(data.moderationNote).toBeNull();
    // Both the detail entry and the list pages are dropped.
    expect(mockStore.has('event:evt-1')).toBe(false);
    expect(mockStore.has('events:list:v2:1:20:PUBLISHED:all:noq:upcoming:geo:geo:50:all:all')).toBe(false);
  });

  it('reject → DRAFT with the reason persisted for the organiser', async () => {
    asUser(admin);
    (prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PENDING_REVIEW' });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'DRAFT' });

    const res = await request(app)
      .post('/v1/events/evt-1/moderate')
      .set('Authorization', tokenFor(admin))
      .send({ decision: 'reject', reason: 'Ticket tiers missing VAT breakdown.' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DRAFT');
    expect(res.body.reason).toBe('Ticket tiers missing VAT breakdown.');
    const data = (prisma.event.update as jest.Mock).mock.calls[0][0].data;
    expect(data.status).toBe('DRAFT');
    expect(data.moderationNote).toBe('Ticket tiers missing VAT breakdown.');
    expect(data.reviewedByUserId).toBe(admin.id);
  });

  it('reject without a reason is refused (400) — organiser must be told why', async () => {
    asUser(admin);
    (prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PENDING_REVIEW' });
    const res = await request(app)
      .post('/v1/events/evt-1/moderate')
      .set('Authorization', tokenFor(admin))
      .send({ decision: 'reject' });
    expect(res.status).toBe(400);
    expect(prisma.event.update).not.toHaveBeenCalled();
  });

  it('moderating an event that is not awaiting review is refused (409)', async () => {
    asUser(admin);
    (prisma.event.findUnique as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PUBLISHED' });
    const res = await request(app)
      .post('/v1/events/evt-1/moderate')
      .set('Authorization', tokenFor(admin))
      .send({ decision: 'approve' });
    expect(res.status).toBe(409);
  });

  it('non-admins cannot moderate (403)', async () => {
    asUser(organizer);
    const res = await request(app)
      .post('/v1/events/evt-1/moderate')
      .set('Authorization', tokenFor(organizer))
      .send({ decision: 'approve' });
    expect(res.status).toBe(403);
  });

  it('admin force-publish skips review and records the reviewer', async () => {
    asUser(admin);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: admin.id, status: 'DRAFT', submittedForReviewAt: null });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PUBLISHED' });

    const res = await request(app)
      .post('/v1/events/evt-1/publish?force=true')
      .set('Authorization', tokenFor(admin))
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('PUBLISHED');
    expect((prisma.event.update as jest.Mock).mock.calls[0][0].data.reviewedByUserId).toBe(admin.id);
  });
});

describe('organiser lifecycle: unpublish, edit, my events', () => {
  it('unpublish pulls a live event back to DRAFT and clears caches', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: organizer.id, status: 'PUBLISHED' });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'DRAFT' });
    mockStore.set('event:evt-1', 'stale');

    const res = await request(app)
      .post('/v1/events/evt-1/unpublish')
      .set('Authorization', tokenFor(organizer))
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DRAFT');
    expect(mockStore.has('event:evt-1')).toBe(false);
  });

  it('editing a PENDING_REVIEW event returns it to DRAFT for re-review', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: organizer.id, status: 'PENDING_REVIEW', date: new Date(futureDate) });
    (prisma.event.update as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'DRAFT' });

    const res = await request(app)
      .patch('/v1/events/evt-1')
      .set('Authorization', tokenFor(organizer))
      .send({ title: 'Kigali Tech Night — Revised' });

    expect(res.status).toBe(200);
    const data = (prisma.event.update as jest.Mock).mock.calls[0][0].data;
    expect(data.title).toBe('Kigali Tech Night — Revised');
    expect(data.status).toBe('DRAFT');
    expect(data.submittedForReviewAt).toBeNull();
  });

  it('refuses to edit a live event (409) — no silent changes under sold tickets', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', organizerId: organizer.id, status: 'PUBLISHED', date: new Date(futureDate) });
    const res = await request(app)
      .patch('/v1/events/evt-1')
      .set('Authorization', tokenFor(organizer))
      .send({ title: 'Changed after sales' });
    expect(res.status).toBe(409);
  });

  it('refuses to edit someone else\'s event (404)', async () => {
    asUser(organizer);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app)
      .patch('/v1/events/not-mine')
      .set('Authorization', tokenFor(organizer))
      .send({ title: 'Hijack attempt' });
    expect(res.status).toBe(404);
  });

  it('GET /events/mine lists the caller\'s events in every status', async () => {
    asUser(organizer);
    (prisma.event.findMany as jest.Mock).mockResolvedValue([
      { id: 'evt-1', title: 'Draft one', status: 'DRAFT' },
      { id: 'evt-2', title: 'Live one', status: 'PUBLISHED' },
    ]);

    const res = await request(app)
      .get('/v1/events/mine')
      .set('Authorization', tokenFor(organizer));

    expect(res.status).toBe(200);
    expect(res.body.events).toHaveLength(2);
    expect((prisma.event.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ organizerId: organizer.id });
  });

  it('/events/mine is not shadowed by /events/:id', async () => {
    asUser(organizer);
    (prisma.event.findMany as jest.Mock).mockResolvedValue([]);
    const res = await request(app)
      .get('/v1/events/mine')
      .set('Authorization', tokenFor(organizer));
    // If shadowed, getEventById would run and 404 on id "mine".
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('events');
  });
});

describe('admin moderation queue', () => {
  it('defaults to PENDING_REVIEW, FIFO by submission, with organiser contact info', async () => {
    asUser(admin);
    (prisma.event.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.event.count as jest.Mock).mockResolvedValue(0);

    const res = await request(app)
      .get('/v1/admin/events')
      .set('Authorization', tokenFor(admin));

    expect(res.status).toBe(200);
    const args = (prisma.event.findMany as jest.Mock).mock.calls[0][0];
    expect(args.where).toEqual({ status: 'PENDING_REVIEW' });
    expect(args.orderBy).toEqual({ submittedForReviewAt: 'asc' });
    expect(args.select.organizer).toBeDefined();
  });

  it('an invalid status filter is a 400, not an opaque 500', async () => {
    asUser(admin);
    const res = await request(app)
      .get('/v1/admin/events?status=BOGUS')
      .set('Authorization', tokenFor(admin));
    expect(res.status).toBe(400);
  });

  it('non-admins cannot read the queue (403)', async () => {
    asUser(organizer);
    const res = await request(app)
      .get('/v1/admin/events')
      .set('Authorization', tokenFor(organizer));
    expect(res.status).toBe(403);
  });
});

describe('on-sale gate for ticket reservation', () => {
  it('refuses to hold seats for a PENDING_REVIEW event (409)', async () => {
    asUser(casual);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PENDING_REVIEW' });

    const res = await request(app)
      .post('/v1/events/evt-1/reserve')
      .set('Authorization', tokenFor(casual))
      .send({ tierId: 'tier-1', quantity: 1 });

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('not on sale');
    expect(prisma.ticketTier.findFirst).not.toHaveBeenCalled();
  });

  it('allows a hold for a PUBLISHED event', async () => {
    asUser(casual);
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt-1', status: 'PUBLISHED' });
    (prisma.ticketTier.findFirst as jest.Mock).mockResolvedValue({ id: 'tier-1', totalAllocation: 100, ticketsSold: 10 });

    const res = await request(app)
      .post('/v1/events/evt-1/reserve')
      .set('Authorization', tokenFor(casual))
      .send({ tierId: 'tier-1', quantity: 2 });

    expect(res.status).toBe(200);
    expect(res.body.held).toBe(2);
    // 90 unsold (100 - 10) minus the 2 now held by this buyer.
    expect(res.body.remainingAllocation).toBe(88);
    // The hold is recorded against the buyer so it can be released precisely,
    // plus an aggregate counter shared with other concurrent buyers.
    expect(mockStore.get('hold:tier-1:casual-1')).toBe('2');
    expect(mockStore.get('hold:tier-1:busy')).toBe('2');
  });
});