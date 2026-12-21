/**
 * PROJECT DREXDEL - EVENT RESERVATION / SEAT-HOLD CONCURRENCY TESTS
 * FILE: __tests__/eventReservation.test.ts
 *
 * Verifies the Redis short-lived hold that protects the checkout window, under
 * real concurrency rather than sequential happy-path calls:
 *
 *  - availability pre-check (allocation - sold - held)
 *  - ATOMIC hold acquisition: N simultaneous buyers racing for the last seat
 *    produce exactly ONE winner (the old read-modify-write counter let every
 *    racing buyer see "0 held" and all of them succeed)
 *  - per-buyer idempotency: re-reserving replaces a buyer's own slice instead
 *    of double-counting and dead-locking inventory
 *  - per-buyer release: abandoning frees ONLY that buyer's seats
 *  - hold release on ticket issuance (success) and on issuance failure
 *  - tier/event scoping, on-sale gate, and graceful Redis-outage degradation
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockStore = new Map<string, string>();

/** Mirror of the real client surface the hold + reserve paths touch. */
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
  // Atomic counters — the heart of the concurrency guarantee. Node runs them
  // without an internal await, so the read+write cannot interleave.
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
  incr: jest.fn(async (k: string) => {
    const c = (parseInt(mockStore.get(k) || '0', 10) || 0) + 1;
    mockStore.set(k, String(c));
    return c;
  }),
  expire: jest.fn(async (_k: string, _ttl: number) => 1),
  pExpire: jest.fn(async () => 1),
  pTTL: jest.fn(async () => 900000),
  ttl: jest.fn(async () => 900),
  ping: jest.fn(async () => 'PONG'),
};

// Toggle so a test can simulate Redis being unavailable.
let mockRedisAvailable = true;

jest.mock('../src/config/redis', () => ({
  cacheGet: async (k: string) => (mockRedisAvailable ? mockRedisStub.get(k) : null),
  cacheSet: async (k: string, v: string, ttl: number) => {
    if (!mockRedisAvailable) return;
    await mockRedisStub.setEx(k, ttl, v);
  },
  cacheDelete: async (k: string) => {
    if (!mockRedisAvailable) return;
    await mockRedisStub.del(k);
  },
  // Mirrors the production helper: null when Redis is unreachable.
  cacheIncrBy: async (k: string, delta: number, ttl: number) => {
    if (!mockRedisAvailable) return null;
    const v = await mockRedisStub.incrBy(k, delta);
    if (ttl > 0) await mockRedisStub.expire(k, ttl);
    return v;
  },
  cacheDecrBy: async (k: string, delta: number) => {
    if (!mockRedisAvailable) return null;
    return mockRedisStub.decrBy(k, delta);
  },
  cacheGetWithStatus: async (k: string) => ({ status: 'ok' as const, value: await mockRedisStub.get(k) }),
  getRedisClient: jest.fn(async () => (mockRedisAvailable ? mockRedisStub : null)),
  getRedisConnection: jest.fn(() => ({ host: 'localhost', port: 6379, maxRetriesPerRequest: null })),
  closeRedis: jest.fn(async () => undefined),
  checkRedisHealth: jest.fn(async () => ({ healthy: mockRedisAvailable })),
}));

const mockAdd = jest.fn();
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: mockAdd })),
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

jest.mock('../src/services/payment/gatewayFactory', () => ({
  cardGateway: { constructWebhookEvent: jest.fn(), createPaymentIntent: jest.fn() },
  paypalGateway: {},
  mtnMoMoGateway: {},
  airtelGateway: {},
  defaultPaymentProvider: 'stripe',
}));

// Event + tier fixtures. Allocation 5 so a race for the last seats is easy to
// reason about; `ticketsSold` is mutated by issueTicket inside the transaction.
let tier: any;
let event: any;

const mockPrisma: any = {
  user: { findUnique: jest.fn() },
  event: {
    findFirst: jest.fn(async () => event),
    update: jest.fn(async () => ({})),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  },
  ticketTier: {
    findFirst: jest.fn(async () => tier),
    findUnique: jest.fn(async () => tier),
    updateMany: jest.fn(),
  },
  ticket: { create: jest.fn(async () => ({ id: 'tkt-1' })) },
  payment: { findUnique: jest.fn(), update: jest.fn(async () => ({})) },
};

mockPrisma.$transaction = jest.fn(async (cb: any) => cb(mockPrisma));

