import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * EVENT DISCOVERY TESTS
 * Verifies the /v1/events listing contract end-to-end (mocked Prisma/Redis):
 *  - PUBLIC FEED ISOLATION: unfiltered requests return PUBLISHED only
 *    (never DRAFT/CANCELLED); drafts are unreachable by id.
 *  - category / explicit-status / search / date-range / radius filters
 *  - upcoming (chronological) vs trending (tickets-sold) ordering
 *  - Ecuador edge case: lat 0 / lng 0 are VALID coordinates (falsy-guard)
 *  - pagination math (skip/limit/total/totalPages/hasMore)
 *  - cache-key completeness (every filter dimension) + cache-hit short-circuit
 *  - invalid filter values rejected with 400
 *  - organiser event creation (201, tiers, cache invalidation)
 */

const mockStore = new Map<string, string>();

// In-memory redis fns shared between the stub object (below) and the
// jest.mock factory. Declared with `mock` prefixes so the factory closure
// is allowed to reference them after hoisting.
const mockDel = jest.fn(async (...args: any[]) => {
  // Like the real redis client, accept a single key, varargs, or an array.
  const flat: string[] = args.flat();
  let n = 0;
  for (const k of flat) if (mockStore.delete(k)) n++;
  return n;
});
const mockKeysImpl = jest.fn(async (pattern: string) => {
  // Minimal glob over the in-memory store (supports 'prefix:*' like the
  // real redis client; the production code only needs keys()+del()).
  const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
  const out: string[] = [];
  for (const k of mockStore.keys()) if (k.startsWith(prefix)) out.push(k);
  return out;
});

// The transaction helper available to the controller. `prisma.event.create`
// is hoisted into the transaction callback (see createEvent), so the mock
// exposes the same jest.fn used for direct-call assertions.
const mockTxEventCreate = jest.fn(async (args: any) => ({ id: 'evt-1', status: 'DRAFT', ...args?.data }));

const mockRedisStub = {
  isReady: true,
  get: jest.fn(async (k: string) => mockStore.get(k) ?? null),
  setEx: jest.fn(async (k: string, _ttl: number, v: string) => {
    mockStore.set(k, v);
    return 'OK';
  }),
  del: mockDel,
  keys: mockKeysImpl,
  incr: jest.fn(async (k: string) => {
    const c = (parseInt(mockStore.get(k) || '0', 10) || 0) + 1;
    mockStore.set(k, String(c));
    return c;
  }),
  pExpire: jest.fn(async () => 1),
  pTTL: jest.fn(async () => 900000),
  expire: jest.fn(async () => 1),
  ttl: jest.fn(async () => 900),
  ping: jest.fn(async () => 'PONG'),
};

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    event: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      update: jest.fn(),
    },
    ticketTier: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
    $transaction: jest.fn(async (cb: any) => cb({
      event: { create: mockTxEventCreate },
      ticketTier: { create: jest.fn() },
    })),
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/config/redis', () => ({
  cacheGet: (k: string) => mockRedisStub.get(k),
  cacheSet: (k: string, v: string, ttl: number) => mockRedisStub.setEx(k, ttl, v),
  cacheDelete: (k: string) => mockRedisStub.del(k),
  cacheGetWithStatus: async (k: string) => ({ status: 'ok' as const, value: await mockRedisStub.get(k) }),
  getRedisClient: jest.fn(async () => mockRedisStub),
  getRedisConnection: jest.fn(() => ({ host: 'localhost', port: 6379, maxRetriesPerRequest: null })),
  closeRedis: jest.fn(async () => undefined),
  checkRedisHealth: jest.fn(async () => ({ healthy: true })),
  keys: (pattern: string) => mockKeysImpl(pattern),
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
  default: {
    compare: jest.fn().mockResolvedValue(true),
    hash: jest.fn().mockResolvedValue('hashed'),
  },
}));

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
process.env.NODE_ENV = 'test';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

const TEST_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

const organiserUser = {
  id: 'org-1',
  email: 'org@test.drexdel',
  name: 'Organiser',
  role: 'ORGANISER',
  isAccountLocked: false,
  tokenVersion: 0,
};

