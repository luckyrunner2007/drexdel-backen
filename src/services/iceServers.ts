import { createHmac } from 'crypto';

/**
 * PROJECT DREXDEL - ICE / TURN CREDENTIAL SERVICE
 * FILE: src/services/iceServers.ts
 *
 *
 * WebRTC media is peer-to-peer, so a successful handshake needs the device to
 * discover a reachable address pair. STUN alone is enough on most home/mobile
 * networks, but symmetric NAT and corporate/mobile-carrier firewalls (CGNAT)
 * have no working server-reflexive candidate — those calls simply never
 * connect, with no error on either side.
 *
 * TURN closes that gap by relaying media. Shipping TURN's static shared
 * secret inside the app binary is not acceptable (it is extractable by anyone
 * who unzips the IPA/APK, and it cannot be rotated without a release). We
 * therefore mint short-lived credentials in the standard "TURN REST API"
 * format used by coturn: `username = <expiry-unix>:<userId>` and
 * `credential = base64(HMAC-SHA1(secret, username))`. The shared secret stays
 * server-side, each credential expires on its own, and revoking access is a
 * matter of rotating one environment variable.
 */

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServerBundle {
  iceServers: IceServerConfig[];
  /** True when a TURN relay is configured; false = STUN-only (reduced NAT reach). */
  turnEnabled: boolean;
}

/** STUN is public infrastructure and safe to ship in the client. */
const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

/** Credentials are valid for one hour; long enough to survive a call, short enough to limit abuse. */
const TURN_CREDENTIAL_TTL_SECONDS = 3600;

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Build the ICE server list for a user.
 *
 * TURN is opt-in via TURN_URL + TURN_SHARED_SECRET. When either is missing we
 * still return STUN so local/dev calls work, and report `turnEnabled: false`
 * so callers can warn instead of silently degrading call quality.
 */
export function buildIceServers(userId: string, now: Date = new Date()): IceServerBundle {
  const iceServers: IceServerConfig[] = [
    { urls: [...DEFAULT_STUN_URLS] },
  ];

  const turnUrl = process.env.TURN_URL;
  const turnSecret = process.env.TURN_SHARED_SECRET;
  // Static credentials are supported for simple self-hosted deployments, but
  // ephemeral (HMAC) credentials are preferred and used whenever a secret is
  // present. `TURN_USERNAME`/`TURN_CREDENTIAL` are the explicit opt-in.
  const staticUsername = process.env.TURN_USERNAME;
  const staticCredential = process.env.TURN_CREDENTIAL;

  if (isNonEmpty(turnUrl) && isNonEmpty(turnSecret)) {
    const expiry = Math.floor(now.getTime() / 1000) + TURN_CREDENTIAL_TTL_SECONDS;
    const username = `${expiry}:${userId}`;
    const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
    iceServers.push({ urls: turnUrl.trim(), username, credential });
    return { iceServers, turnEnabled: true };
  }

  if (isNonEmpty(turnUrl) && isNonEmpty(staticUsername) && isNonEmpty(staticCredential)) {
    iceServers.push({
      urls: turnUrl.trim(),
      username: staticUsername,
      credential: staticCredential,
    });
    return { iceServers, turnEnabled: true };
  }

  return { iceServers, turnEnabled: false };
}
