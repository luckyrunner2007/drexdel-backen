/**
 * PROJECT DREXDEL - ICE / TURN CONFIGURATION TESTS
 * FILE: __tests__/envIceServers.test.ts
 *
 * Voice/video calls are the one feature that HARD-FAILS (not degrades) without a
 * TURN relay: peers behind symmetric NAT or a strict firewall gather STUN +
 * host candidates and never connect. These tests pin the configuration contract
 * so that a deployed relay is picked up, and - just as importantly - so that a
 * placeholder copied from .env.example can never ship as a broken relay.
 */

const REQUIRED: Record<string, string> = {
  EXPO_PUBLIC_API_BASE_URL: 'http://127.0.0.1:5050/v1',
  EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_placeholder_for_env_load',
};

const TURN_KEYS = ['EXPO_PUBLIC_TURN_URL', 'EXPO_PUBLIC_TURN_USERNAME', 'EXPO_PUBLIC_TURN_CREDENTIAL'];

/** Load a fresh copy of config/clientEnv with the given EXPO_PUBLIC_* values applied. */
function loadEnv(turn: Record<string, string | undefined>): any {
  const saved: Record<string, string | undefined> = {};
  const apply = (k: string, v: string | undefined) => {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  TURN_KEYS.forEach((k) => apply(k, turn[k]));
  Object.entries(REQUIRED).forEach(([k, v]) => apply(k, v));

  let mod: any;
  jest.isolateModules(() => {
    mod = require('../src/config/clientEnv');
  });

  [...TURN_KEYS, ...Object.keys(REQUIRED)].forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
  return mod;
}

const urlsOf = (servers: Array<{ urls: string | string[] }>): string[] =>
  servers.map((s) => (Array.isArray(s.urls) ? s.urls.join(',') : String(s.urls)));

describe('ICE server configuration', () => {
  it('falls back to STUN-only and reports no relay when TURN is unset', () => {
    const env = loadEnv({});
    expect(env.HAS_TURN_RELAY).toBe(false);
    expect(env.TURN_URL).toBeNull();
    // STUN is still gathered (reflexive-candidate fast path).
    expect(urlsOf(env.ICE_SERVERS)).toEqual([
      'stun:stun.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ]);
  });

  it('puts a configured TURN relay FIRST (relay candidates outrank STUN)', () => {
    const env = loadEnv({
      EXPO_PUBLIC_TURN_URL: 'turn:turn.drexdel.app:3478?transport=udp',
      EXPO_PUBLIC_TURN_USERNAME: 'drexdel',
      EXPO_PUBLIC_TURN_CREDENTIAL: 's3cret',
    });
    expect(env.HAS_TURN_RELAY).toBe(true);
    expect(urlsOf(env.ICE_SERVERS)[0]).toContain('turn:');
    expect(env.ICE_SERVERS[0]).toMatchObject({
      username: 'drexdel',
      credential: 's3cret',
    });
    // Public STUN stays as the cheap fast path behind the relay.
    expect(urlsOf(env.ICE_SERVERS)).toHaveLength(3);
  });

  it('supports comma-separated relay URLs (udp + tcp on one server)', () => {
    const env = loadEnv({
      EXPO_PUBLIC_TURN_URL: 'turn:turn.drexdel.app:3478,turns:turn.drexdel.app:5349',
      EXPO_PUBLIC_TURN_USERNAME: 'drexdel',
      EXPO_PUBLIC_TURN_CREDENTIAL: 's3cret',
    });
    expect(env.ICE_SERVERS[0].urls).toEqual([
      'turn:turn.drexdel.app:3478',
      'turns:turn.drexdel.app:5349',
    ]);
    expect(env.HAS_TURN_RELAY).toBe(true);
  });

  it('ignores placeholder values copied from .env.example', () => {
    // isPlaceholder() must treat these as absent, so a fresh clone degrades to
    // STUN + a dev warning rather than shipping a relay that does not resolve.
    const env = loadEnv({
      EXPO_PUBLIC_TURN_URL: 'turn:replace-me.example.com:3478',
      EXPO_PUBLIC_TURN_USERNAME: 'replace_me',
      EXPO_PUBLIC_TURN_CREDENTIAL: 'replace_me',
    });
    expect(env.TURN_URL).toBeNull();
    expect(env.TURN_USERNAME).toBeNull();
    expect(env.HAS_TURN_RELAY).toBe(false);
    expect(urlsOf(env.ICE_SERVERS).some((u) => u.includes('turn'))).toBe(false);
  });

  it('omits username/credential when only a URL is configured', () => {
    const env = loadEnv({ EXPO_PUBLIC_TURN_URL: 'turn:turn.drexdel.app:3478' });
    expect(env.HAS_TURN_RELAY).toBe(true);
    expect(env.ICE_SERVERS[0].username).toBeUndefined();
    expect(env.ICE_SERVERS[0].credential).toBeUndefined();
  });
});