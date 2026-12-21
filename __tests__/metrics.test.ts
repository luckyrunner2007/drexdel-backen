/**
 * PROJECT DREXDEL - PRODUCTION OPERATIONS INTEGRATION TESTS
 * Tests the real compiled app (imported once via `../src/app`) instead of a
 * hand-rolled stub, so the /metrics, /health and /ready endpoints plus the
  * error handler -> captureError wiring are exercised end-to-end.
 *
 * External services (Prisma, Redis, BullMQ) are mocked out — see the jest.mock
 * factories below — so no live database, broker, or network is required.
 */
import request from 'supertest';

// --- Mock external dependencies BEFORE importing the real app so module-load
//     side effects (validateRuntimeEnv, initMonitoring, chatBroker.initialize)
//     never touch real infrastructure. The .env file still supplies
//     JWT_SECRET + DATABASE_URL so env.ts validation passes. ---
const mockCheckDBHealth = jest.fn().mockResolvedValue(true);
const mockDisconnectDB = jest.fn().mockResolvedValue(undefined);
const mockConnectDB = jest.fn().mockResolvedValue(undefined);

jest.mock('../src/config/db', () => ({
  prisma: {
    $transaction: jest.fn(async (cb: any) => cb({})),
    user: { findUnique: jest.fn(), findFirst: jest.fn() },
    payment: { findUnique: jest.fn() },
  },
  checkDBHealth: mockCheckDBHealth,
  disconnectDB: mockDisconnectDB,
  connectDB: mockConnectDB,
}));

jest.mock('../src/config/redis', () => ({
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));
// Media upload depends on Supabase; mock it so loading the real app does not
// throw when SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are absent in the env.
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

// Import the real, exported app instance.
import { app } from '../src/app';
import { errorHandler } from '../src/middleware/errorHandler';

describe('Production operations endpoints', () => {
  it('GET /health returns 200 with status ok and process metadata', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(res.body).toHaveProperty('timestamp');
    expect(res.body).toHaveProperty('uptime');
    expect(res.body).toHaveProperty('pid');
    expect(res.body).toHaveProperty('version');
  });

  it('GET /ready returns 200 ready when the database is healthy', async () => {
    mockCheckDBHealth.mockResolvedValueOnce(true);
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body.ready).toBe(true);
    expect(res.body.database).toBe('ok');
    expect(res.body).toHaveProperty('realtime');
  });

  it('GET /ready returns 503 when the database is unhealthy', async () => {
    mockCheckDBHealth.mockResolvedValueOnce(false);
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.ready).toBe(false);
  });

  it('GET /metrics returns 200 with a structured (process/memory/requests) shape', async () => {
    const res = await request(app).get('/metrics').set('Accept', 'application/json');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('process');
    expect(res.body.process).toHaveProperty('pid');
    expect(res.body.process).toHaveProperty('uptime_seconds');
    expect(res.body.process).toHaveProperty('version');
    expect(res.body).toHaveProperty('memory');
    expect(res.body.memory).toHaveProperty('rss_bytes');
    expect(res.body.memory).toHaveProperty('heap_used_bytes');
    expect(res.body).toHaveProperty('requests');
    expect(res.body.requests).toHaveProperty('total');
    expect(res.body.requests).toHaveProperty('by_status');
    expect(res.body.requests).toHaveProperty('errors_total');
  });

    it('request counters increment across multiple requests', async () => {
    const before = (await request(app).get('/metrics').set('Accept', 'application/json')).body.requests.total;

    await request(app).get('/health');  // 200
    await request(app).get('/ready');   // 200
    await request(app).get('/health');  // 200

    const after = (await request(app).get('/metrics').set('Accept', 'application/json')).body.requests.total;
    // +3 successful requests plus +1 for the GET /metrics read itself.
    expect(after).toBe(before + 4);

    // 2xx bucket should reflect the three successful hits above.
    const metricsBody = (await request(app).get('/metrics').set('Accept', 'application/json')).body;
    expect(metricsBody.requests.by_status['2xx']).toBeGreaterThanOrEqual(3);
  });

  it('the error handler returns a sanitized 500 and records the error without leaking details', async () => {
    // Register a throwaway route after import, then re-register the error
    // handler so it sits AFTER this new route in the Express stack and can
    // intercept the thrown error (instead of the default finalhandler, which
    // returns an empty body).
    app.get('/__test__throw__', () => {
      throw new Error('boom — internal only');
    });
    app.use(errorHandler);

    const before = (await request(app).get('/metrics').set('Accept', 'application/json')).body.requests.errors_total;

    const res = await request(app).get('/__test__throw__');

    expect(res.status).toBe(500);
    // Must not leak the raw message or stack to clients.
    expect(res.body).toEqual({ error: 'Internal server error' });
    expect(res.body).not.toHaveProperty('stack');
    expect(res.body).not.toHaveProperty('message');

    const after = (await request(app).get('/metrics').set('Accept', 'application/json')).body.requests.errors_total;
    expect(after).toBe(before + 1);
  });
});
