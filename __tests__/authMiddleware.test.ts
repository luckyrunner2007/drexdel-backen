import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
    },
  },
}));
// requireAuth checks the token blacklist via cacheGet; mock Redis so the
// tests never attempt a real connection (which would hang/timeout).
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn(),
}));

const { prisma } = require('../src/config/db');
const { requireAuth } = require('../src/middleware/auth');

const app = express();
app.get('/protected', requireAuth, (req: any, res: any) => res.json({ user: req.user }));

beforeEach(() => {
  jest.clearAllMocks();
  process.env.JWT_SECRET = 'test-secret-000000000000000000000000000000000000';
});

test('allows request with valid HMAC token and populates role from DB', async () => {
  const sub = 'user-123';
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ id: sub, role: 'STAFF' });
  const token = jwt.sign({ sub, role: 'STAFF' }, process.env.JWT_SECRET as string, { expiresIn: '1h' });
  const res = await request(app).get('/protected').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  expect(res.body.user).toEqual({ sub, role: 'STAFF' });
});

test('rejects request with missing token', async () => {
  const res = await request(app).get('/protected');
  expect(res.status).toBe(401);
});

test('rejects invalid token', async () => {
  const res = await request(app).get('/protected').set('Authorization', 'Bearer invalidtoken');
  expect(res.status).toBe(401);
});
