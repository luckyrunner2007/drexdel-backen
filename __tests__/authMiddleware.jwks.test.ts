import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';

// Prepare a keypair for RS256
import { generateKeyPairSync } from 'crypto';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubPem = publicKey.export({ type: 'pkcs1', format: 'pem' });
const privPem = privateKey.export({ type: 'pkcs1', format: 'pem' });

// Mock jwks-rsa to return a client that provides the public key
jest.mock('jwks-rsa', () => {
  return (opts: any) => ({
    getSigningKey: (kid: string, cb: any) => {
      // Simulate the object returned by jwks-rsa
      cb(null, {
        getPublicKey: () => pubPem,
      });
    },
  });
});

// Set JWKS URL and allow JWKS-only mode for this test before importing middleware
process.env.SUPABASE_JWKS_URL = 'https://example/.well-known/jwks.json';
process.env.ALLOW_JWKS_ONLY = 'true';

// Mock Prisma to avoid DB calls in the middleware
jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn().mockResolvedValue({ id: 'user-rs-1', role: 'ORGANISER' }) }
  }
}));
// requireAuth checks the token blacklist via cacheGet; mock Redis so the
// JWKS verification path is exercised without a real network connection.
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn(),
}));

const { requireAuth } = require('../src/middleware/auth');
const app = express();
app.get('/protected', requireAuth, (req: any, res: any) => res.json({ user: req.user }));

test('accepts valid RS256 token signed with mocked JWKS', async () => {
  const sub = 'user-rs-1';
  // Create token with kid
  // Type cast options to any to satisfy ts-jest typings for this test
  const token = jwt.sign({ sub, role: 'ORGANISER' }, privPem as any, { algorithm: 'RS256', expiresIn: '1h', header: { kid: 'kid-1' } } as any);

  const res = await request(app).get('/protected').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  expect(res.body.user.sub).toBe(sub);
});
