/**
 * C3 — Admin CS console tests.
 *
 * Covers the operator surface the audit said was missing: a payment/dispute
 * queue (to FIND the transaction behind the existing refund primitive),
 * moderation actions on reported posts (the queue existed but was read-only),
 * the user-report read surface (writes existed since reportUser), and
 * ban/unban (the isAccountLocked enforcement already existed everywhere but
 * no endpoint toggled it).
 *
 * Auth is real (JWT + requireAuth's DB-authoritative role/version/lock
 * checks); Prisma and Redis are mocked. The Redis stub mirrors
 * accountDeletion.test.ts because revokeRefreshToken runs for real here.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockStore = new Map<string, string>();
const mockRedisStub = {
  isReady: true,
  get: jest.fn(async (k: string) => mockStore.get(k) ?? null),
  setEx: jest.fn(async (k: string, _ttl: number, v: string) => {
    mockStore.set(k, v);
    return 'OK';
  }),
  del: jest.fn(async (...keys: string[]) => {
    let n = 0;
    for (const k of keys) if (mockStore.delete(k)) n++;
    return n;
  }),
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
    $transaction: jest.fn(async (arg: any) => Array.isArray(arg) ? Promise.all(arg) : arg(prisma)),
    payment: { findMany: jest.fn(), count: jest.fn() },
    post: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    postReport: { findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
    userReport: { findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
    user: { findUnique: jest.fn(), update: jest.fn() },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
  closeRedis: jest.fn(),
}));
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getRedisClient } = require('../src/config/redis');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const signAs = (sub: string) => jwt.sign({ sub, jti: 'c3', ver: 0 }, JWT_SECRET, { expiresIn: '1h' });
const adminAuth = { Authorization: 'Bearer ' + signAs('admin1') };
const casualAuth = { Authorization: 'Bearer ' + signAs('user1') };

type UserRow = Record<string, any>;
const defaultUsers = (): Record<string, UserRow> => ({
  admin1: { id: 'admin1', role: 'ADMIN', tokenVersion: 0, isAccountLocked: false, passwordHash: 'hashed', bannedAt: null },
  user1: { id: 'user1', role: 'CASUAL', tokenVersion: 0, isAccountLocked: false, passwordHash: 'hashed', bannedAt: null },
  u1: { id: 'u1', role: 'CASUAL', tokenVersion: 0, isAccountLocked: false, passwordHash: 'hashed', bannedAt: null },
});
let USERS: Record<string, UserRow> = defaultUsers();

/** Routes under test — every one must be 401 without auth, 403 for CASUAL. */
const C3_ROUTES: Array<{ method: 'get' | 'post' | 'delete'; path: string; body?: object }> = [
  { method: 'get', path: '/v1/admin/payments' },
  { method: 'post', path: '/v1/admin/posts/p1/moderate', body: { decision: 'dismiss' } },
  { method: 'get', path: '/v1/admin/users/reports' },
  { method: 'post', path: '/v1/admin/users/u1/ban', body: { reason: 'spam network' } },
  { method: 'delete', path: '/v1/admin/users/u1/ban' },
];

beforeEach(() => {
  jest.clearAllMocks();
  USERS = defaultUsers();
  mockStore.clear();
  mockRedisStub.del.mockClear();
  (prisma.user.findUnique as jest.Mock).mockImplementation(async (args: any) => USERS[args?.where?.id] ?? null);
  (getRedisClient as jest.Mock).mockResolvedValue(null);
});

