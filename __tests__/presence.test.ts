/**
 * PROJECT DREXDEL - PRESENCE & GEOLOCATION INTEGRATION TESTS
 * FILE: __tests__/presence.test.ts
 *
 * Exercises the real Express app + presenceController with Prisma/Redis
 * mocked out. Covers the full "Who's here now" lifecycle:
 *   - ticket + geofence verified heartbeat
 *   - privacy controls (PUBLIC / FRIENDS_ONLY / HIDDEN)
 *   - friend-arrival notification feeds
 *   - live events map payload (with friend coordinates)
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    userFollow: { findMany: jest.fn() },
    ticket: { findFirst: jest.fn() },
    event: { findUnique: jest.fn(), findMany: jest.fn() },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

// In-memory Redis store so arrival feeds + presence keys behave like real Redis.
const redisStore = new Map<string, string>();
const redisClient = {
  get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
  scan: jest.fn().mockResolvedValue({ cursor: '0', keys: [] }),
  lPush: jest.fn(async (key: string, value: string) => {
    const list = (redisStore.get(key) || '').split('\n').filter(Boolean);
    list.unshift(value);
    redisStore.set(key, list.join('\n'));
    return list.length;
  }),
  lTrim: jest.fn().mockResolvedValue('OK'),
  expire: jest.fn().mockResolvedValue(1),
  lRange: jest.fn(async (key: string) => (redisStore.get(key) || '').split('\n').filter(Boolean)),
  del: jest.fn(async (key: string) => { redisStore.delete(key); return 1; }),
};

jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn(async (key: string, value: string) => { redisStore.set(key, value); }),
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
const token = jwt.sign({ sub: 'me', role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: `Bearer ${token}` };

// requireAuth + heartbeat both look up 'me'; key the mock on the queried id.
(prisma.user.findUnique as jest.Mock).mockImplementation(async ({ where }: any) => {
  if (where.id === 'me') return { id: 'me', role: 'CASUAL', presenceVisibility: 'FRIENDS_ONLY' };
  return null;
});

const EVENT = {
  id: 'cjld2cjxh0000qzrmn831i7rn',
  title: 'Global AI Summit 2026',
  location: 'Kigali Convention Centre',
  latitude: -1.9546,
  longitude: 30.0926,
};

const presentPayload = (over: any = {}) =>
  JSON.stringify({
    userId: over.userId || 'friend1',
    eventId: EVENT.id,
    at: Date.now(),
    inside: over.inside ?? true,
    lat: over.lat ?? -1.95,
    lng: over.lng ?? 30.09,
    visibility: over.visibility || 'FRIENDS_ONLY',
  });

beforeEach(() => {
  redisStore.clear();
  jest.clearAllMocks();

  // Reset once-queues left over from prior tests (clearAllMocks keeps them),
  // then re-establish clean defaults for every mock used by the controllers.
  (prisma.user.findUnique as jest.Mock).mockReset().mockImplementation(async ({ where }: any) => {
    if (where.id === 'me') return { id: 'me', role: 'CASUAL', presenceVisibility: 'FRIENDS_ONLY' };
    return null;
  });
  (prisma.user.findMany as jest.Mock).mockReset().mockResolvedValue([]);
  (prisma.user.update as jest.Mock).mockReset().mockResolvedValue({});
  (prisma.userFollow.findMany as jest.Mock).mockReset().mockResolvedValue([]);
  (prisma.ticket.findFirst as jest.Mock).mockReset().mockResolvedValue({ id: 't1', userId: 'me', eventId: EVENT.id, status: 'BOOKED' });
  (prisma.event.findUnique as jest.Mock).mockReset().mockResolvedValue(EVENT);
  (prisma.event.findMany as jest.Mock).mockReset().mockResolvedValue([EVENT]);
  (redisClient.scan as jest.Mock).mockReset().mockResolvedValue({ cursor: '0', keys: [] });
  (redisClient.get as jest.Mock).mockReset().mockImplementation(async (key: string) => redisStore.get(key) ?? null);
  (redisClient.lPush as jest.Mock).mockReset().mockImplementation(async (key: string, value: string) => {
    const list = (redisStore.get(key) || '').split('\n').filter(Boolean);
    list.unshift(value);
    redisStore.set(key, list.join('\n'));
    return list.length;
  });
  (redisClient.lRange as jest.Mock).mockReset().mockImplementation(async (key: string) =>
    (redisStore.get(key) || '').split('\n').filter(Boolean),
  );
  (redisClient.del as jest.Mock).mockReset().mockImplementation(async (key: string) => { redisStore.delete(key); return 1; });
  (redisClient.lTrim as jest.Mock).mockReset().mockResolvedValue('OK');
  (redisClient.expire as jest.Mock).mockReset().mockResolvedValue(1);
});
describe('POST /v1/presence/heartbeat', () => {
  const body = { eventId: EVENT.id, lat: -1.9546, lng: 30.0926 };

  it('returns 401 without a token', async () => {
    const res = await request(app).post('/v1/presence/heartbeat').send(body);
    expect(res.status).toBe(401);
  });

  it('returns 403 for a user without a BOOKED ticket', async () => {
    (prisma.ticket.findFirst as jest.Mock).mockResolvedValueOnce(null);
    const res = await request(app).post('/v1/presence/heartbeat').set(auth).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/ticket/i);
  });

  it('rejects an invalid eventId shape (400)', async () => {
    const res = await request(app).post('/v1/presence/heartbeat').set(auth).send({ eventId: 'nope', lat: 0, lng: 0 });
    expect(res.status).toBe(400);
  });

  it('stores presence and notifies followers when inside the geofence', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValueOnce([{ followerId: 'follower1' }]);
    const res = await request(app).post('/v1/presence/heartbeat').set(auth).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, inside: true, shared: true, visibility: 'FRIENDS_ONLY' });
    const key = `presence:event:${EVENT.id}:me`;
    expect(redisStore.get(key)).toContain('"inside":true');
    const feed = redisStore.get('presence:arrival:follower1');
    expect(feed).toBeTruthy();
    expect(feed).toContain('"friendId":"me"');
    expect((prisma.userFollow.findMany as jest.Mock).mock.calls[0][0].where.followeeId).toBe('me');
    expect((prisma.userFollow.findMany as jest.Mock).mock.calls[0][0].where.status).toBe('ACCEPTED');
  });

  it('marks the heartbeat outside the geofence without notifying followers', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([{ followerId: 'follower1' }]);
    const res = await request(app)
      .post('/v1/presence/heartbeat')
      .set(auth)
      .send({ eventId: EVENT.id, lat: 1.3521, lng: 103.8198 }); // Singapore: far outside 150m
    expect(res.status).toBe(200);
    expect(res.body.inside).toBe(false);
    expect(redisStore.get('presence:arrival:follower1')).toBeFalsy();
    expect(redisStore.get(`presence:event:${EVENT.id}:me`)).toContain('"inside":false');
  });

  it('does NOT notify twice for repeated heartbeats while still inside', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValueOnce([{ followerId: 'follower1' }]);
    redisStore.set(`presence:event:${EVENT.id}:me`, presentPayload({ userId: 'me' }));
    const res = await request(app).post('/v1/presence/heartbeat').set(auth).send(body);
    expect(res.status).toBe(200);
    expect(redisStore.get('presence:arrival:follower1')).toBeFalsy();
  });

  it('honours HIDDEN privacy: acknowledges locally but never shares', async () => {
    (prisma.user.findUnique as jest.Mock).mockImplementation(async ({ where }: any) => {
      if (where.id === 'me') return { id: 'me', role: 'CASUAL', presenceVisibility: 'HIDDEN' };
      return null;
    });
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([{ followerId: 'follower1' }]);
    const res = await request(app).post('/v1/presence/heartbeat').set(auth).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, inside: true, shared: false, visibility: 'HIDDEN' });
    expect(redisStore.get(`presence:event:${EVENT.id}:me`)).toBeFalsy();
    expect(redisStore.get('presence:arrival:follower1')).toBeFalsy();
  });
});

describe('GET /v1/presence/events', () => {
  it('returns an empty list when the viewer has no friends', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValueOnce([]);
    const res = await request(app).get('/v1/presence/events').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, events: [] });
  });

  it('returns events with friend coordinates for the radar map', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValueOnce([{ followeeId: 'friend1' }]);
    redisStore.set(`presence:event:${EVENT.id}:friend1`, presentPayload({ userId: 'friend1', lat: -1.953, lng: 30.0905 }));
    (redisClient.scan as jest.Mock).mockResolvedValueOnce({ cursor: '0', keys: [`presence:event:${EVENT.id}:friend1`] });
    (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'friend1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false },
    ]);

    const res = await request(app).get('/v1/presence/events').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0].id).toBe(EVENT.id);
    expect(res.body.events[0].members).toHaveLength(1);
    expect(res.body.events[0].members[0]).toMatchObject({
      id: 'friend1',
      name: 'Sam',
      lat: -1.953,
      lng: 30.0905,
    });
  });

  it('excludes HIDDEN friends and out-of-geofence heartbeats', async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValueOnce([
      { followeeId: 'friend1' },
      { followeeId: 'friend2' },
      { followeeId: 'friend3' },
    ]);
    redisStore.set(`presence:event:${EVENT.id}:friend1`, presentPayload({ userId: 'friend1', visibility: 'HIDDEN' }));
    redisStore.set(`presence:event:${EVENT.id}:friend2`, presentPayload({ userId: 'friend2', inside: false }));
    redisStore.set(`presence:event:${EVENT.id}:friend3`, presentPayload({ userId: 'friend3', visibility: 'PUBLIC' }));
    (redisClient.scan as jest.Mock).mockResolvedValueOnce({
      cursor: '0',
      keys: [`presence:event:${EVENT.id}:friend1`, `presence:event:${EVENT.id}:friend2`, `presence:event:${EVENT.id}:friend3`],
    });
    (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'friend3', name: 'Dee', username: 'dee', avatarUrl: null, isVerified: false },
    ]);

    const res = await request(app).get('/v1/presence/events').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0].members).toHaveLength(1);
    expect(res.body.events[0].members[0].id).toBe('friend3');
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: expect.arrayContaining(['friend3']) } } }),
    );
  });
});

describe('GET /v1/presence/notifications', () => {
  it('returns an empty feed when there are no arrivals', async () => {
    const res = await request(app).get('/v1/presence/notifications').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, arrivals: [] });
  });

  it('returns enriched friend-arrival entries', async () => {
    redisStore.set(
      'presence:arrival:me',
      JSON.stringify({ friendId: 'friend1', eventId: EVENT.id, eventTitle: EVENT.title, at: 1723000000000 }),
    );
    (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'friend1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false },
    ]);

    const res = await request(app).get('/v1/presence/notifications').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.arrivals).toHaveLength(1);
    expect(res.body.arrivals[0]).toMatchObject({
      friendId: 'friend1',
      eventId: EVENT.id,
      eventTitle: EVENT.title,
      friend: { id: 'friend1', name: 'Sam' },
    });
  });
});

describe('DELETE /v1/presence/notifications', () => {
  it('clears the arrival feed for the viewer', async () => {
    redisStore.set('presence:arrival:me', JSON.stringify({ friendId: 'friend1', eventId: EVENT.id, at: 1 }));
    const res = await request(app).delete('/v1/presence/notifications').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(redisStore.get('presence:arrival:me')).toBeFalsy();
  });
});

describe('GET /v1/presence/visibility', () => {
  it('reads the caller presence visibility from the profile', async () => {
    (prisma.user.findUnique as jest.Mock).mockImplementation(async ({ where }: any) => {
      if (where.id === 'me') return { id: 'me', role: 'CASUAL', presenceVisibility: 'PUBLIC' };
      return null;
    });
    const res = await request(app).get('/v1/presence/visibility').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, visibility: 'PUBLIC', ...(res.body.stopped !== undefined ? { stopped: expect.any(Number) } : {}) });
  });

  it('falls back to FRIENDS_ONLY when the profile has no setting', async () => {
    const res = await request(app).get('/v1/presence/visibility').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, visibility: 'FRIENDS_ONLY' });  });
});

describe('PATCH /v1/presence/visibility', () => {
  it('updates the caller presence visibility (200)', async () => {
    (prisma.user.update as jest.Mock).mockResolvedValueOnce({ id: 'me', presenceVisibility: 'HIDDEN' });
    const res = await request(app).patch('/v1/presence/visibility').set(auth).send({ visibility: 'HIDDEN' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, visibility: 'HIDDEN' });
    expect(res.body).toHaveProperty('stopped');
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'me' },
      data: { presenceVisibility: 'HIDDEN' },
    });
  });

  it('rejects an invalid visibility value (400)', async () => {
    const res = await request(app).patch('/v1/presence/visibility').set(auth).send({ visibility: 'ONLINE' });
    expect(res.status).toBe(400);
  });
});
