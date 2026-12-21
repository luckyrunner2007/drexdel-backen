/**
 * PROJECT DREXDEL - SMS DELIVERY SERVICE
 * FILE: src/services/smsService.ts
 *
 * Production SMS transport via Twilio. When credentials are missing
 * (dev/test) deliveries fall back to a structured log entry so OTP
 * flows remain exercisable end-to-end.
 *
 * Delivery verification: verifySmsTransport() validates the Twilio
 * credentials against the live API (account fetch) without sending a
 * message, so operators can prove the provider works at boot.
 */
import { logger } from '../config/logger';
import { captureError } from '../config/monitoring';

/**
 * Twilio settings are read at CALL time so config corrections apply without
 * a redeploy and tests can flip between configured/unconfigured states.
 * The client is cached and re-created only when the config fingerprint changes.
 */
let twilioClient: any = null;
let twilioClientConfigKey = '';

function readTwilioConfig() {
  return {
    sid: process.env.TWILIO_ACCOUNT_SID || '',
    token: process.env.TWILIO_AUTH_TOKEN || '',
    from: process.env.TWILIO_FROM_NUMBER || '',
  };
}

function twilioConfigKey(cfg: ReturnType<typeof readTwilioConfig>): string {
  return `${cfg.sid}|${cfg.from}`;
}

/** True when Twilio is fully configured (i.e. real delivery is possible). */
export function isSmsConfigured(): boolean {
  const cfg = readTwilioConfig();
  return !!(cfg.sid && cfg.token && cfg.from);
}

function getTwilioClient(): any | null {
  const cfg = readTwilioConfig();
  if (!cfg.sid || !cfg.token) return null;
  const key = twilioConfigKey(cfg);
  if (!twilioClient || key !== twilioClientConfigKey) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const twilio = require('twilio');
    twilioClient = twilio(cfg.sid, cfg.token);
    twilioClientConfigKey = key;
    smsVerifyCache = null; // config changed — previous verification is stale
  }
  return twilioClient;
}

/**
 * Verified-once cache for verifySmsTransport. Re-verified after 10 minutes
 * or whenever the Twilio config fingerprint changes.
 */
let smsVerifyCache: { ok: boolean; error?: string; at: number; key: string } | null = null;
const SMS_VERIFY_TTL_MS = 10 * 60 * 1000;

/**
 * Prove the Twilio credentials are valid by fetching the account resource
 * (authenticates against the live API without sending a message). Results
 * are cached for 10 minutes; pass force=true at startup for a fresh check.
 */
export async function verifySmsTransport(force = false): Promise<{ ok: boolean; error?: string }> {
  const cfg = readTwilioConfig();
  if (!isSmsConfigured()) {
    return { ok: false, error: 'Twilio not configured (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER missing)' };
  }
  const key = twilioConfigKey(cfg);
  if (!force && smsVerifyCache && smsVerifyCache.key === key && Date.now() - smsVerifyCache.at < SMS_VERIFY_TTL_MS) {
    return { ok: smsVerifyCache.ok, error: smsVerifyCache.error };
  }
  try {
    const client = getTwilioClient();
    if (!client) return { ok: false, error: 'Twilio not configured' };
    // Authenticates SID + token; fails fast on bad credentials.
    await client.api.accounts(cfg.sid).fetch();
    smsVerifyCache = { ok: true, at: Date.now(), key };
    return { ok: true };
  } catch (err: any) {
    smsVerifyCache = { ok: false, error: err?.message || 'Twilio verify failed', at: Date.now(), key };
    return { ok: false, error: smsVerifyCache.error };
  }
}

export type SmsResult = {
  delivered: boolean;
  via: 'twilio' | 'log';
  /** Why delivery did not happen via Twilio ('not-configured' vs a real send failure). */
  reason?: 'not-configured' | 'send-failed';
  /** Twilio message SID when the message was accepted. */
  messageId?: string;
};

/**
 * Deliver an SMS message.
 *
 * Production semantics mirror emailService.sendEmail: on a real send
 * failure the error reaches captureError (Sentry/log alerting); in
 * production the message body — which contains the OTP — is NEVER logged.
 */
export async function sendSms(to: string, message: string): Promise<SmsResult> {
  const isProd = process.env.NODE_ENV === 'production';
  if (!isSmsConfigured()) {
    if (isProd) {
      logger.error(
        { to, reason: 'not-configured' },
        'SMS delivery UNAVAILABLE: Twilio is not configured; recipient did NOT receive this message'
      );
    } else {
      logger.info({ to }, `[SMS LOG] ${message}`);
    }
    return { delivered: false, via: 'log', reason: 'not-configured' };
  }

  try {
    const client = getTwilioClient();
    if (!client) {
      return { delivered: false, via: 'log', reason: 'not-configured' };
    }
    const msg = await client.messages.create({
      to,
      from: readTwilioConfig().from,
      body: message,
    });
    logger.info({ to, messageId: msg?.sid }, 'SMS delivered via Twilio');
    return { delivered: true, via: 'twilio', messageId: msg?.sid };
  } catch (err) {
    logger.error({ err, to }, 'SMS delivery failed');
    captureError(err instanceof Error ? err : new Error(String(err)), {
      channel: 'sms',
    });
    return { delivered: false, via: 'log', reason: 'send-failed' };
  }
}

/** Convenience: build + deliver an OTP text for phone verification. */
export async function sendOtpSms(
  to: string,
  code: string,
  purpose: 'phone-verification' | 'password-reset'
): Promise<SmsResult> {
  const message =
    purpose === 'phone-verification'
      ? `Your Drexdel phone verification code is: ${code}. It expires in 10 minutes.`
      : `Your Drexdel password reset code is: ${code}. It expires in 10 minutes.`;
  return sendSms(to, message);
}