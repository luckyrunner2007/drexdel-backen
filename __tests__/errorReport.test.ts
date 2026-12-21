/**
 * PROJECT DREXDEL - CLIENT ERROR REPORTING TESTS
 * FILE: __tests__/errorReport.test.ts
 *
 * Exercises POST /v1/errors/report (stores crash reports) and the admin-only
 * GET /v1/errors/reports list, with Prisma/Redis/Supabase mocked out the same
 * way as the presence suite so the full Express app boots in-process.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { errorReportController } from '../src/controllers/errorReportController';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    userFollow: { findMany: jest.fn() },
    ticket: { findFirst: jest.fn() },
    event: { findUnique: jest.fn(), findMany: jest.fn() },
    errorReport: { create: jest.fn(), findMany: jest.fn() },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

const redisStore = new Map<string, string>();
const redisClient = {
  get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
  scan: jest.fn().mockResolvedValue({ cursor: '0', keys: [] }),
  lPush: jest.fn(async () => 1),
  lTrim: jest.fn().mockResolvedValue('OK'),
  expire: jest.fn().mockResolvedValue(1),
  lRange: jest.fn(async (key: string) => (redisStore.get(key) || '').split('\n').filter(Boolean)),
  del: jest.fn(async (key: string) => {
    redisStore.delete(key);
    return 1;
  }),
};

jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn(async (key: string, value: string) => {
    redisStore.set(key, value);
  }),
  getRedisClient: jest.fn().mockResolvedValue(redisClient),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));
jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: {
    storage: { from: jest.fn().mockReturnValue({ upload: jest.fn(), getPublicUrl: jest.fn() }) },
    from: jest.fn().mockReturnValue({ select: jest.fn() }),
  },
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
  buildStoragePath: jest.fn((u: string, p: string, f: string) => u + '/' + p + '.' + f.split('.').pop()),
  isImageMime: jest.fn((m: string) => m.startsWith('image/')),
  isVideoMime: jest.fn((m: string) => m.startsWith('video/')),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const userToken = jwt.sign({ sub: 'me', role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });
const adminToken = jwt.sign({ sub: 'admin1', role: 'ADMIN' }, JWT_SECRET, { expiresIn: '1h' });

(prisma.user.findUnique as jest.Mock).mockImplementation(async ({ where }: any) => {
  if (where.id === 'me') return { id: 'me', role: 'CASUAL', presenceVisibility: 'FRIENDS_ONLY' };
  if (where.id === 'admin1') return { id: 'admin1', role: 'ADMIN', presenceVisibility: 'HIDDEN' };
  return null;
});

const auth = { Authorization: `Bearer ${userToken}` };
const adminAuth = { Authorization: `Bearer ${adminToken}` };

const VALID_REPORT = {
  message: 'Cannot read properties of undefined (reading "x")',
  stack: 'TypeError: read error\n    at useFoo (App:1:5)',
  componentStack: 'in Flaky\n    in RootErrorBoundary',
  platform: 'android',
  appVersion: '1.0.0',
    deviceInfo: { screenWidth: 390, screenHeight: 844 },
  url: 'https://drexdel.com/presence',
};

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.errorReport.create as jest.Mock).mockReset();
  (prisma.errorReport.create as jest.Mock).mockResolvedValue({ id: 'err_1' });
});

describe('POST /v1/errors/report', () => {

  it('stores an authenticated crash report and returns 201', async () => {
    const res = await request(app).post('/v1/errors/report').set(auth).send(VALID_REPORT);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, errorId: 'err_1' });
        expect(prisma.errorReport.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'me',
          message: VALID_REPORT.message,
          stack: VALID_REPORT.stack,
          componentStack: VALID_REPORT.componentStack,
          platform: 'android',
          appVersion: '1.0.0',
        }),
      }),
    );
  });

  it('rejects unauthenticated reports with 401', async () => {
    const res = await request(app).post('/v1/errors/report').send(VALID_REPORT);
    expect(res.status).toBe(401);
    expect(prisma.errorReport.create).not.toHaveBeenCalled();
  });

  it('rejects a malformed payload with 400', async () => {
    const res = await request(app).post('/v1/errors/report').set(auth).send({ platform: 'android' });
    expect(res.status).toBe(400);
    expect(prisma.errorReport.create).not.toHaveBeenCalled();
  });

  it('returns 500 when persisting the report fails', async () => {
    (prisma.errorReport.create as jest.Mock).mockRejectedValue(new Error('db down'));
    const res = await request(app).post('/v1/errors/report').set(auth).send(VALID_REPORT);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to record error report' });
  });

      it('truncates an oversized message before storage', async () => {
    // The validated route caps message at 4000 via zod, so exercise the
    // controller's defensive truncate() directly with an oversized payload.
    const create = prisma.errorReport.create as jest.Mock;
    create.mockResolvedValueOnce({ id: 'err_trunc' });

    const req: any = {
      user: { sub: 'me', role: 'CASUAL' },
      validatedBody: { ...VALID_REPORT, message: 'A'.repeat(9000) },
      get: () => 'agent',
    };
    let status: number | undefined;
    let body: any;
    const res: any = {
      status(n: number) {
        status = n;
        return this;
      },
      json(b: any) {
        body = b;
        return this;
      },
    };

    await errorReportController.report(req, res);
    expect(status).toBe(201);
    expect(body).toEqual({ success: true, errorId: 'err_trunc' });

    const call = create.mock.calls[create.mock.calls.length - 1][0];
    expect(call.data.message.length).toBeLessThanOrEqual(4000);
    expect(call.data.stack).toBe(VALID_REPORT.stack);
    expect(call.data.componentStack).toBe(VALID_REPORT.componentStack);
  });
});

describe('GET /v1/errors/reports', () => {
  beforeEach(() => {
    (prisma.errorReport.findMany as jest.Mock).mockResolvedValue([
      { id: 'e1', userId: 'me', platform: 'android', appVersion: '1.0.0', message: 'boom', createdAt: new Date().toISOString() },
    ]);
  });

  it('returns reports to an admin (200)', async () => {
    const res = await request(app).get('/v1/errors/reports').set(adminAuth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reports).toHaveLength(1);
    expect(res.body.reports[0]).toEqual({
      id: 'e1',
      userId: 'me',
      platform: 'android',
      appVersion: '1.0.0',
      message: 'boom',
      createdAt: expect.any(String),
    });
  });

  it('rejects non-admin callers with 403', async () => {
    const res = await request(app).get('/v1/errors/reports').set(auth);
    expect(res.status).toBe(403);
  });
});