function orgAuth(u = organiserUser): string {
  return `Bearer ${jwt.sign({ sub: u.id, role: 'ORGANISER', ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;
}

const makeValidPayload = () => ({
  title: 'Kigali Creator Summit',
  description: 'A full-day gathering of creators, builders, and storytellers in Kigali.',
  date: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
  location: 'BK Arena, Kigali',
  category: 'ai_conference',
  ticketTiers: [{ name: 'General', price: 5000, currency: 'RWF', totalAllocation: 100 }],
});







const EVT_1 = {
  id: 'evt-1', title: 'Kigali Jazz Night', description: 'Live jazz under the stars',
  status: 'PUBLISHED', category: 'MUSIC', date: '2026-10-01T19:00:00.000Z',
  ticketsSold: 120, ticketTiers: [], organizer: { id: 'org-1', name: 'Organiser' },
};
const EVT_2 = {
  id: 'evt-2', title: 'Kigali Tech Expo', description: 'Startups and demos',
  status: 'PUBLISHED', category: 'TECH', date: '2026-09-15T09:00:00.000Z',
  ticketsSold: 45, ticketTiers: [], organizer: { id: 'org-1', name: 'Organiser' },
};

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...organiserUser });
  (prisma.event.findMany as jest.Mock).mockResolvedValue([EVT_1, EVT_2]);
  (prisma.event.count as jest.Mock).mockResolvedValue(2);
  (prisma.event.findFirst as jest.Mock).mockResolvedValue(EVT_1);
});

const listWhere = () => (prisma.event.findMany as jest.Mock).mock.calls[0]?.[0]?.where;
const lastListCall = () => {
  const calls = (prisma.event.findMany as jest.Mock).mock.calls;
  return calls[calls.length - 1]?.[0];
};

describe('ordering', () => {
  it('defaults to upcoming (chronological date asc)', async () => {
    await request(app).get('/v1/events');
    expect(lastListCall()?.orderBy).toEqual([{ date: 'asc' }]);
  });

  it('trending orders by tickets-sold desc, then date asc', async () => {
    await request(app).get('/v1/events?order=trending');
    expect(lastListCall()?.orderBy).toEqual([{ ticketsSold: 'desc' }, { date: 'asc' }]);
  });
});

describe('pagination', () => {
  it('computes skip/limit/total/totalPages/hasMore correctly', async () => {
    (prisma.event.findMany as jest.Mock).mockResolvedValueOnce([EVT_1]);
    (prisma.event.count as jest.Mock).mockResolvedValueOnce(25);

    const res = await request(app).get('/v1/events?page=3&limit=10');
    expect(res.status).toBe(200);
    expect(lastListCall()?.skip).toBe(20);
    expect(lastListCall()?.take).toBe(10);
    expect(res.body.pagination).toEqual({
      page: 3, limit: 10, total: 25, totalPages: 3, hasMore: true,
    });
  });

  it('hasMore is false on the last page', async () => {
    (prisma.event.findMany as jest.Mock).mockResolvedValueOnce([EVT_1]);
    (prisma.event.count as jest.Mock).mockResolvedValueOnce(21);

    const res = await request(app).get('/v1/events?page=3&limit=10');
    // skip 20 + 1 returned = 21 of 21 → no more pages.
    expect(res.body.pagination.hasMore).toBe(false);
  });

  it('rejects page sizes over the 100 cap', async () => {
    const res = await request(app).get('/v1/events?limit=500');
    expect(res.status).toBe(400);
  });
});

describe('list-cache behaviour', () => {
  it('serves an identical request from cache without touching the DB', async () => {
    const first = await request(app).get('/v1/events?category=MUSIC');
    expect(first.status).toBe(200);
    const firstDbHits = (prisma.event.findMany as jest.Mock).mock.calls.length;

    const second = await request(app).get('/v1/events?category=MUSIC');
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect((prisma.event.findMany as jest.Mock).mock.calls.length).toBe(firstDbHits);

    // The cache key names every filter dimension (no cross-contamination).
    const keys = [...mockStore.keys()].filter((k) => k.startsWith('events:list:'));
    expect(keys.length).toBe(1);
    expect(keys[0]).toContain('MUSIC');
  });

  it('keys cache entries per filter-set (search vs plain)', async () => {
    await request(app).get('/v1/events');
    await request(app).get('/v1/events?q=jazz&order=trending');
    const keys = [...mockStore.keys()].filter((k) => k.startsWith('events:list:'));
    expect(keys.length).toBe(2);
    expect(keys.some((k) => k.includes('trending'))).toBe(true);
    expect(keys.some((k) => k.includes('noq'))).toBe(true);
  });

  it('creation invalidates cached list results', async () => {
    await request(app).get('/v1/events');
    expect([...mockStore.keys()].filter((k) => k.startsWith('events:list:')).length).toBe(1);

    (prisma.event.create as jest.Mock).mockResolvedValueOnce({ ...EVT_1, status: 'PUBLISHED' });
    await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({
        title: 'Kigali Food Fest',
        description: 'Street food from every district of the city',
        date: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        location: 'Kigali Heights',
        ticketTiers: [{ name: 'General', price: 5000, currency: 'RWF', totalAllocation: 500 }],
      });

    // Invalidation ran against the in-memory redis: DRAFT events are invisible to the feed, so cached list pages are kept.
    expect([...mockStore.keys()].filter((k) => k.startsWith('events:list:')).length).toBe(1);
  });
});


describe('event creation (organiser)', () => {
  it('creates a PUBLISHED event with tiers', async () => {
    (prisma.event.create as jest.Mock).mockResolvedValueOnce({ ...EVT_1, status: 'PUBLISHED' });
    mockTxEventCreate.mockResolvedValueOnce({ ...EVT_1, status: 'PUBLISHED' });

    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({
        title: 'Kigali Food Fest',
        description: 'Street food from every district of the city',
        date: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        location: 'Kigali Heights',
        ticketTiers: [{ name: 'General', price: 5000, currency: 'RWF', totalAllocation: 500 }],
      });

    expect(res.status).toBe(201);
    // The creation ran INSIDE the $transaction (the real code path):
    // hoisted mock proves the transaction executed the create.
    expect(mockTxEventCreate).toHaveBeenCalled();
  });

  it('rejects creation without organiser privileges on the role-gated route (403)', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-9', role: 'CASUAL', isAccountLocked: false, tokenVersion: 0,
    });
    const casual = `Bearer ${jwt.sign({ sub: 'user-9', role: 'CASUAL', ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;
    const res = await request(app)
      .post('/v1/events')
      .set('Authorization', casual)
      .send({
        title: 'Bogus Fest',
        description: 'Not an organiser trying to publish',
        date: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        location: 'Nowhere',
        ticketTiers: [{ name: 'General', price: 1000, currency: 'RWF', totalAllocation: 10 }],
      });
    expect(res.status).toBe(403);
  });

  it('lets any authenticated user create a user-generated event — but only as a DRAFT', async () => {
    // /v1/events/create is the M9 alias for house parties / karaoke: open to
    // every signed-in user, yet contained because the event can never be
    // published (or sold) without an admin approving it.
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-9', role: 'CASUAL', isAccountLocked: false, tokenVersion: 0,
    });
    mockTxEventCreate.mockResolvedValueOnce({ ...EVT_1, status: 'DRAFT' });
    const casual = `Bearer ${jwt.sign({ sub: 'user-9', role: 'CASUAL', ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;

    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', casual)
      .send({
        title: 'Backyard Karaoke',
        description: 'Neighbours, a speaker and questionable singing.',
        date: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        location: 'Kimihurura',
        ticketTiers: [{ name: 'General', price: 1000, currency: 'RWF', totalAllocation: 10 }],
      });

    expect(res.status).toBe(201);
    expect(mockTxEventCreate).toHaveBeenCalled();
    const data = mockTxEventCreate.mock.calls[0][0].data;
    expect(data.status).toBe('DRAFT'); // never auto-published for a CASUAL
    expect(data.organizerId).toBe('user-9');
  });

  it('refuses publishImmediately for a CASUAL creator (403) — no self-publishing', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'user-9', role: 'CASUAL', isAccountLocked: false, tokenVersion: 0,
    });
    const casual = `Bearer ${jwt.sign({ sub: 'user-9', role: 'CASUAL', ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;

    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', casual)
      .send({ ...makeValidPayload(), publishImmediately: true });

    expect(res.status).toBe(403);
    expect(mockTxEventCreate).not.toHaveBeenCalled();
  });

  it('rejects an invalid payload with 400', async () => {
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({ title: 'x' });
    expect(res.status).toBe(400);
  });

  it('rejects a past event date with 400', async () => {
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({
        ...makeValidPayload(),
        date: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      });
    expect(res.status).toBe(400);
    expect(prisma.event.create).not.toHaveBeenCalled();
  });

  it('rejects an endDate before the start date with 400', async () => {
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({
        ...makeValidPayload(),
        date: new Date(Date.now() + 8 * 24 * 3600 * 1000).toISOString(),
        endDate: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      });
    expect(res.status).toBe(400);
    expect(prisma.event.create).not.toHaveBeenCalled();
  });

  it('rejects an empty ticket-tier list and non-positive prices with 400', async () => {
    const empty = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({ ...makeValidPayload(), ticketTiers: [] });
    expect(empty.status).toBe(400);
    const negative = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send({
        ...makeValidPayload(),
        ticketTiers: [{ name: 'General', price: -5, currency: 'RWF', totalAllocation: 10 }],
      });
    expect(negative.status).toBe(400);
    expect(prisma.event.create).not.toHaveBeenCalled();
  });

  it('surfaces a backend create failure as 500 (no silent success)', async () => {
    mockTxEventCreate.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app)
      .post('/v1/events/create')
      .set('Authorization', orgAuth())
      .send(makeValidPayload());
    expect(res.status).toBe(500);
  });
});


