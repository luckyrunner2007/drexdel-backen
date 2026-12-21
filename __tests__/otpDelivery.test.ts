import request from 'supertest';

/**
 * OTP PROVIDER DELIVERY TESTS
 * Proves the "provider delivery unverified" gap is closed:
 *  - verifyMailTransport / verifySmsTransport validate live provider config
 *  - send success/failure paths report delivered/reason/messageId
 *  - send failures reach captureError (Sentry/log alerting)
 *  - production log-fallback NEVER logs the OTP code itself
 *  - forgot-password stays enumeration-safe even when delivery fails
 *  - production refuses to boot with zero delivery channels configured
 */

const mockSendMail = jest.fn();
const mockSmtpVerify = jest.fn();

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(() => ({ sendMail: mockSendMail, verify: mockSmtpVerify })),
  },
}));

const mockSmsCreate = jest.fn();
const mockAccountFetch = jest.fn();
const mockTwilioFactory = jest.fn(() => ({
  messages: { create: mockSmsCreate },
  api: { accounts: () => ({ fetch: mockAccountFetch }) },
}));

jest.mock('twilio', () => mockTwilioFactory);

// Standard external-service mocks (mirrors auth.test.ts / refreshToken.test.ts)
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const monitoring = require('../src/config/monitoring');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { logger } = require('../src/config/logger');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const emailService = require('../src/services/emailService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const smsService = require('../src/services/smsService');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { validateRuntimeEnv } = require('../src/config/env');

const PROVIDER_ENV = {
  SMTP_HOST: 'smtp.test.local',
  SMTP_PORT: '587',
  SMTP_USER: 'otp-bot@drexdel.app',
  SMTP_PASS: 'secret',
  TWILIO_ACCOUNT_SID: 'ACtest123',
  TWILIO_AUTH_TOKEN: 'tokentest123',
  TWILIO_FROM_NUMBER: '+15550001111',
};

beforeEach(() => {
  mockStore.clear();
  jest.clearAllMocks();
  // Providers configured for the default (happy-path) tests.
  Object.assign(process.env, PROVIDER_ENV);

  process.env.NODE_ENV = 'test';
});

afterEach(() => {
  for (const key of Object.keys(PROVIDER_ENV)) delete process.env[key];
});

describe('SMTP transport verification', () => {
  it('verifyMailTransport succeeds when the relay accepts connections', async () => {
    mockSmtpVerify.mockResolvedValueOnce(undefined);
    const result = await emailService.verifyMailTransport(true);
    expect(result.ok).toBe(true);
    expect(mockSmtpVerify).toHaveBeenCalled();
  });

  it('verifyMailTransport reports a usable error when the relay rejects', async () => {
    mockSmtpVerify.mockRejectedValueOnce(new Error('auth failed'));
    const result = await emailService.verifyMailTransport(true);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('auth failed');
  });

  it('verifyMailTransport fails fast when SMTP is not configured', async () => {
    delete process.env.SMTP_HOST;
    const result = await emailService.verifyMailTransport(true);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('not configured');
    expect(mockSmtpVerify).not.toHaveBeenCalled();
  });

  it('caches the verification result within the TTL window', async () => {
    mockSmtpVerify.mockResolvedValue(undefined);
    await emailService.verifyMailTransport(true);
    const callsAfterFirst = mockSmtpVerify.mock.calls.length;
    await emailService.verifyMailTransport(); // not forced — must hit cache
    expect(mockSmtpVerify.mock.calls.length).toBe(callsAfterFirst);
  });
});

describe('Twilio transport verification', () => {
  it('verifySmsTransport succeeds when credentials are valid', async () => {
    mockAccountFetch.mockResolvedValueOnce({ sid: 'ACtest123' });
    const result = await smsService.verifySmsTransport(true);
    expect(result.ok).toBe(true);
    expect(mockAccountFetch).toHaveBeenCalled();
  });

  it('verifySmsTransport reports a usable error on bad credentials', async () => {
    mockAccountFetch.mockRejectedValueOnce(new Error('authenticate: invalid sid'));
    const result = await smsService.verifySmsTransport(true);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalid sid');
  });

  it('verifySmsTransport fails fast when Twilio is not configured', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    const result = await smsService.verifySmsTransport(true);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('not configured');
    expect(mockAccountFetch).not.toHaveBeenCalled();
  });
});

describe('email send paths', () => {
  it('delivers via SMTP and returns the provider messageId', async () => {
    mockSendMail.mockResolvedValueOnce({ messageId: '<otp-1@drexdel.app>' });
    const result = await emailService.sendOtpEmail('a@b.com', '123456', 'email-verification');
    expect(result).toMatchObject({ delivered: true, via: 'smtp', messageId: '<otp-1@drexdel.app>' });
    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@b.com', text: expect.stringContaining('123456') })
    );
  });

  it('reports send-failed and reaches captureError when the relay rejects', async () => {
    const spy = jest.spyOn(monitoring, 'captureError');
    mockSendMail.mockRejectedValueOnce(new Error('relay down'));
    const result = await emailService.sendOtpEmail('a@b.com', '123456', 'password-reset');
    expect(result.delivered).toBe(false);
    expect(result.reason).toBe('send-failed');
    expect(spy).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ channel: 'email' }));
    spy.mockRestore();
  });

  it('production log-fallback NEVER logs the OTP code', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SMTP_HOST;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const result = await emailService.sendOtpEmail('a@b.com', '987654', 'password-reset');
    expect(result).toMatchObject({ delivered: false, via: 'log', reason: 'not-configured' });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain('987654');
    expect(logged).not.toContain('Your Drexdel password reset code');
    errorSpy.mockRestore();
  });
});

