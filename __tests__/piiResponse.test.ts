/**
 * SECURITY HARDENING — no password / OTP may ever appear in an API response.
 *
 * Board row (PRODUCTION_LAUNCH_TODO line 59): "Request body PII: confirm no
 * password/OTP returned in any response".
 *
 * Instead of eyeballing controllers, every credential-bearing endpoint is driven
 * through the REAL Express app and each response body is deep-scanned for:
 *   1. sensitive KEYS anywhere in the JSON (`password*`, `otp`, `*Code`,
 *      `secretSeed`, `cryptographicToken`, `qrCodeString`, `devicePushToken`, …)
 *   2. any VALUE that looks like a bcrypt hash — so renaming a key cannot hide a
 *      leaked credential
 *   3. any VALUE equal to a secret we submitted (password / newPassword) or to
 *      the OTP the server just generated and stored
 * A static guard then scans the source so a future `res.json({ ...user })`
 * regression fails CI instead of shipping.
 *
 * Prisma / Redis / Supabase / bcrypt are mocked (no live services needed). OTP
 * generation is REAL: the codes asserted against are read back from the store
 * call the controller itself made, so the assertions track actual behaviour.
 */
import jwt from 'jsonwebtoken';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    userFollow: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    userAttendedEvent: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  cacheDel: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn().mockResolvedValue(null),
}));

jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: null,
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
  buildStoragePath: jest.fn(),
  isImageMime: jest.fn().mockReturnValue(false),
  isVideoMime: jest.fn().mockReturnValue(false),
}));

// The hash below is shaped like a real bcrypt digest on purpose: if any response
// ever echoed it, the "no bcrypt value in a response" scan must catch it.
jest.mock('bcrypt', () => ({
  __esModule: true,
  default: {
    compare: jest.fn().mockResolvedValue(true),
    hash: jest.fn().mockResolvedValue('$2b$12$K3JmockedHashedValueForThePiiProbe00000000000000000000'),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const redis = require('../src/config/redis');

/** Key names that must never be serialized to a client, in any casing. */
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'passwordsalt',
  'passwd',
  'pwd',
  'otp',
  'otpcode',
  'verificationcode',
  'verifycode',
  'resetcode',
  'secretseed',
  'cryptographictoken',
  'qrcodestring',
  'devicepushtoken',
  'devicetoken',
  'tokenhash',
  'refreshtokenhash',
  'idempotencykey',
]);

const BCRYPT_VALUE = /^\$2[aby]?\$\d{2}\$/;

type StringHit = { path: string; value: string };

function walkStrings(value: unknown, path: string, hits: StringHit[]): void {
  if (typeof value === 'string') {
    hits.push({ path, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkStrings(item, `${path}[${i}]`, hits));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      walkStrings(child, `${path}.${key}`, hits);
    }
  }
}

function allStrings(body: unknown): StringHit[] {
  const hits: StringHit[] = [];
  walkStrings(body, '$', hits);
  return hits;
}

/** Paths of response keys that must never be serialized to a client. */
function sensitiveKeyPaths(body: unknown): string[] {
  const hits: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${path}[${i}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const childPath = `${path}.${key}`;
        if (SENSITIVE_KEYS.has(key.toLowerCase())) hits.push(childPath);
        visit(child, childPath);
      }
    }
  };
  visit(body, '$');
  return hits;
}

/**
 * Every reason `body` would be unsafe to hand to a client. An empty array means
 * the response is clean; the assertions below report the exact offending path.
 */
function piiViolations(body: unknown, secrets: string[] = []): string[] {
  const violations = sensitiveKeyPaths(body).map((path) => `sensitive key serialized: ${path}`);
  for (const { path, value } of allStrings(body)) {
    if (BCRYPT_VALUE.test(value)) violations.push(`bcrypt-hash-looking value at ${path}`);
    for (const secret of secrets) {
      if (secret && secret.length >= 4 && value.includes(secret)) {
        violations.push(`secret value echoed at ${path}`);
      }
    }
  }
  return violations;
}

function expectNoPii(body: unknown, secrets: string[] = []): void {
  expect(piiViolations(body, secrets)).toEqual([]);
}

const TEST_SECRET = 'test-secret-000000000000000000000000000000000000';
const USER_ID = 'user1';
const SUBMITTED_PASSWORD = 'PiiProbe-Passw0rd';
const SUBMITTED_NEW_PASSWORD = 'PiiProbe-Rotated1';
const MOCKED_HASH = '$2b$12$K3JmockedHashedValueForThePiiProbe00000000000000000000';