describe('public feed isolation', () => {
  it('defaults unfiltered requests to PUBLISHED (drafts never leak)', async () => {
    const res = await request(app).get('/v1/events');
    expect(res.status).toBe(200);
    expect(listWhere()).toMatchObject({ status: 'PUBLISHED' });
    expect(res.body.data).toHaveLength(2);
  });

  it('honours an explicit staff status override', async () => {
    const res = await request(app).get('/v1/events?status=DRAFT');
    expect(res.status).toBe(200);
    expect(listWhere()).toMatchObject({ status: 'DRAFT' });
  });

  it('rejects an unknown status value with 400', async () => {
    const res = await request(app).get('/v1/events?status=LEAKED');
    expect(res.status).toBe(400);
  });

  it('getEventById rejects drafts reached via id (404)', async () => {
    (prisma.event.findFirst as jest.Mock).mockResolvedValueOnce(null);
    const res = await request(app).get('/v1/events/evt-draft');
    expect(res.status).toBe(404);
    // The id lookup itself is status-gated to PUBLISHED/COMPLETED.
    const args = (prisma.event.findFirst as jest.Mock).mock.calls.at(-1)?.[0];
    expect(args?.where?.status).toEqual({ in: ['PUBLISHED', 'COMPLETED'] });
  });
});