describe('C3 admin console — RBAC', () => {
  it('rejects every route without auth (401)', async () => {
    for (const r of C3_ROUTES) {
      const res = await (request(app) as any)[r.method](r.path).send(r.body || {});
      expect(res.status).toBe(401);
    }
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('rejects every route for a non-admin (403) — role comes from the DB, not the JWT', async () => {
    for (const r of C3_ROUTES) {
      const res = await (request(app) as any)[r.method](r.path).set(casualAuth).send(r.body || {});
      expect(res.status).toBe(403);
    }
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('GET /v1/admin/payments — CS payment / dispute queue', () => {
  it('filters DISPUTED and never exposes raw webhook/idempotency payloads', async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(0);
    const res = await request(app).get('/v1/admin/payments?status=disputed').set(adminAuth);
    expect(res.status).toBe(200);

    const call = (prisma.payment.findMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ status: 'DISPUTED' });
    // The select is an allow-list: these must never be projected to CS.
    expect(call.select).not.toHaveProperty('webhookPayload');
    expect(call.select).not.toHaveProperty('gatewayResponse');
    expect(call.select).not.toHaveProperty('idempotencyKey');
    // ...while the audit fields a refund/dispute decision needs are present.
    expect(call.select.refundReason).toBe(true);
    expect(call.select.disputeReason).toBe(true);
    expect(call.select.refundedByUserId).toBe(true);
  });

  it('combines status + userId + transactionId filters (AND)', async () => {
    (prisma.payment.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.payment.count as jest.Mock).mockResolvedValue(0);
    await request(app)
      .get('/v1/admin/payments?status=PENDING&userId=u1&transactionId=tx_abc')
      .set(adminAuth);
    const call = (prisma.payment.findMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ status: 'PENDING', userId: 'u1', transactionId: 'tx_abc' });
  });

  it('rejects an unknown status with 400 instead of silently returning everything', async () => {
    const res = await request(app).get('/v1/admin/payments?status=WEIRD').set(adminAuth);
    expect(res.status).toBe(400);
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
  });
});

describe('POST /v1/admin/posts/:postId/moderate — the missing moderation ACTION', () => {
  const livePost = { id: 'p1', isSoftDeleted: false, isReported: true };

  it('remove: soft-deletes with audit fields and resolves every open report', async () => {
    (prisma.post.findUnique as jest.Mock).mockResolvedValue(livePost);
    (prisma.postReport.updateMany as jest.Mock).mockResolvedValue({ count: 2 });
    (prisma.post.update as jest.Mock).mockResolvedValue({});

    const res = await request(app)
      .post('/v1/admin/posts/p1/moderate')
      .set(adminAuth)
      .send({ decision: 'remove', reason: 'harassment' });

    expect(res.status).toBe(200);
    expect(res.body.data.resolution).toBe('removed');
    // Soft-delete (feed + GET already filter isSoftDeleted) with WHO removed it.
    const update = (prisma.post.update as jest.Mock).mock.calls[0][0];
    expect(update.data.isSoftDeleted).toBe(true);
    expect(update.data.deletedBy).toBe('admin1');
    expect(update.data.isReported).toBe(false);
    // Only OPEN reports resolve — a decided item is never re-decided.
    const resolve = (prisma.postReport.updateMany as jest.Mock).mock.calls[0][0];
    expect(resolve.where).toEqual({ postId: 'p1', resolvedAt: null });
    expect(resolve.data.resolution).toBe('removed');
    expect(resolve.data.resolutionNote).toBe('harassment');
    expect(resolve.data.resolvedByUserId).toBe('admin1');
  });

  it('dismiss: keeps the post, clears only the flag, resolves as dismissed', async () => {
    (prisma.post.findUnique as jest.Mock).mockResolvedValue(livePost);
    (prisma.postReport.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.post.update as jest.Mock).mockResolvedValue({});

    const res = await request(app)
      .post('/v1/admin/posts/p1/moderate')
      .set(adminAuth)
      .send({ decision: 'dismiss' });

    expect(res.status).toBe(200);
    const update = (prisma.post.update as jest.Mock).mock.calls[0][0];
    expect(update.data).toEqual({ isReported: false }); // no soft-delete keys
    const resolve = (prisma.postReport.updateMany as jest.Mock).mock.calls[0][0];
    expect(resolve.data.resolution).toBe('dismissed');
    expect(resolve.data.resolutionNote).toBeNull();
  });

  it('re-removing an already-removed post preserves the original deletedAt', async () => {
    (prisma.post.findUnique as jest.Mock).mockResolvedValue({ id: 'p1', isSoftDeleted: true, isReported: false });
    (prisma.postReport.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.post.update as jest.Mock).mockResolvedValue({});

    const res = await request(app)
      .post('/v1/admin/posts/p1/moderate')
      .set(adminAuth)
      .send({ decision: 'remove' });

    expect(res.status).toBe(200);
    expect(res.body.data.alreadyRemoved).toBe(true);
    const update = (prisma.post.update as jest.Mock).mock.calls[0][0];
    expect(update.data).not.toHaveProperty('deletedAt');
    expect(update.data).not.toHaveProperty('isSoftDeleted');
  });

  it('404s an unknown post and 400s an invalid decision', async () => {
    (prisma.post.findUnique as jest.Mock).mockResolvedValue(null);
    const missing = await request(app)
      .post('/v1/admin/posts/nope/moderate').set(adminAuth).send({ decision: 'remove' });
    expect(missing.status).toBe(404);

    (prisma.post.findUnique as jest.Mock).mockResolvedValue(livePost);
    const bad = await request(app)
      .post('/v1/admin/posts/p1/moderate').set(adminAuth).send({ decision: 'yeet' });
    expect(bad.status).toBe(400);
    expect(prisma.postReport.updateMany).not.toHaveBeenCalled();
  });
});

describe('GET /v1/admin/posts/reports — queue upgrade (open by default)', () => {
  it('defaults to open work and can show the full history with ?status=all', async () => {
    (prisma.postReport.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.postReport.count as jest.Mock).mockResolvedValue(0);

    await request(app).get('/v1/admin/posts/reports').set(adminAuth);
    expect((prisma.postReport.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ resolvedAt: null });

    await request(app).get('/v1/admin/posts/reports?status=all').set(adminAuth);
    expect((prisma.postReport.findMany as jest.Mock).mock.calls[1][0].where).toEqual({});

    const bad = await request(app).get('/v1/admin/posts/reports?status=bogus').set(adminAuth);
    expect(bad.status).toBe(400);
  });
});

describe('GET /v1/admin/users/reports — the write-only table gets a reader', () => {
  it('defaults to open reports and embeds the target with ban state', async () => {
    (prisma.userReport.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.userReport.count as jest.Mock).mockResolvedValue(0);

    const res = await request(app).get('/v1/admin/users/reports').set(adminAuth);
    expect(res.status).toBe(200);
    const call = (prisma.userReport.findMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ resolvedAt: null });
    // CS decides in one round-trip: reporter AND target (incl. ban state).
    expect(call.select.target.select).toMatchObject({ isAccountLocked: true, bannedAt: true, bannedReason: true });

    await request(app).get('/v1/admin/users/reports?status=all').set(adminAuth);
    expect((prisma.userReport.findMany as jest.Mock).mock.calls[1][0].where).toEqual({});
  });

  it('rejects a bogus status and combines the targetId filter with open', async () => {
    (prisma.userReport.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.userReport.count as jest.Mock).mockResolvedValue(0);

    const bad = await request(app).get('/v1/admin/users/reports?status=nope').set(adminAuth);
    expect(bad.status).toBe(400);

    await request(app).get('/v1/admin/users/reports?targetId=u1').set(adminAuth);
    expect((prisma.userReport.findMany as jest.Mock).mock.calls[0][0].where)
      .toEqual({ resolvedAt: null, targetId: 'u1' });
  });
});

describe('POST /v1/admin/users/:userId/ban', () => {
  it('locks + bumps tokenVersion + kills sessions + resolves reports as banned', async () => {
    (getRedisClient as jest.Mock).mockResolvedValue(mockRedisStub);
    (prisma.user.update as jest.Mock).mockResolvedValue({});
    (prisma.userReport.updateMany as jest.Mock).mockResolvedValue({ count: 3 });

    const res = await request(app)
      .post('/v1/admin/users/u1/ban').set(adminAuth).send({ reason: 'ban evasion' });

    expect(res.status).toBe(200);
    expect(res.body.data.isAccountLocked).toBe(true);
    const upd = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(upd.data.isAccountLocked).toBe(true);
    expect(upd.data.bannedReason).toBe('ban evasion');
    expect(upd.data.bannedByUserId).toBe('admin1');
    // Version bump = every outstanding JWT dies at the next requireAuth.
    expect(upd.data.tokenVersion).toEqual({ increment: 1 });
    // Session kill: refresh revoked (revokeRefreshToken) + cached session purged.
    expect(mockRedisStub.del).toHaveBeenCalledWith('session:u1');
    expect(mockRedisStub.del.mock.calls.length).toBe(2);
    // The queue reflects the action taken against the target.
    const rep = (prisma.userReport.updateMany as jest.Mock).mock.calls[0][0];
    expect(rep.where).toEqual({ targetId: 'u1', resolvedAt: null });
    expect(rep.data.resolution).toBe('banned');
  });

  it('refuses self-ban, unknown users, deleted rows, short reasons and double bans', async () => {
    (prisma.user.update as jest.Mock).mockResolvedValue({});

    const self = await request(app)
      .post('/v1/admin/users/admin1/ban').set(adminAuth).send({ reason: 'oops' });
    expect(self.status).toBe(400);

    const ghost = await request(app)
      .post('/v1/admin/users/ghost/ban').set(adminAuth).send({ reason: 'whatever' });
    expect(ghost.status).toBe(404);

    USERS.u1.passwordHash = 'DELETED';
    const deleted = await request(app)
      .post('/v1/admin/users/u1/ban').set(adminAuth).send({ reason: 'whatever' });
    expect(deleted.status).toBe(409);
    USERS.u1.passwordHash = 'hashed';

    const short = await request(app)
      .post('/v1/admin/users/u1/ban').set(adminAuth).send({ reason: 'x' });
    expect(short.status).toBe(400);

    USERS.u1.isAccountLocked = true;
    USERS.u1.bannedAt = new Date('2026-10-01T00:00:00Z');
    const twice = await request(app)
      .post('/v1/admin/users/u1/ban').set(adminAuth).send({ reason: 'again' });
    expect(twice.status).toBe(409);

    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('DELETE /v1/admin/users/:userId/ban', () => {
  it('lifts the ban: clears flag, audit fields and failed-login counters', async () => {
    USERS.u1.isAccountLocked = true;
    USERS.u1.bannedAt = new Date('2026-10-01T00:00:00Z');
    USERS.u1.bannedReason = 'was banned';
    (prisma.user.update as jest.Mock).mockResolvedValue({});

    const res = await request(app).delete('/v1/admin/users/u1/ban').set(adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.data.isAccountLocked).toBe(false);
    const upd = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(upd.data).toMatchObject({
      isAccountLocked: false, bannedAt: null, bannedReason: null,
      bannedByUserId: null, lockedUntil: null, failedLoginAttempts: 0,
    });
    // Lift must NOT bump tokenVersion — the ban already killed pre-ban sessions.
    expect(upd.data).not.toHaveProperty('tokenVersion');
  });

  it('409s a non-banned account and REFUSES to restore a deleted row; 404s unknown', async () => {
    (prisma.user.update as jest.Mock).mockResolvedValue({});

    const notBanned = await request(app).delete('/v1/admin/users/u1/ban').set(adminAuth);
    expect(notBanned.status).toBe(409);

    USERS.u1.passwordHash = 'DELETED';
    const deleted = await request(app).delete('/v1/admin/users/u1/ban').set(adminAuth);
    expect(deleted.status).toBe(409);

    const ghost = await request(app).delete('/v1/admin/users/ghost/ban').set(adminAuth);
    expect(ghost.status).toBe(404);

    // Unbanning must never resurrect a GDPR-erased account.
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('ban enforcement (requireAuth defense in depth)', () => {
  it("rejects a banned account's version-matched JWT (401 'Account is closed.')", async () => {
    // Version-matched on purpose: isolates the LOCK check from the version
    // check, proving the lock alone closes the door.
    USERS.u1.isAccountLocked = true;
    USERS.u1.bannedAt = new Date('2026-10-01T00:00:00Z');
    USERS.u1.tokenVersion = 7;
    const bannedToken = { Authorization: 'Bearer ' + jwt.sign({ sub: 'u1', jti: 'c3', ver: 7 }, JWT_SECRET, { expiresIn: '1h' }) };

    const res = await request(app).get('/v1/posts/feed').set(bannedToken);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Account is closed.');
  });
});
