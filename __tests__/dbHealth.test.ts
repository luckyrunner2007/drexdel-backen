/**
 * BLOCKER 1 — DATABASE HEALTH PROBE (src/config/db.ts) REGRESSION TESTS
 *
 * Every other suite mocks `../src/config/db` wholesale, so the real
 * `checkDBHealth()` implementation had no coverage at all. These tests exercise
 * it directly.
 *
 * Background: `FALLBACK_SQLITE=true` used to require the native `better-sqlite3`
 * driver — a module that is NOT installed and NOT declared in package.json. The
 * require sat inside a try/catch that returned `false`, so the flag silently
 * reported the database as UNHEALTHY while claiming to provide a fallback, and
 * an in-memory SQLite probe proved nothing about the Postgres datastore that
 * actually backs the API.
 *
 * Guarantees locked in below:
 *  - the real probe is what decides health; the driver requirement is gone
 *  - `FALLBACK_SQLITE` is an explicit, loudly-logged DEV-ONLY health bypass
 *    (never silent, never a fake datastore, never re-logged on every poll)
 *  - production still ignores `SKIP_DB_HEALTH` / `FALLBACK_SQLITE` (O7)
 *  - no SQLite driver can creep back into the source or the manifest
 */
const mockQueryRaw = jest.fn();

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => ({ $queryRaw: mockQueryRaw, $disconnect: jest.fn() })),
}));

const mockFatal = jest.fn();
const mockWarn = jest.fn();
const mockInfo = jest.fn();
const mockError = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: {
    fatal: mockFatal,
    warn: mockWarn,
    info: mockInfo,
    error: mockError,
    debug: jest.fn(),
  },
}));

import * as fs from 'fs';
import * as path from 'path';
import { checkDBHealth } from '../src/config/db';

const ENV_KEYS = ['NODE_ENV', 'SKIP_DB_HEALTH', 'FALLBACK_SQLITE'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NODE_ENV = 'test';
  delete process.env.SKIP_DB_HEALTH;
  delete process.env.FALLBACK_SQLITE;
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key] as string;
  }
});

describe('checkDBHealth — real probe', () => {
  it('reports healthy when the real SELECT 1 probe succeeds', async () => {
    mockQueryRaw.mockResolvedValueOnce([{ ok: 1 }]);

    await expect(checkDBHealth()).resolves.toBe(true);

    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockFatal).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('reports degraded when the database is unreachable and no bypass flag is set', async () => {
    mockQueryRaw.mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:5432'));

    await expect(checkDBHealth()).resolves.toBe(false);

    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockFatal).not.toHaveBeenCalled();
  });

  it('SKIP_DB_HEALTH bypasses the probe entirely in development', async () => {
    process.env.SKIP_DB_HEALTH = 'true';

    await expect(checkDBHealth()).resolves.toBe(true);

    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockFatal).not.toHaveBeenCalled();
  });

  it('FALLBACK_SQLITE keeps local health green but announces the bypass once, not per poll', async () => {
    // Fresh module instance so the once-per-outage log latch starts clear: this
    // test must not depend on the order of the tests declared above it.
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { checkDBHealth: check } = require('../src/config/db');

    process.env.FALLBACK_SQLITE = 'true';
    mockQueryRaw.mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:5432'));

    // The first failure announces the bypass. Silence was the defect: removing
    // the fake SQLite fallback must not reintroduce an untraceable "healthy
    // while the database is down" signal.
    await expect(check()).resolves.toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0][0]).toMatchObject({ flag: 'FALLBACK_SQLITE' });
    expect(String(mockWarn.mock.calls[0][1])).toMatch(/DEV-ONLY/);
    expect(String(mockWarn.mock.calls[0][1])).toMatch(/do not enable this in production/i);

    // Subsequent polls (health endpoints are polled continuously) must not flood
    // the logs, while still reporting healthy.
    await expect(check()).resolves.toBe(true);
    await expect(check()).resolves.toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // A successful check means the database is back, so the warning re-arms and
    // the next real outage is reported again instead of being swallowed.
    mockQueryRaw.mockResolvedValueOnce([{ ok: 1 }]);
    await expect(check()).resolves.toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);

    mockQueryRaw.mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:5432'));
    await expect(check()).resolves.toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });
});

describe('checkDBHealth — production guard (O7)', () => {
  it('ignores FALLBACK_SQLITE in production and reports degraded', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FALLBACK_SQLITE = 'true';
    mockQueryRaw.mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:5432'));

    await expect(checkDBHealth()).resolves.toBe(false);

    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockFatal).toHaveBeenCalledTimes(1);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('ignores SKIP_DB_HEALTH in production and still performs the real probe', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SKIP_DB_HEALTH = 'true';
    mockQueryRaw.mockResolvedValueOnce([{ ok: 1 }]);

    await expect(checkDBHealth()).resolves.toBe(true);

    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(mockFatal).toHaveBeenCalledTimes(1);
  });

  it('does not log a bypass fatal in production when no bypass flag is set', async () => {
    process.env.NODE_ENV = 'production';
    mockQueryRaw.mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:5432'));

    await expect(checkDBHealth()).resolves.toBe(false);

    expect(mockFatal).not.toHaveBeenCalled();
  });
});

describe('phantom native dependency guard', () => {
  const backendRoot = path.join(__dirname, '..');
  const dbSource = fs.readFileSync(path.join(backendRoot, 'src', 'config', 'db.ts'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(backendRoot, 'package.json'), 'utf8'));

  it('db.ts no longer requires or imports any SQLite driver', () => {
    expect(dbSource).not.toMatch(/require\(\s*['"][^'"]*sqlite[^'"]*['"]\s*\)/i);
    expect(dbSource).not.toMatch(/import[^;]*['"][^'"]*sqlite[^'"]*['"]/i);
  });

  it('no SQLite driver is declared as a dependency in any form', () => {
    const declared = {
      ...(manifest.dependencies ?? {}),
      ...(manifest.devDependencies ?? {}),
      ...(manifest.optionalDependencies ?? {}),
      ...(manifest.peerDependencies ?? {}),
    };
    expect(Object.keys(declared).filter((name) => /sqlite/i.test(name))).toEqual([]);
  });
});