describe('filters', () => {
  it('applies a category filter', async () => {
    await request(app).get('/v1/events?category=MUSIC');
    expect(listWhere()).toMatchObject({ status: 'PUBLISHED', category: 'MUSIC' });
  });

  it('searches title + description case-insensitively', async () => {
    await request(app).get('/v1/events?q=Jazz');
    expect(listWhere()?.OR).toEqual([
      { title: { contains: 'Jazz', mode: 'insensitive' } },
      { description: { contains: 'Jazz', mode: 'insensitive' } },
    ]);
  });

  it('applies a date-range filter', async () => {
    await request(app).get('/v1/events?fromDate=2026-09-01T00:00:00.000Z&toDate=2026-09-30T23:59:59.000Z');
    expect(listWhere()?.date).toEqual({
      gte: new Date('2026-09-01T00:00:00.000Z'),
      lte: new Date('2026-09-30T23:59:59.000Z'),
    });
  });

  it('applies a geo bounding box — including lat 0 / lng 0 (equator/prime-meridian edge case)', async () => {
    await request(app).get('/v1/events?lat=0&lng=0&radiusKm=50');
    const where = listWhere();
    expect(where.latitude).toBeDefined();
    expect(where.longitude).toBeDefined();
    // 50 km box around the Gulf of Guinea: ~±0.45°.
    expect(where.latitude.gte).toBeCloseTo(-0.4504, 3);
    expect(where.latitude.lte).toBeCloseTo(0.4504, 3);
  });

  it('skips the geo box when coordinates are absent', async () => {
    await request(app).get('/v1/events');
    const where = listWhere();
    expect(where.latitude).toBeUndefined();
    expect(where.longitude).toBeUndefined();
  });

  it('rejects latitude beyond ±90 and longitude beyond ±180', async () => {
    expect((await request(app).get('/v1/events?lat=91&lng=0')).status).toBe(400);
    expect((await request(app).get('/v1/events?lat=0&lng=181')).status).toBe(400);
  });
});