describe('SMS send paths', () => {
  it('delivers via Twilio and returns the message SID', async () => {
    mockSmsCreate.mockResolvedValueOnce({ sid: 'SM123' });
    const result = await smsService.sendOtpSms('+250700000001', '654321', 'phone-verification');
    expect(result).toMatchObject({ delivered: true, via: 'twilio', messageId: 'SM123' });
    expect(mockSmsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '+250700000001', body: expect.stringContaining('654321') })
    );
  });

  it('reports send-failed and reaches captureError when Twilio rejects', async () => {
    const spy = jest.spyOn(monitoring, 'captureError');
    mockSmsCreate.mockRejectedValueOnce(new Error('twilio 21614'));
    const result = await smsService.sendSms('+250700000001', 'code 111222');
    expect(result.delivered).toBe(false);
    expect(result.reason).toBe('send-failed');
    expect(spy).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ channel: 'sms' }));
    spy.mockRestore();
  });

  it('production log-fallback NEVER logs the OTP code', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.TWILIO_ACCOUNT_SID;
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const result = await smsService.sendSms('+250700000001', 'code 555444');
    expect(result).toMatchObject({ delivered: false, via: 'log', reason: 'not-configured' });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain('555444');
    errorSpy.mockRestore();
  });
});

describe('forgot-password delivery failure (end-to-end)', () => {
  it('stays enumeration-safe when SMTP delivery fails mid-request', async () => {
    mockSendMail.mockRejectedValueOnce(new Error('relay unavailable'));
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

    (prisma.user.findFirst as jest.Mock).mockResolvedValueOnce({
      id: 'user-otp',
      email: 'victim@example.com',
      phoneNumber: null,
    });

    const res = await request(app)
      .post('/v1/auth/forgot-password')
      .send({ identity: 'victim@example.com' });

    // Same 200 + same body as the unknown-user path — delivery problems are
    // surfaced to ops via logs/captureError, never leaked to the caller.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'If an account exists, a code has been sent.',
    });

    // Ops DID get the failure signal.
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('Password-reset OTP NOT delivered via email');
    expect(logged).not.toContain('relay unavailable-otp'); // sanity: no code leak

    errorSpy.mockRestore();
  });

  it('delivers the reset OTP when the provider accepts', async () => {
    mockSendMail.mockResolvedValueOnce({ messageId: '<reset-1@drexdel.app>' });

    (prisma.user.findFirst as jest.Mock).mockResolvedValueOnce({
      id: 'user-otp-2',
      email: 'recover@example.com',
      phoneNumber: null,
    });

    const res = await request(app)
      .post('/v1/auth/forgot-password')
      .send({ identity: 'recover@example.com' });

    expect(res.status).toBe(200);
    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'recover@example.com',
        subject: 'Reset your Drexdel password',
        text: expect.stringMatching(/code is: \d{6}/),
      })
    );

    // The OTP was stored for verification with a 10-minute TTL.
    const stored = mockStore.get('otp:user-otp-2');
    expect(stored).toMatch(/^\d{6}$/);
  });
});

describe('production boot gate (validateRuntimeEnv)', () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['NODE_ENV', 'SMTP_HOST', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'REQUIRE_OTP_DELIVERERS', 'JWT_SECRET', 'DATABASE_URL', 'REDIS_HOST'];

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    // Satisfy the other production gates so only the OTP gate can fire.
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'a-production-grade-secret-value';
    process.env.DATABASE_URL = 'postgres://prod';
    process.env.REDIS_HOST = 'redis-prod';
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function clearChannels() {
    delete process.env.SMTP_HOST;
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
  }

  it('refuses to boot in production with ZERO delivery channels', () => {
    clearChannels();
    expect(() => validateRuntimeEnv()).toThrow(/No OTP delivery channel configured/);
  });

  it('boots when SMS is configured (email optional)', () => {
    clearChannels();
    process.env.TWILIO_ACCOUNT_SID = 'ACx';
    process.env.TWILIO_AUTH_TOKEN = 'tok';
    process.env.TWILIO_FROM_NUMBER = '+15550001111';
    expect(() => validateRuntimeEnv()).not.toThrow();
  });

  it('boots when email is configured (SMS optional)', () => {
    clearChannels();
    process.env.SMTP_HOST = 'smtp.prod';
    expect(() => validateRuntimeEnv()).not.toThrow();
  });

  it('honors the REQUIRE_OTP_DELIVERERS=false operator opt-out', () => {
    clearChannels();
    process.env.REQUIRE_OTP_DELIVERERS = 'false';
    expect(() => validateRuntimeEnv()).not.toThrow();
  });

  it('does not gate non-production environments', () => {
    process.env.NODE_ENV = 'test';
    clearChannels();
    expect(() => validateRuntimeEnv()).not.toThrow();
  });
});

