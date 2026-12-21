/**
 * PROJECT DREXDEL - EMAIL DELIVERY SERVICE
 * FILE: src/services/emailService.ts
 *
 * Production email transport via Nodemailer + SMTP. Works with any SMTP
 * relay (SendGrid, AWS SES, Resend, Mailgun, Gmail app passwords, ...).
 * When SMTP is not configured (dev/test), deliveries fall back to a
 * structured log entry so flows remain exercisable end-to-end.
 */
import nodemailer, { Transporter } from 'nodemailer';
import { logger } from '../config/logger';
import { captureError } from '../config/monitoring';

/**
 * SMTP settings are read at CALL time (not import time) so operators can
 * correct configuration without a code change and tests can exercise both
 * the configured and unconfigured paths in one process. The transporter is
 * cached and only re-created when the config fingerprint changes.
 */
let transporter: Transporter | null = null;
let transporterConfigKey = '';

function readSmtpConfig() {
  return {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'Drexdel <no-reply@drexdel.app>',
  };
}

function smtpConfigKey(cfg: ReturnType<typeof readSmtpConfig>): string {
  return `${cfg.host}|${cfg.port}|${cfg.secure}|${cfg.user}`;
}

/** True when an SMTP relay is configured (i.e. real delivery is possible). */
export function isMailConfigured(): boolean {
  return !!readSmtpConfig().host;
}

function getTransporter(): Transporter | null {
  const cfg = readSmtpConfig();
  if (!cfg.host) return null;
  const key = smtpConfigKey(cfg);
  if (!transporter || key !== transporterConfigKey) {
    transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    });
    transporterConfigKey = key;
    mailVerifyCache = null; // config changed — previous verification is stale
  }
  return transporter;
}

/**
 * Verified-once cache for verifyMailTransport. Re-verified after 10 minutes
 * or whenever the SMTP config fingerprint changes.
 */
let mailVerifyCache: { ok: boolean; error?: string; at: number; key: string } | null = null;
const MAIL_VERIFY_TTL_MS = 10 * 60 * 1000;

/**
 * Prove the configured SMTP transport actually accepts traffic (connects,
 * negotiates TLS, authenticates). Does NOT send mail. Results are cached for
 * 10 minutes; pass force=true at startup for a fresh check.
 */
export async function verifyMailTransport(force = false): Promise<{ ok: boolean; error?: string }> {
  const cfg = readSmtpConfig();
  if (!cfg.host) {
    return { ok: false, error: 'SMTP not configured (SMTP_HOST missing)' };
  }
  const key = smtpConfigKey(cfg);
  if (!force && mailVerifyCache && mailVerifyCache.key === key && Date.now() - mailVerifyCache.at < MAIL_VERIFY_TTL_MS) {
    return { ok: mailVerifyCache.ok, error: mailVerifyCache.error };
  }
  const tr = getTransporter();
  if (!tr) return { ok: false, error: 'SMTP not configured' };
  try {
    await tr.verify();
    mailVerifyCache = { ok: true, at: Date.now(), key };
    return { ok: true };
  } catch (err: any) {
    mailVerifyCache = { ok: false, error: err?.message || 'SMTP verify failed', at: Date.now(), key };
    return { ok: false, error: mailVerifyCache.error };
  }
}

export interface EmailPayload {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export type EmailResult = {
  delivered: boolean;
  via: 'smtp' | 'log';
  /** Why delivery did not happen via SMTP ('not-configured' vs a real send failure). */
  reason?: 'not-configured' | 'send-failed';
  /** Provider message id when the relay accepted the message. */
  messageId?: string;
};

/**
 * Deliver an email. Returns the transport used so callers can decide
 * whether to treat fallback delivery as acceptable in non-production.
 *
 * Production semantics:
 *  - configured + accepted            -> { delivered: true, via: 'smtp', messageId }
 *  - configured + provider rejected   -> captureError + { delivered: false, via: 'log', reason: 'send-failed' }
 *  - not configured                   -> { delivered: false, via: 'log', reason: 'not-configured' }
 *    (dev additionally logs the content so OTP flows stay exercisable; in
 *    production the message body — which contains the OTP — is NEVER logged)
 */
export async function sendEmail(payload: EmailPayload): Promise<EmailResult> {
  const isProd = process.env.NODE_ENV === 'production';
  const tr = getTransporter();
  if (!tr) {
    if (isProd) {
      // Never leak OTP codes into production logs.
      logger.error(
        { to: payload.to, subject: payload.subject, reason: 'not-configured' },
        'Email delivery UNAVAILABLE: SMTP_HOST is not set; recipient did NOT receive this message'
      );
    } else {
      logger.info(
        { to: payload.to, subject: payload.subject },
        `[EMAIL LOG] ${payload.subject} :: ${payload.text.replace(/\n/g, ' | ')}`
      );
    }
    return { delivered: false, via: 'log', reason: 'not-configured' };
  }

  try {
    const info = await tr.sendMail({ from: readSmtpConfig().from, ...payload });
    logger.info(
      { to: payload.to, subject: payload.subject, messageId: info?.messageId },
      'Email delivered via SMTP'
    );
    return { delivered: true, via: 'smtp', messageId: info?.messageId };
  } catch (err) {
    logger.error({ err, to: payload.to, subject: payload.subject }, 'SMTP delivery failed');
    captureError(err instanceof Error ? err : new Error(String(err)), {
      channel: 'email',
      subject: payload.subject,
    });
    return { delivered: false, via: 'log', reason: 'send-failed' };
  }
}

/** Convenience: build + deliver an OTP email for a given purpose. */
export async function sendOtpEmail(
  to: string,
  code: string,
  purpose: 'password-reset' | 'email-verification'
): Promise<EmailResult> {
  const subject =
    purpose === 'password-reset'
      ? 'Reset your Drexdel password'
      : 'Verify your Drexdel email address';
  const body =
    purpose === 'password-reset'
      ? `Your Drexdel password reset code is: ${code}\nIt expires in 10 minutes. If you didn't request this, you can safely ignore this email.`
      : `Your Drexdel email verification code is: ${code}\nIt expires in 10 minutes.`;
  return sendEmail({ to, subject, text: body });
}