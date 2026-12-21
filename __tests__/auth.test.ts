import jwt from 'jsonwebtoken';
import { requireAuth } from '../src/middleware/auth';
import request from 'supertest';
import bcrypt from 'bcrypt';

// Prevent real DB calls during unit tests by mocking Prisma
jest.mock('../src/config/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn().mockResolvedValue(null),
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

describe('requireAuth', () => {
  beforeEach(() => {
    delete process.env.JWT_SECRET;
  });

  it('returns a server error when JWT secret is missing', async () => {
    const req = {
      headers: { authorization: 'Bearer some-token' },
      path: '/protected',
    } as any;

    const res = {
      statusCode: 200,
      body: undefined as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    } as any;

    let nextCalled = false;
    await requireAuth(req, res, () => {
      nextCalled = true;
    });

    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'Server authentication misconfiguration' });
  });

  it('attaches the decoded user and calls next for valid tokens', async () => {
    process.env.JWT_SECRET = 'test-secret';

    const token = jwt.sign({ sub: 'user-123', role: 'ADMIN' }, 'test-secret', { expiresIn: '1h' });
    const req = {
      headers: { authorization: `Bearer ${token}` },
      path: '/protected',
    } as any;

    const res = {
      statusCode: 200,
      body: undefined as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    } as any;

    let nextCalled = false;
    await requireAuth(req, res, () => {
      nextCalled = true;
    });

        expect(nextCalled).toBe(true);
    expect(req.user).toEqual({ sub: 'user-123', role: 'ADMIN' });
    expect(res.statusCode).toBe(200);
  });
});