const authUser = {
  id: USER_ID,
  email: 'pii-probe@example.com',
  name: 'PII Probe',
  username: 'piiprobe',
  role: 'CASUAL',
  phoneNumber: '+250700000009',
  passwordHash: MOCKED_HASH,
  avatarUrl: null,
  bio: null,
  isAccountLocked: false,
  lockedUntil: null,
  failedLoginAttempts: 0,
  tokenVersion: 1,
  emailVerifiedAt: null,
  phoneVerifiedAt: null,
  devicePushToken: null,
  escrowBalance: 0,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

let auth: { Authorization: string };

/** The OTP the server generated and stored for `key` during the last request. */
function generatedOtp(key: string): string {
  const call = (redis.cacheSet as jest.Mock).mock.calls.find(([k]: [string]) => k === key);
  const code = call?.[1];
  expect(typeof code).toBe('string');
  return String(code);
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.JWT_SECRET = TEST_SECRET;
  // Mirror the claims `issueToken` produces: M8's `ver` must match the row's
  // tokenVersion, otherwise requireAuth correctly treats the token as revoked.
  const token = jwt.sign({ sub: USER_ID, role: 'CASUAL', ver: 1 }, TEST_SECRET, { expiresIn: '1h' });
  auth = { Authorization: `Bearer ${token}` };

  (prisma.user.findUnique as jest.Mock)
    .mockReset()
    .mockImplementation(async (args: any) => (args?.where?.id === USER_ID ? authUser : null));
  (prisma.user.findFirst as jest.Mock).mockReset().mockResolvedValue(authUser);
  (prisma.user.create as jest.Mock).mockReset().mockResolvedValue(authUser);
  (prisma.user.update as jest.Mock).mockReset().mockResolvedValue(authUser);
  (prisma.user.updateMany as jest.Mock).mockReset().mockResolvedValue({ count: 1 });

  (redis.cacheGet as jest.Mock).mockReset().mockResolvedValue(null);
  (redis.cacheSet as jest.Mock).mockReset().mockResolvedValue(undefined);
  (redis.getRedisClient as jest.Mock).mockReset().mockResolvedValue(null);

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const bcryptMock = require('bcrypt').default;
  (bcryptMock.compare as jest.Mock).mockReset().mockResolvedValue(true);
  (bcryptMock.hash as jest.Mock).mockReset().mockResolvedValue(MOCKED_HASH);
});

describe('Credential-bearing responses never leak password material', () => {
  it('signup returns a 201 with no password, hash, or salt anywhere in the body', async () => {
    const res = await request(app).post('/v1/auth/signup').send({
      name: 'PII Probe',
      email: 'pii-probe@example.com',
      phoneNumber: '+250700000009',
      password: SUBMITTED_PASSWORD,
    });

    expect(res.status).toBe(201);
    expectNoPii(res.body, [SUBMITTED_PASSWORD, MOCKED_HASH]);
    expect(res.text).not.toContain(SUBMITTED_PASSWORD);
  });

  it('login returns tokens but never the password or the stored hash', async () => {
    const res = await request(app).post('/v1/auth/login').send({
      identity: 'pii-probe@example.com',
      password: SUBMITTED_PASSWORD,
    });

    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expectNoPii(res.body, [SUBMITTED_PASSWORD, MOCKED_HASH]);
    expect(res.text).not.toContain(MOCKED_HASH);
  });

  it('change-password never echoes the current or the new password', async () => {
    const res = await request(app)
      .post('/v1/auth/change-password')
      .set(auth)
      .send({ currentPassword: SUBMITTED_PASSWORD, newPassword: SUBMITTED_NEW_PASSWORD });

    expect(res.status).toBe(200);
    expectNoPii(res.body, [SUBMITTED_PASSWORD, SUBMITTED_NEW_PASSWORD, MOCKED_HASH]);
    expect(res.text).not.toContain(SUBMITTED_NEW_PASSWORD);
  });

  it('reset-password never echoes the new password or the stored hash', async () => {
    // The reset gate: a just-verified OTP for this identity.
    (redis.cacheGet as jest.Mock).mockResolvedValueOnce('1');

    const res = await request(app).post('/v1/auth/reset-password').send({
      identity: 'pii-probe@example.com',
      newPassword: SUBMITTED_NEW_PASSWORD,
    });

    expect(res.status).toBe(200);
    expectNoPii(res.body, [SUBMITTED_NEW_PASSWORD, MOCKED_HASH]);
    expect(res.text).not.toContain(SUBMITTED_NEW_PASSWORD);
  });

  it('change-password failure paths stay generic (no password echoed on error)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('bcrypt').default.compare.mockResolvedValueOnce(false);

    const res = await request(app)
      .post('/v1/auth/change-password')
      .set(auth)
      .send({ currentPassword: SUBMITTED_PASSWORD, newPassword: SUBMITTED_NEW_PASSWORD });

    expect(res.status).toBe(400);
    expectNoPii(res.body, [SUBMITTED_PASSWORD, SUBMITTED_NEW_PASSWORD, MOCKED_HASH]);
  });
});