jest.mock('../src/config/db', () => ({
  prisma: mockPrisma,
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
process.env.NODE_ENV = 'test';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { paymentController } = require('../src/controllers/paymentController');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { acquireHold } = require('../src/services/ticketHold');

const TEST_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

const buyer = (userId: string) => ({
  id: userId,
  role: 'CASUAL',
  isAccountLocked: false,
  tokenVersion: 0,
});

function authFor(userId: string, role = 'CASUAL'): string {
  return `Bearer ${jwt.sign({ sub: userId, role, ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;
}

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  mockRedisAvailable = true;
  tier = { id: 'tier-1', eventId: 'evt-1', totalAllocation: 5, ticketsSold: 0, isActive: true };
  event = { id: 'evt-1', status: 'PUBLISHED' };

  // Re-establish EVERY implementation explicitly: jest.clearAllMocks() only
  // clears call history, so a mockImplementation installed inside one test
  // (e.g. the per-tier lookup) would otherwise leak into later tests.
  // The lookup mocks are lazy (`() => tier`) so individual tests can still
  // swap the fixture (e.g. set `tier = null` to simulate a foreign tier).
  mockPrisma.user.findUnique.mockImplementation(async ({ where }: any) => buyer(where.id));
  mockPrisma.event.findFirst.mockImplementation(async () => event);
  mockPrisma.event.update.mockResolvedValue({});
  mockPrisma.ticketTier.findFirst.mockImplementation(async () => tier);
  mockPrisma.ticketTier.findUnique.mockImplementation(async () => tier);
  mockPrisma.ticketTier.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.ticket.create.mockResolvedValue({ id: 'tkt-1' });
  mockPrisma.payment.findUnique.mockResolvedValue(null);
  mockPrisma.payment.update.mockResolvedValue({});
  mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
});

const busyKey = 'hold:tier-1:busy';
const buyerKey = (u: string) => `hold:tier-1:${u}`;

const reserve = (userId: string, quantity: number, eventId = 'evt-1') =>
  request(app)
    .post(`/v1/events/${eventId}/reserve`)
    .set('Authorization', authFor(userId))
    .send({ tierId: 'tier-1', quantity });

const release = (userId: string, eventId = 'evt-1') =>
  request(app)
    .post(`/v1/events/${eventId}/release`)
    .set('Authorization', authFor(userId))
    .send({ tierId: 'tier-1' });

describe('reserve — availability pre-check', () => {
  it('holds the requested seats and reports the remaining allocation', async () => {
    const res = await reserve('user-a', 2);

    expect(res.status).toBe(200);
    expect(res.body.held).toBe(2);
    expect(res.body.remainingAllocation).toBe(3); // 5 - 2 held
    expect(mockStore.get(busyKey)).toBe('2');
    expect(mockStore.get(buyerKey('user-a'))).toBe('2');
  });

  it('refuses when the request exceeds the unsold allocation (409) without holding anything', async () => {
    tier.ticketsSold = 4; // only 1 left

    const res = await reserve('user-a', 2);

    expect(res.status).toBe(409);
    expect(res.body.remainingAllocation).toBe(1);
    expect(mockStore.get(busyKey)).toBeUndefined();
  });

  it('refuses to hold seats for an event that is not on sale (409)', async () => {
    event.status = 'DRAFT';

    const res = await reserve('user-a', 1);

    expect(res.status).toBe(409);
    expect(res.body.status).toBe('DRAFT');
    expect(mockStore.get(busyKey)).toBeUndefined();
  });

  it('rejects an unauthenticated reservation (401)', async () => {
    const res = await request(app)
      .post('/v1/events/evt-1/reserve')
      .send({ tierId: 'tier-1', quantity: 1 });
    expect(res.status).toBe(401);
  });

  it('404s when the tier does not belong to the event', async () => {
    tier = null;
    const res = await reserve('user-a', 1);
    expect(res.status).toBe(404);
  });
});

describe('reserve — concurrency', () => {
  it('exactly ONE buyer wins the last seat when many reserve simultaneously', async () => {
    tier.totalAllocation = 1; // one seat, ten buyers

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => reserve(`racer-${i}`, 1)),
    );

    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 409);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    // The aggregate counter must never exceed allocation — the old
    // read-modify-write counter would have ended at 10 (or, clobbered, at 1
    // with ten winners).
    expect(Number(mockStore.get(busyKey))).toBe(1);
  });

  it('never leaves the aggregate hold above allocation when 20 buyers race for 5 seats', async () => {
    tier.totalAllocation = 5;

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => reserve(`racer-${i}`, 1)),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(results.filter((r) => r.status === 409)).toHaveLength(15);
    expect(Number(mockStore.get(busyKey))).toBe(5);
  });

  it('does not let a losing racer leave a phantom hold behind', async () => {
    tier.totalAllocation = 2;

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reserve(`racer-${i}`, 1)),
    );

    const winners = results.filter((r) => r.status === 200).length;
    // Exactly the winners hold a per-buyer slice; the rollback deleted the rest.
    const perBuyerKeys = [...mockStore.keys()].filter(
      (k) => k.startsWith('hold:tier-1:') && !k.endsWith(':busy'),
    );
    expect(winners).toBe(2);
    expect(perBuyerKeys).toHaveLength(2);
  });

  it('lets concurrent buyers of DIFFERENT tiers hold independently', async () => {
    const tierA = { id: 'tier-1', eventId: 'evt-1', totalAllocation: 1, ticketsSold: 0, isActive: true };
    const tierB = { id: 'tier-2', eventId: 'evt-1', totalAllocation: 1, ticketsSold: 0, isActive: true };

    let current = tierA;
    mockPrisma.ticketTier.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === 'tier-2' ? tierB : current,
    );

    const [a, b] = await Promise.all([
      request(app).post('/v1/events/evt-1/reserve').set('Authorization', authFor('user-a')).send({ tierId: 'tier-1', quantity: 1 }),
      request(app).post('/v1/events/evt-1/reserve').set('Authorization', authFor('user-b')).send({ tierId: 'tier-2', quantity: 1 }),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(mockStore.get('hold:tier-1:busy')).toBe('1');
    expect(mockStore.get('hold:tier-2:busy')).toBe('1');
  });
});

describe('atomic hold acquisition under true interleaving', () => {
  /**
   * The HTTP-level tests above can't force interleaving: supertest spins a
   * fresh server per request, so each handler tends to run to completion before
   * the next begins. Calling the service directly puts every caller on the SAME
   * event loop, so their `await` points genuinely interleave — which is exactly
   * the condition that made the original read-modify-write counter oversell.
   */
  it('gives the only seat to exactly one of 10 simultaneous callers', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => acquireHold('tier-1', `racer-${i}`, 1, 1)),
    );

    const winners = results.filter((r) => r.acquired && r.held > 0);
    expect(winners).toHaveLength(1);
    expect(Number(mockStore.get(busyKey))).toBe(1);
  });

  it('never lets the aggregate counter exceed availability (5 seats, 20 callers)', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => acquireHold('tier-1', `racer-${i}`, 1, 5)),
    );

    expect(results.filter((r) => r.acquired && r.held > 0)).toHaveLength(5);
    expect(Number(mockStore.get(busyKey))).toBe(5);
  });

  it('losing callers leave no phantom per-buyer slice', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => acquireHold('tier-1', `racer-${i}`, 1, 3)),
    );

    const slices = [...mockStore.keys()].filter(
      (k) => k.startsWith('hold:tier-1:') && !k.endsWith(':busy'),
    );
    expect(slices).toHaveLength(3);
  });
});

describe('reserve — per-buyer idempotency', () => {
  it('re-reserving the same quantity does not double-count the hold', async () => {
    await reserve('user-a', 2);
    await reserve('user-a', 2);

    expect(mockStore.get(busyKey)).toBe('2');
    expect(mockStore.get(buyerKey('user-a'))).toBe('2');
  });

  it('increasing a hold adds only the difference', async () => {
    await reserve('user-a', 1);
    const res = await reserve('user-a', 3);

    expect(res.status).toBe(200);
    expect(res.body.held).toBe(3);
    expect(mockStore.get(busyKey)).toBe('3');
    expect(mockStore.get(buyerKey('user-a'))).toBe('3');
  });

  it('shrinking a hold gives the difference back to the pool', async () => {
    await reserve('user-a', 4);
    await reserve('user-a', 1);

    expect(mockStore.get(busyKey)).toBe('1');
    expect(mockStore.get(buyerKey('user-a'))).toBe('1');
  });

  it('a repeat reservation cannot exceed availability through the delta path', async () => {
    tier.totalAllocation = 3;
    await reserve('user-a', 1); // busy = 1
    await reserve('user-b', 2); // busy = 3 (sold out)

    const res = await reserve('user-a', 3); // delta +2 would make 5 > 3

    expect(res.status).toBe(409);
    expect(mockStore.get(busyKey)).toBe('3'); // rolled back
    expect(mockStore.get(buyerKey('user-a'))).toBe('1'); // original slice preserved
  });
});

describe('release — abandoning a checkout', () => {
  it('frees exactly the caller\'s seats and leaves other buyers alone', async () => {
    await reserve('user-a', 2);
    await reserve('user-b', 1);
    expect(mockStore.get(busyKey)).toBe('3');

    const res = await release('user-a');

    expect(res.status).toBe(200);
    expect(res.body.released).toBe(2);
    expect(Number(mockStore.get(busyKey))).toBe(1); // only user-b remains
    expect(mockStore.get(buyerKey('user-a'))).toBeUndefined();
    expect(mockStore.get(buyerKey('user-b'))).toBe('1');
  });

  it('is idempotent — releasing twice only frees once', async () => {
    await reserve('user-a', 2);

    const first = await release('user-a');
    const second = await release('user-a');

    expect(first.body.released).toBe(2);
    expect(second.body.released).toBe(0);
    expect(Number(mockStore.get(busyKey))).toBe(0);
  });

  it('makes the freed seats immediately purchasable again', async () => {
    tier.totalAllocation = 1;
    await reserve('user-a', 1);
    // A second buyer is locked out while the seat is held...
    expect((await reserve('user-b', 1)).status).toBe(409);

    await release('user-a');

    // ...and succeeds the moment the first buyer abandons.
    expect((await reserve('user-b', 1)).status).toBe(200);
  });

  it('404s for a tier that does not belong to the event in the path', async () => {
    tier = null;
    const res = await release('user-a');
    expect(res.status).toBe(404);
  });

  it('401s without authentication', async () => {
    const res = await request(app)
      .post('/v1/events/evt-1/release')
      .send({ tierId: 'tier-1' });
    expect(res.status).toBe(401);
  });
});

describe('hold lifecycle — release on payment confirmation', () => {
  const completedPayment = (overrides: any = {}) => ({
    transactionId: 'tx-1',
    userId: 'user-a',
    eventId: 'evt-1',
    tierId: 'tier-1',
    amount: 5000,
    status: 'PENDING',
    ...overrides,
  });

  it('drops the buyer\'s hold once the ticket is issued', async () => {
    await reserve('user-a', 2);
    expect(Number(mockStore.get(busyKey))).toBe(2);

    mockPrisma.payment.findUnique.mockResolvedValue(completedPayment());

    const ok = await paymentController.issueTicket('tx-1', 'gw-ref', { ok: true });

    expect(ok).toBe(true);
    // The seats are real inventory now, so the hold must stop counting.
    expect(mockStore.get(buyerKey('user-a'))).toBeUndefined();
    expect(Number(mockStore.get(busyKey))).toBe(0);
  });

  it('frees the hold when issuance fails (inventory exhausted)', async () => {
    await reserve('user-a', 2);
    mockPrisma.payment.findUnique.mockResolvedValue(completedPayment());
    mockPrisma.ticketTier.updateMany.mockResolvedValue({ count: 0 }); // sold out

    const ok = await paymentController.issueTicket('tx-1', 'gw-ref', { ok: true });

    expect(ok).toBe(false);
    expect(Number(mockStore.get(busyKey))).toBe(0);
  });

  it('clears a stale hold when the payment was already completed (idempotent replay)', async () => {
    await reserve('user-a', 1);
    mockPrisma.payment.findUnique.mockResolvedValue(completedPayment({ status: 'COMPLETED' }));

    const ok = await paymentController.issueTicket('tx-1', 'gw-ref', {});

    expect(ok).toBe(true);
    expect(Number(mockStore.get(busyKey))).toBe(0);
  });

  it('a payment with no hold is unaffected by the release', async () => {
    mockPrisma.payment.findUnique.mockResolvedValue(completedPayment());

    const ok = await paymentController.issueTicket('tx-1', 'gw-ref', {});

    expect(ok).toBe(true);
    expect(mockStore.get(busyKey)).toBeUndefined();
  });
});

describe('graceful degradation when Redis is unavailable', () => {
  it('reserve still succeeds without a hold (the DB guard remains authoritative)', async () => {
    mockRedisAvailable = false;

    const res = await reserve('user-a', 2);

    // Fail-open: a cache outage must not stop ticket sales.
    expect(res.status).toBe(200);
    expect(res.body.held).toBe(0);
    expect(mockStore.get(busyKey)).toBeUndefined();
  });

  it('release is a safe no-op', async () => {
    mockRedisAvailable = false;

    const res = await release('user-a');

    expect(res.status).toBe(200);
    expect(res.body.released).toBe(0);
  });

  it('ticket issuance still completes when Redis is down', async () => {
    mockRedisAvailable = false;
    mockPrisma.payment.findUnique.mockResolvedValue({
      transactionId: 'tx-1', userId: 'user-a', eventId: 'evt-1',
      tierId: 'tier-1', amount: 5000, status: 'PENDING',
    });

    const ok = await paymentController.issueTicket('tx-1', 'gw-ref', {});

    // A hold-release failure must never turn a paid purchase into a failure.
    expect(ok).toBe(true);
  });
});

