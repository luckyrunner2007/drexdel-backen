import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * ACCOUNT DELETION TESTS (GDPR Art. 17 completion)
 * Proves a deleted account cannot hold or scavenge a session:
 *  - DELETE flow anonymizes the user + bumps tokenVersion (kills JWTs)
 *  - refresh token AND cached session are revoked (no resurrection)
 *  - organiser staff codes are revoked
 *  - the refresh endpoint rejects locked/deleted accounts
 *  - requireAuth rejects locked/deleted accounts (defense in depth)
 */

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
    user: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    staffCode: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), findUnique: jest.fn() },
    message: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    comment: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    like: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    share: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    userFollow: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    post: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    conversationMember: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    errorReport: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    userReport: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    savedPost: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    postReport: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    userAttendedEvent: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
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

const liveUser = {
  id: 'user-1',
  email: 'doomed@test.drexdel',
  name: 'Doomed',
  role: 'CASUAL',
  passwordHash: 'hashed',
  isAccountLocked: false,
  lockedUntil: null,
  failedLoginAttempts: 0,
  tokenVersion: 0,
};

const deletedUser = {
  ...liveUser,
  email: 'deleted-user-1@deleted.drexdel',
  phoneNumber: null,
  name: 'Deleted User',
  passwordHash: 'DELETED',
  isAccountLocked: true,
  tokenVersion: 1,
};

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...liveUser });
});

function authHeader(user: { id: string; role: string } = liveUser): string {
  return `Bearer ${jwt.sign({ sub: user.id, role: user.role, ver: 0 }, TEST_SECRET, { algorithm: 'HS256' })}`;
}

describe('account deletion (DELETE /v1/me)', () => {
  it('anonymizes, kills JWTs, revokes refresh + session, and revokes staff codes', async () => {
    // Seed the session chain that must die.
    mockStore.set('refresh:user-1', JSON.stringify({ tokenHash: 'x'.repeat(64) }));
    mockStore.set('session:user-1', 'cached-session');
    (prisma.user.update as jest.Mock).mockResolvedValue({ ...deletedUser });

    const res = await request(app)
      .post('/v1/me/delete')
      .set('Authorization', authHeader())
      .send({ reason: 'audit test' });

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('deleted');

    // Anonymization + token bump + lock in one atomic update.
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: liveUser.id },
      data: expect.objectContaining({
        email: 'deleted-user-1@deleted.drexdel',
        name: 'Deleted User',
        passwordHash: 'DELETED',
        isAccountLocked: true,
        tokenVersion: { increment: 1 },
      }),
    });

    // Every cascade delete ran.
    const models = ['message', 'comment', 'like', 'share', 'userFollow', 'post',
      'conversationMember', 'errorReport', 'userReport', 'savedPost', 'postReport',
      'userAttendedEvent'];
    for (const m of models) {
      expect(prisma[m].deleteMany).toHaveBeenCalled();
    }

    // Organiser gate authority revoked.
    expect(prisma.staffCode.deleteMany).toHaveBeenCalledWith({
      where: { createdById: liveUser.id },
    });

    // No session resurrection possible: refresh token + cached session gone.
    expect(mockStore.has('refresh:user-1')).toBe(false);
    expect(mockStore.has('session:user-1')).toBe(false);
  });
});

describe('refresh endpoint cannot resurrect a deleted account', () => {
  it('rejects the refresh token and revokes it when the account is locked', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...deletedUser });
    mockStore.set('refresh:user-1', JSON.stringify({ tokenHash: 'y'.repeat(64) }));

    const res = await request(app)
      .post('/v1/auth/refresh')
      .send({ userId: liveUser.id, refreshToken: 'stolen-token-value-1234567890' });

    expect(res.status).toBe(401);
    expect(res.body.message).toContain('closed');
    // The stolen token is destroyed so it can never be tried again.
    expect(mockStore.has('refresh:user-1')).toBe(false);
  });
});

describe('requireAuth rejects locked/deleted accounts', () => {
  it('returns 401 for a locked account even with a version-matched token', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...deletedUser, tokenVersion: 1 });
    // Token carries ver 1 = current version — only the lock guard can stop it.
    const token = jwt.sign({ sub: liveUser.id, role: liveUser.role, ver: 1 }, TEST_SECRET, { algorithm: 'HS256' });

    const res = await request(app)
      .post('/v1/me/push-token')
      .set('Authorization', `Bearer ${token}`)
      .send({ token: 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]' });

    expect(res.status).toBe(401);
    expect(res.body.error).toContain('closed');
  });

  it('rejects a stale token after account deletion bumps tokenVersion', async () => {
    // Simulate post-deletion state: tokenVersion bumped to 1.
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...liveUser, tokenVersion: 1 });

    // Old token carries ver 0 (issued before deletion) — should be rejected.
    const staleToken = jwt.sign({ sub: liveUser.id, role: liveUser.role, ver: 0 }, TEST_SECRET, { algorithm: 'HS256' });

    const res = await request(app)
      .post('/v1/me/push-token')
      .set('Authorization', `Bearer ${staleToken}`)
      .send({ token: 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]' });

    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Session revoked');
  });
});