describe('Auth controller: password strength + OTP + logout', () => {
  // Fixed test secret - set explicitly so pre-existing tests that delete
  // process.env.JWT_SECRET cannot break integration requests.
  const TEST_SECRET = 'test-secret-000000000000000000000000000000000000';
  let token: string;
  let auth: { Authorization: string };
  const authUser = {
    id: 'user1',
    email: 'test@example.com',
    name: 'Test',
    role: 'CASUAL',
    phoneNumber: '+250700000001',
    passwordHash: 'hashed',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = TEST_SECRET;
    token = jwt.sign({ sub: 'user1', role: 'CASUAL' }, TEST_SECRET, { expiresIn: '1h' });
    auth = { Authorization: `Bearer ${token}` };
    prisma.user.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.id === 'user1') return authUser;
      return null;
    });
    prisma.user.findFirst.mockResolvedValue(authUser);
    (require('bcrypt').default.compare as jest.Mock).mockResolvedValue(true);
    (require('bcrypt').default.hash as jest.Mock).mockResolvedValue('newhash');
  });

  it('rejects signup with weak password (no digit)', async () => {
    const res = await request(app).post('/v1/auth/signup').send({
      name: 'Test User',
      email: 'test@example.com',
      phoneNumber: '+250700000001',
      password: 'StrongPass',
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('digit');
  });

  it('rejects signup with password too short', async () => {
    const res = await request(app).post('/v1/auth/signup').send({
      name: 'Test User',
      email: 'test@example.com',
      password: 'Ab1',
    });
    expect(res.status).toBe(400);
    // Zod schema rejects (<8 chars) at the validateBody middleware
    expect(res.body.error).toBe('Validation failed');
  });

  it('requests password reset OTP (200, enumeration-safe)', async () => {
    const res = await request(app).post('/v1/auth/forgot-password').send({
      identity: 'test@example.com',
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 400 for invalid OTP verification', async () => {
    // cacheGet returns null (no OTP stored) so verification fails
    const res = await request(app).post('/v1/auth/verify-otp').send({
      identity: 'test@example.com',
      otp: '123456',
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid or expired');
  });

  it('resets password enumeration-safe for non-existent user', async () => {
    prisma.user.findFirst.mockResolvedValueOnce(null);
    const res = await request(app).post('/v1/auth/reset-password').send({
      identity: 'ghost@example.com',
      newPassword: 'NewStrongPass1',
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('rejects password reset with weak new password', async () => {
    const res = await request(app).post('/v1/auth/reset-password').send({
      identity: 'test@example.com',
      newPassword: 'weak',
    });
    expect(res.status).toBe(400);
  });

  it('changes password successfully', async () => {
    const res = await request(app)
      .post('/v1/auth/change-password')
      .set(auth)
      .send({ currentPassword: 'OldPass123', newPassword: 'NewStrongPass1' });

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('changed');
  });

  it('rejects change-password when current password is wrong', async () => {
    (require('bcrypt').default.compare as jest.Mock).mockResolvedValueOnce(false);
    const res = await request(app)
      .post('/v1/auth/change-password')
      .set(auth)
      .send({ currentPassword: 'WrongPass', newPassword: 'NewStrongPass1' });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('incorrect');
  });

  it('logs out successfully with a valid token', async () => {
    const res = await request(app).post('/v1/auth/logout').set(auth).send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain('Logged out');
  });

    it('requires auth for logout without a token', async () => {
    const res = await request(app).post('/v1/auth/logout').send({});
    expect(res.status).toBe(401);
  });

  it('sends an email verification code (200)', async () => {
    const res = await request(app).post('/v1/auth/send-verification').set(auth).send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain('sent');
  });

  it('rejects email verification with an invalid code (400)', async () => {
    const res = await request(app)
      .post('/v1/auth/verify-email')
      .set(auth)
      .send({ code: '123456' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid or expired');
  });

  it('marks email verified with a valid code (200)', async () => {
    // requireAuth checks the token blacklist first (null), then
    // verifyEmailCode checks the per-user attempt count (null), then the
    // stored email code ('123456').
    const { cacheGet } = require('../src/config/redis');
    (cacheGet as jest.Mock)
      .mockResolvedValueOnce(null)          // token blacklist check
      .mockResolvedValueOnce(null)          // email verification attempt count
      .mockResolvedValueOnce('123456');     // stored email verification code
    const res = await request(app)
      .post('/v1/auth/verify-email')
      .set(auth)
      .send({ code: '123456' });
    expect(res.status).toBe(200);
    expect(res.body.message).toContain('verified');
  });

  it('rate-limits repeated verification code requests (429)', async () => {
    const { cacheGet } = require('../src/config/redis');
    (cacheGet as jest.Mock).mockResolvedValueOnce(null); // token blacklist
    (cacheGet as jest.Mock).mockResolvedValueOnce('3');  // already 3 codes sent
    const res = await request(app).post('/v1/auth/send-verification').set(auth).send({});
    expect(res.status).toBe(429);
    expect(res.body.message).toContain('Too many codes');
  });

  it('sends a phone verification code (200)', async () => {
    const res = await request(app)
      .post('/v1/auth/send-phone-verification')
      .set(auth)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain('phone');
  });

  it('rejects phone verification when account has no phone (400)', async () => {
    const noPhoneUser = { ...authUser, phoneNumber: null };
    // requireAuth lookup consumes the first Once; controller lookup consumes the second
    prisma.user.findUnique
      .mockResolvedValueOnce(authUser)
      .mockResolvedValueOnce(noPhoneUser);
    const res = await request(app)
      .post('/v1/auth/send-phone-verification')
      .set(auth)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('No phone number');
  });

  it('rejects phone verification with invalid code (400)', async () => {
    const res = await request(app)
      .post('/v1/auth/verify-phone')
      .set(auth)
      .send({ code: '123456' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid or expired');
  });

  it('marks phone verified with a valid code (200)', async () => {
    const { cacheGet } = require('../src/config/redis');
    (cacheGet as jest.Mock)
      .mockResolvedValueOnce(null)          // token blacklist check
      .mockResolvedValueOnce(null)          // phone verification attempt count
      .mockResolvedValueOnce('654321');     // stored phone verification code
    const res = await request(app)
      .post('/v1/auth/verify-phone')
      .set(auth)
      .send({ code: '654321' });
    expect(res.status).toBe(200);
    expect(res.body.message).toContain('verified');
  });

  it('rate-limits repeated phone verification requests (429)', async () => {
    const { cacheGet } = require('../src/config/redis');
    (cacheGet as jest.Mock).mockResolvedValueOnce(null); // token blacklist
    (cacheGet as jest.Mock).mockResolvedValueOnce('3');  // already 3 codes sent
    const res = await request(app)
      .post('/v1/auth/send-phone-verification')
      .set(auth)
      .send({});
    expect(res.status).toBe(429);
    expect(res.body.message).toContain('Too many codes');
  });
});