describe('OTP responses never echo the code the server generated', () => {
  it('forgot-password (account rescue) withholds the generated OTP', async () => {
    const res = await request(app)
      .post('/v1/auth/forgot-password')
      .send({ identity: 'pii-probe@example.com' });

    expect(res.status).toBe(200);

    const otp = generatedOtp(`otp:${USER_ID}`);
    expect(otp).toMatch(/^\d{6}$/);
    // The code is real and was stored server-side — and it must not come back.
    expect(res.text).not.toContain(otp);
    expectNoPii(res.body, [otp]);
  });

  it('send-verification withholds the generated email code', async () => {
    const res = await request(app).post('/v1/auth/send-verification').set(auth).send({});

    expect(res.status).toBe(200);

    const code = generatedOtp(`emailverify:${USER_ID}`);
    expect(code).toMatch(/^\d{6}$/);
    expect(res.text).not.toContain(code);
    expectNoPii(res.body, [code]);
  });

  it('send-phone-verification withholds the generated SMS code', async () => {
    const res = await request(app).post('/v1/auth/send-phone-verification').set(auth).send({});

    expect(res.status).toBe(200);

    const code = generatedOtp(`phoneverify:${USER_ID}`);
    expect(code).toMatch(/^\d{6}$/);
    expect(res.text).not.toContain(code);
    expectNoPii(res.body, [code]);
  });

  it('verify-otp confirms success without repeating the submitted code', async () => {
    const submittedOtp = '654321';
    // requireAuth's blacklist lookup is not involved; attempts → null, stored → code.
    (redis.cacheGet as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(submittedOtp);

    const res = await request(app)
      .post('/v1/auth/verify-otp')
      .send({ identity: 'pii-probe@example.com', otp: submittedOtp });

    expect(res.status).toBe(200);
    expect(res.text).not.toContain(submittedOtp);
    expectNoPii(res.body, [submittedOtp]);
  });

  it('verify-email and verify-phone confirm success without repeating the code', async () => {
    (redis.cacheGet as jest.Mock)
      .mockResolvedValueOnce(null)   // requireAuth token-blacklist lookup
      .mockResolvedValueOnce(null)   // verification attempt counter
      .mockResolvedValueOnce('123456'); // stored email code

    const emailRes = await request(app)
      .post('/v1/auth/verify-email')
      .set(auth)
      .send({ code: '123456' });
    expect(emailRes.status).toBe(200);
    expect(emailRes.text).not.toContain('123456');
    expectNoPii(emailRes.body, ['123456']);

    (redis.cacheGet as jest.Mock)
      .mockResolvedValueOnce(null)   // requireAuth token-blacklist lookup
      .mockResolvedValueOnce(null)   // verification attempt counter
      .mockResolvedValueOnce('654321'); // stored phone code

    const phoneRes = await request(app)
      .post('/v1/auth/verify-phone')
      .set(auth)
      .send({ code: '654321' });
    expect(phoneRes.status).toBe(200);
    expect(phoneRes.text).not.toContain('654321');
    expectNoPii(phoneRes.body, ['654321']);
  });
});

describe('Profile responses expose a whitelist, never the user row', () => {
  it('GET /v1/users/me returns the owner profile without credentials or device tokens', async () => {
    const res = await request(app).get('/v1/users/me').set(auth).send();

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(authUser.email);
    expectNoPii(res.body, [MOCKED_HASH]);
    // Positive control: assert the whitelist we expect, so "no PII" cannot be
    // satisfied by an empty/omitted payload.
    expect(Object.keys(res.body.user).sort()).toEqual(
      ['avatarUrl', 'bio', 'email', 'emailVerified', 'id', 'name', 'phoneVerified', 'role', 'username'].sort()
    );
  });

  it('GET /v1/users/:identifier public profile hides email, phone, and the hash', async () => {
    (prisma.user.findUnique as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.id === USER_ID || args?.where?.username === 'piiprobe' ? authUser : null
    );

    const res = await request(app).get('/v1/users/@piiprobe').set(auth).send();

    expect(res.status).toBe(200);
    expectNoPii(res.body, [MOCKED_HASH]);
    expect(res.body.profile.email).toBeUndefined();
    expect(res.body.profile.phoneNumber).toBeUndefined();
    expect(res.body.profile.passwordHash).toBeUndefined();
    expect(res.body.profile.devicePushToken).toBeUndefined();
  });
});

describe('Static guard: response construction cannot regress', () => {
  const SRC = path.join(__dirname, '..', 'src');
  const files = [path.join(SRC, 'controllers'), path.join(SRC, 'middleware')].flatMap((dir) =>
    fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, f))
  );

  // Fields that must NEVER be serialized to any client, in key position
  // (`name:`), so validation messages that merely mention a field are ignored.
  // `qrCodeString` is deliberately NOT listed: `GET /tickets/:id/qr` returns it
  // to the ticket OWNER (or STAFF) by design — it is derived per request from
  // `cryptographicToken`, which is the value that must never leave the server.
  const NEVER_SERIALIZED_FIELDS = /(\bpasswordHash\b|\bcryptographicToken\b|\bsecretSeed\b|\bdevicePushToken\b)\s*:/;

  it('no response literal serializes a credential field', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const line of source.split('\n')) {
        if (/json\(/.test(line) && NEVER_SERIALIZED_FIELDS.test(line)) {
          offenders.push(`${path.basename(file)}: ${line.trim().slice(0, 140)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no response spreads a whole user, peer, or target record', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const line of source.split('\n')) {
        if (/json\(/.test(line) && /\.\.\.(user|target|found|other|peer)\b/.test(line)) {
          offenders.push(`${path.basename(file)}: ${line.trim().slice(0, 140)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});



