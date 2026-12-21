/**
 * PROJECT DREXDEL - ORGANIZER ANALYTICS + STAFF CODES + HISTORY TESTS
 *
 * Exercises the real Express app:
 *  - GET  /v1/organizer/analytics  (ORGANISER/ADMIN only, real aggregates)
 *  - POST /v1/organizer/staff-codes + revoke (ownership enforced)
 *  - GET  /v1/me/history           (real attendance timeline)
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    userFollow: { count: jest.fn() },
    event: { aggregate: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
    post: { findMany: jest.fn() },
    like: { groupBy: jest.fn() },
    comment: { groupBy: jest.fn() },
    staffCode: { findMany: jest.fn(), create: jest.fn(), findFirst: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    ticketTier: { findFirst: jest.fn() },
    payment: { groupBy: jest.fn() },
    $queryRaw: jest.fn(),
    ticket: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    userAttendedEvent: { findMany: jest.fn() },
    $transaction: jest.fn(async (cb: any) => cb({
      ticket: {
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn(),
      },
    })),
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  cacheDelete: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));
jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: null,
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
  buildStoragePath: jest.fn((u: string, p: string, f: string) => u + '/' + p + '.' + f.split('.').pop()),
  isImageMime: jest.fn((m: string) => m.startsWith('image/')),
  isVideoMime: jest.fn((m: string) => m.startsWith('video/')),
}));

const { app } = require('../src/app');
const { prisma } = require('../src/config/db');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const orgToken = jwt.sign({ sub: 'org1', role: 'ORGANISER' }, JWT_SECRET, { expiresIn: '1h' });
const orgAuth = { Authorization: `Bearer ${orgToken}` };
const casualToken = jwt.sign({ sub: 'cas1', role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });
const casualAuth = { Authorization: `Bearer ${casualToken}` };

const NOW = new Date();
const LATER = new Date(NOW.getTime() + 8 * 60 * 60 * 1000);

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.user.findUnique as jest.Mock).mockImplementation(async (args: any) => {
    if (args?.where?.id === 'org1') return { id: 'org1', role: 'ORGANISER', name: 'Org One' };
    if (args?.where?.id === 'cas1') return { id: 'cas1', role: 'CASUAL', name: 'Cas One' };
    return null;
  });
});

describe('GET /v1/organizer/analytics', () => {
  it('returns real aggregates + active staff codes for the organizer', async () => {
    (prisma.event.aggregate as jest.Mock).mockResolvedValue({
      _count: { _all: 2 },
      _sum: { ticketsSold: 42, totalCapacity: 200 },
    });
    (prisma.event.findMany as jest.Mock).mockResolvedValue([
      { id: 'evt1', title: 'Tech Expo', status: 'PUBLISHED', date: NOW, ticketsSold: 30, totalCapacity: 100, grossRevenue: '900.50' },
    ]);
    (prisma.userFollow.count as jest.Mock).mockResolvedValue(7);
    // Revenue comes from the payments ledger, net of refunds (source of truth).
    (prisma.payment.groupBy as jest.Mock)
      .mockResolvedValueOnce([
        { eventId: 'evt1', currency: 'USD', _sum: { amount: 900.5 } },
        { eventId: 'evt2', currency: 'USD', _sum: { amount: 350 } },
      ])
      .mockResolvedValueOnce([]);
    // Engagement arrives as per-event joined GROUP BY rows (likes, comments, posts).
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([{ eventId: 'evt1', total: BigInt(3) }])
      .mockResolvedValueOnce([{ eventId: 'evt1', total: BigInt(2) }])
      .mockResolvedValueOnce([{ eventId: 'evt1', total: BigInt(1) }]);
    (prisma.staffCode.findMany as jest.Mock).mockResolvedValue([
      { id: 'sc1', eventId: 'evt1', event: { id: 'evt1', title: 'Tech Expo' }, code: 'GATE_ABC123', title: 'Gate Staff', expiresAt: LATER, createdAt: NOW, revokedAt: null },
    ]);
    (prisma.ticketTier.findFirst as jest.Mock).mockResolvedValue({ currency: 'USD' });

    const res = await request(app).get('/v1/organizer/analytics').set(orgAuth);

    expect(res.status).toBe(200);
    expect(res.body.totalRevenueAllTime).toBe(1250.5);
    expect(res.body.revenueByCurrency).toEqual({ USD: 1250.5 });
    expect(res.body.totalTicketsSoldAllTime).toBe(42);
    expect(res.body.totalCapacity).toBe(200);
    expect(res.body.eventCount).toBe(2);
    expect(res.body.followersCount).toBe(7);
    expect(res.body.totalLikes).toBe(3);
    expect(res.body.totalComments).toBe(2);
    expect(res.body.currency).toBe('USD');
    expect(res.body.events[0].revenue).toBe(900.5);
    expect(res.body.events[0].revenueCurrency).toBe('USD');
    expect(res.body.events[0].revenueByCurrency).toEqual({ USD: 900.5 });
    expect(res.body.events[0].likes).toBe(3);
    expect(res.body.events[0].comments).toBe(2);
    expect(res.body.events[0].postsCount).toBe(1);
    expect(res.body.activeStaffAccessCodes).toHaveLength(1);
    expect(res.body.activeStaffAccessCodes[0].code).toBe('GATE_ABC123');
  });

  it('reports MIXED currency buckets instead of an invalid cross-currency sum', async () => {
    (prisma.event.aggregate as jest.Mock).mockResolvedValue({
      _count: { _all: 1 },
      _sum: { ticketsSold: 10, totalCapacity: 100 },
    });
    (prisma.event.findMany as jest.Mock).mockResolvedValue([
      { id: 'evt1', title: 'A', status: 'PUBLISHED', date: NOW, ticketsSold: 5, totalCapacity: 50, grossRevenue: '12025' },
    ]);
    (prisma.userFollow.count as jest.Mock).mockResolvedValue(0);
    (prisma.payment.groupBy as jest.Mock)
      .mockResolvedValueOnce([
        { eventId: 'evt1', currency: 'RWF', _sum: { amount: 12000 } },
        { eventId: 'evt1', currency: 'USD', _sum: { amount: 25 } },
      ])
      .mockResolvedValueOnce([]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    (prisma.staffCode.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.ticketTier.findFirst as jest.Mock).mockResolvedValue(null);

    const res = await request(app).get('/v1/organizer/analytics').set(orgAuth);

    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('MIXED');
    // 12000 RWF + 25 USD must never collapse into one number.
    expect(res.body.totalRevenueAllTime).toBe(0);
    expect(res.body.revenueByCurrency).toEqual({ RWF: 12000, USD: 25 });
    // Headline per-event figure = dominant currency, with the full breakdown.
    expect(res.body.events[0].revenue).toBe(12000);
    expect(res.body.events[0].revenueCurrency).toBe('RWF');
    expect(res.body.events[0].revenueByCurrency).toEqual({ RWF: 12000, USD: 25 });
  });

  it('nets refunds out of revenue (partial refunds subtract only what was returned)', async () => {
    (prisma.event.aggregate as jest.Mock).mockResolvedValue({
      _count: { _all: 1 },
      _sum: { ticketsSold: 5, totalCapacity: 50 },
    });
    (prisma.event.findMany as jest.Mock).mockResolvedValue([
      { id: 'evt1', title: 'A', status: 'PUBLISHED', date: NOW, ticketsSold: 5, totalCapacity: 50, grossRevenue: '40' },
    ]);
    (prisma.userFollow.count as jest.Mock).mockResolvedValue(0);
    (prisma.payment.groupBy as jest.Mock)
      .mockResolvedValueOnce([{ eventId: 'evt1', currency: 'USD', _sum: { amount: 100 } }])
      .mockResolvedValueOnce([{ eventId: 'evt1', currency: 'USD', _sum: { amount: 100, refundedAmount: 40 } }]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    (prisma.staffCode.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.ticketTier.findFirst as jest.Mock).mockResolvedValue({ currency: 'USD' });

    const res = await request(app).get('/v1/organizer/analytics').set(orgAuth);

    expect(res.status).toBe(200);
    expect(res.body.revenueByCurrency).toEqual({ USD: 40 });
    expect(res.body.totalRevenueAllTime).toBe(40);
    expect(res.body.events[0].revenue).toBe(40);
  });

  it('denies non-organizer roles with 403', async () => {
    const res = await request(app).get('/v1/organizer/analytics').set(casualAuth);
    expect(res.status).toBe(403);
  });
});

describe('POST /v1/organizer/staff-codes', () => {
  it('creates a code for an owned event (201)', async () => {
    (prisma.event.findFirst as jest.Mock).mockResolvedValue({ id: 'evt1', organizerId: 'org1', title: 'Tech Expo' });
    (prisma.staffCode.create as jest.Mock).mockResolvedValue({
      id: 'sc1',
      eventId: 'evt1',
      code: 'GATE_ABCDEF',
      title: 'Gate Staff',
      expiresAt: LATER,
      createdAt: NOW,
      event: { id: 'evt1', title: 'Tech Expo' },
    });

    const res = await request(app)
      .post('/v1/organizer/staff-codes')
      .set(orgAuth)
      .send({ eventId: 'evt1', title: 'Gate Staff', expiresInHours: 8 });

    expect(res.status).toBe(201);
    expect(res.body.staffCode.code).toMatch(/^GATE_/);
    expect(res.body.staffCode.eventTitle).toBe('Tech Expo');
  });

  it('rejects an event the organizer does not own (404)', async () => {
    (prisma.event.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await request(app)
      .post('/v1/organizer/staff-codes')
      .set(orgAuth)
      .send({ eventId: 'other-event', title: 'Gate Staff', expiresInHours: 8 });
    expect(res.status).toBe(404);
  });
});

describe('POST /v1/organizer/staff-codes/:id/revoke', () => {
  it('revokes an owned code', async () => {
    (prisma.staffCode.findFirst as jest.Mock).mockResolvedValue({ id: 'sc1', createdById: 'org1', revokedAt: null });
    (prisma.staffCode.update as jest.Mock).mockResolvedValue({ id: 'sc1', revokedAt: new Date() });
    const res = await request(app).post('/v1/organizer/staff-codes/sc1/revoke').set(orgAuth);
    expect(res.status).toBe(200);
    expect(res.body.revoked).toBe(true);
  });
});

describe('GET /v1/me/history', () => {
  it('returns the user attendance timeline (real tickets)', async () => {
    (prisma.ticket.findMany as jest.Mock).mockResolvedValue([
      {
        id: 't1',
        eventId: 'evt1',
        status: 'USED',
        usedAt: NOW,
        createdAt: NOW,
        event: { id: 'evt1', title: 'Tech Expo', category: 'BUSINESS FORUM', date: NOW, location: 'KCC' },
        tier: { name: 'VIP', price: 50, currency: 'USD' },
      },
    ]);
    (prisma.userAttendedEvent.findMany as jest.Mock).mockResolvedValue([{ eventId: 'evt1' }]);

    const res = await request(app).get('/v1/me/history').set(orgAuth);
    expect(res.status).toBe(200);
    expect(res.body.history).toHaveLength(1);
    expect(res.body.history[0].title).toBe('Tech Expo');
    expect(res.body.history[0].isGpsVerified).toBe(true);
    expect(res.body.history[0].ticketTierName).toBe('VIP');
  });
});

describe('POST /v1/staff/verify-code', () => {
  it('verifies a live gate code and returns its event scope', async () => {
    (prisma.staffCode.findUnique as jest.Mock).mockResolvedValue({
      id: 'sc1',
      code: 'GATE_ABC123',
      title: 'Gate Staff',
      eventId: 'evt1',
      revokedAt: null,
      expiresAt: LATER,
      event: { id: 'evt1', title: 'Tech Expo' },
    });

    const res = await request(app)
      .post('/v1/staff/verify-code')
      .set(casualAuth) // a CASUAL bouncer account may verify
      .send({ code: 'GATE_ABC123' });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.eventId).toBe('evt1');
    expect(res.body.eventTitle).toBe('Tech Expo');
  });

  it('rejects an unknown gate code with 404', async () => {
    (prisma.staffCode.findUnique as jest.Mock).mockResolvedValue(null);
    const res = await request(app).post('/v1/staff/verify-code').set(casualAuth).send({ code: 'GATE_NOPE99' });
    expect(res.status).toBe(404);
    expect(res.body.valid).toBe(false);
  });
});

describe('POST /v1/tickets/scan-validate', () => {
  const scanTicket = {
    id: 'tkt1',
    eventId: 'evt1',
    userId: 'att1',
    tierId: 'tier-1',
    cryptographicToken: 'secret-seed-1',
    status: 'BOOKED',
    event: { id: 'evt1', title: 'Tech Expo' },
    tier: { name: 'Regular' },
    user: { name: 'Aline M.' },
  };

  it('redeems a walk-up scan for a CASUAL operator presenting a matching gate code', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { generateTicketSignature } = require('../src/services/ticketSecurity');
    const qr = generateTicketSignature(
      { ticketId: 'tkt1', userId: 'att1', eventId: 'evt1', tierId: 'tier-1' },
      'secret-seed-1'
    );

    (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(scanTicket);
    (prisma.staffCode.findUnique as jest.Mock).mockResolvedValue({
      id: 'sc1',
      code: 'GATE_ABC123',
      eventId: 'evt1',
      revokedAt: null,
      expiresAt: LATER,
    });

    const res = await request(app)
      .post('/v1/tickets/scan-validate')
      .set(casualAuth)
      .send({ qrCodeString: qr, staffCode: 'GATE_ABC123' });

    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.attendeeName).toBe('Aline M.');
    expect(res.body.accessTierName).toBe('Regular');
    // Zero-financial-visibility: no price or revenue fields may leak.
    expect(JSON.stringify(res.body)).not.toMatch(/price|revenue/i);
  });

  it('rejects a CASUAL operator with no gate code (401)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { generateTicketSignature } = require('../src/services/ticketSecurity');
    const qr = generateTicketSignature(
      { ticketId: 'tkt1', userId: 'att1', eventId: 'evt1', tierId: 'tier-1' },
      'secret-seed-1'
    );
    (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(scanTicket);

    const res = await request(app).post('/v1/tickets/scan-validate').set(casualAuth).send({ qrCodeString: qr });
    expect(res.status).toBe(401);
  });

  it('rejects a gate code issued for a different event (403)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { generateTicketSignature } = require('../src/services/ticketSecurity');
    const qr = generateTicketSignature(
      { ticketId: 'tkt1', userId: 'att1', eventId: 'evt1', tierId: 'tier-1' },
      'secret-seed-1'
    );
    (prisma.ticket.findUnique as jest.Mock).mockResolvedValue(scanTicket);
    (prisma.staffCode.findUnique as jest.Mock).mockResolvedValue({
      id: 'sc2',
      code: 'GATE_OTHER1',
      eventId: 'other-event',
      revokedAt: null,
      expiresAt: LATER,
    });

    const res = await request(app)
      .post('/v1/tickets/scan-validate')
      .set(casualAuth)
      .send({ qrCodeString: qr, staffCode: 'GATE_OTHER1' });
    expect(res.status).toBe(403);
  });

  it('rejects unparseable legacy credentials with 400', async () => {
    const res = await request(app)
      .post('/v1/tickets/scan-validate')
      .set(orgAuth)
      .send({ qrCodeString: 'DREXDEL_SECURE_AUTH_deadbeef_tier-1' }); // 5 segments, no ticketId
    expect(res.status).toBe(400);
  });
});