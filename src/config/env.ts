import Constants from 'expo-constants';

/**
 * PROJECT DREXDEL - ARCHITECTURE ENVIRONMENT ROUTING PROFILE
 * FILE: src/config/env.ts
 */

function isPlaceholder(value: string | undefined): boolean {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === '' ||
    normalized.includes('replace_me') ||
    normalized.includes('replace-me') ||
    normalized.includes('your-') ||
    normalized.includes('changeme') ||
    normalized.includes('example') ||
    normalized.includes('todo')
  );
}

const expoExtraMap: Record<string, string | undefined> = {
  EXPO_PUBLIC_API_BASE_URL: Constants.expoConfig?.extra?.apiBaseUrl,
  EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY: Constants.expoConfig?.extra?.stripePublishableKey,
  EXPO_PUBLIC_TURN_URL: Constants.expoConfig?.extra?.turnUrl,
  EXPO_PUBLIC_TURN_USERNAME: Constants.expoConfig?.extra?.turnUsername,
  EXPO_PUBLIC_TURN_CREDENTIAL: Constants.expoConfig?.extra?.turnCredential,
};

function requireExpoConfig(name: string): string {
  const value = process.env[name] ?? expoExtraMap[name] ?? '';
  if (isPlaceholder(value)) {
    throw new Error(`Missing or placeholder Expo env: ${name}. Set it in .env or app.json extra.`);
  }
  return value;
}

const rawApiBaseUrl = requireExpoConfig('EXPO_PUBLIC_API_BASE_URL');
export const API_BASE_URL = rawApiBaseUrl.replace(/\/v1\/?$/, '') + '/v1';
export const STRIPE_PUBLISHABLE_KEY = requireExpoConfig('EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY');

/**
 * ICE servers for WebRTC calls.
 *
 * STUN alone is NOT sufficient: it only reveals the public reflexive address,
 * so peers behind symmetric NAT or a restrictive corporate/mobile-carrier
 * firewall never establish a direct path and the call silently fails to
 * connect while both UIs still say "Connected". A TURN relay is the only
 * universally reachable fallback, so TURN is listed FIRST and STUN is kept as
 * a cheap fast path for the common (non-symmetric) case.
 *
 * Credentials are per-build env (never hardcoded). When TURN is unconfigured we
 * keep a public STUN server so development still works, and warn loudly
 * instead of failing: a missing relay degrades call quality on some networks,
 * it should not block app startup.
 */
export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function optionalExpoConfig(name: string): string | null {
  const value = process.env[name] ?? expoExtraMap[name] ?? '';
  return isPlaceholder(value) ? null : value.trim();
}

export const TURN_URL = optionalExpoConfig('EXPO_PUBLIC_TURN_URL');
export const TURN_USERNAME = optionalExpoConfig('EXPO_PUBLIC_TURN_USERNAME');
export const TURN_CREDENTIAL = optionalExpoConfig('EXPO_PUBLIC_TURN_CREDENTIAL');

export const ICE_SERVERS: IceServer[] = (() => {
  const servers: IceServer[] = [];

  if (TURN_URL) {
    // Support both comma-separated relay URLs and a single url, which is what
    // RTCIceServer.urls accepts natively.
    const urls = TURN_URL.split(',').map((u) => u.trim()).filter(Boolean);
    servers.push({
      urls,
      ...(TURN_USERNAME ? { username: TURN_USERNAME } : {}),
      ...(TURN_CREDENTIAL ? { credential: TURN_CREDENTIAL } : {}),
    });
  // Dev-only advisory, NOT a failure. Silenced under Jest: this module is imported by
  // many test files, so emitting on import printed the warning dozens of times and,
  // because the text wrapped onto a line starting with the word FAIL, it read like a
  // wall of test failures. The relay contract is pinned by envIceServers.test.ts via
  // HAS_TURN_RELAY, so no assertion depends on this console output.
  } else if (__DEV__ && process.env.NODE_ENV !== 'test') {
    console.warn(
      '[WebRTC] No TURN relay configured (EXPO_PUBLIC_TURN_URL is unset). Calls will use STUN + host ' +
      'candidates only, so they may not connect for peers behind symmetric NAT or strict firewalls. ' +
      'Configure a TURN server (e.g. coturn) before shipping.',
    );
  }

  // Public STUN for the reflexive-candidate fast path. Google and Cloudflare
  // are both widely reachable; two entries so one outage/region block does not
  // remove candidate gathering entirely.
  servers.push({ urls: 'stun:stun.l.google.com:19302' });
  servers.push({ urls: 'stun:stun.cloudflare.com:3478' });

  return servers;
})();

/** True when a TURN relay is configured — i.e. symmetric-NAT calls can work. */
export const HAS_TURN_RELAY = ICE_SERVERS.some(
  (s) => String(s.urls).toLowerCase().includes('turn'),
);
