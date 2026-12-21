import 'dotenv/config';

export function isPlaceholderSecret(value: string | undefined): boolean {
  if (!value) return true;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === '' ||
    normalized.includes('your-') ||
    normalized.includes('changeme') ||
    normalized.includes('replace-me') ||
    normalized.includes('replace_me') ||
    normalized.includes('example') ||
    normalized.includes('test-secret-do-not-use-in-prod') ||
    normalized.includes('fill-me') ||
    normalized.includes('todo')
  );
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || isPlaceholderSecret(value)) {
    throw new Error(`Missing or placeholder environment variable: ${name}`);
  }
  return value;
}

export const BACKEND_HOST = process.env.BACKEND_HOST || '0.0.0.0';
export const BACKEND_PORT = parseInt(process.env.BACKEND_PORT || '5050', 10);
export const DATABASE_URL = requireEnv('DATABASE_URL');
export const REDIS_URL = process.env.REDIS_URL || '';
export const REDIS_HOST = process.env.REDIS_HOST || 'localhost';
export const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
export const REDIS_TLS = process.env.REDIS_TLS === 'true';
export const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean)
  : ['http://localhost:3000', 'http://127.0.0.1:3000'];
export const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
export const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
export const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID || '';
export const PAYPAL_SECRET = process.env.PAYPAL_SECRET || '';
export const PAYPAL_MODE = process.env.PAYPAL_MODE || 'sandbox';
// Deep links PayPal redirects to after buyer approval / cancellation.
// The app scheme "drexdel://" is declared in drexdelnative/app.json.
export const PAYPAL_RETURN_URL = process.env.PAYPAL_RETURN_URL || 'drexdel://paypal/success';
export const PAYPAL_CANCEL_URL = process.env.PAYPAL_CANCEL_URL || 'drexdel://paypal/cancel';
export const PAYMENT_PROVIDER = process.env.PAYMENT_PROVIDER || 'stripe';
export const MTN_MOMO_CONSUMER_KEY = process.env.MTN_MOMO_CONSUMER_KEY || '';
export const MTN_MOMO_CONSUMER_SECRET = process.env.MTN_MOMO_CONSUMER_SECRET || '';
export const MTN_MOMO_SUBSCRIPTION_KEY = process.env.MTN_MOMO_SUBSCRIPTION_KEY || '';
export const MTN_MOMO_API_USER = process.env.MTN_MOMO_API_USER || '';
export const MTN_MOMO_API_KEY = process.env.MTN_MOMO_API_KEY || '';
export const MTN_MOMO_ENVIRONMENT = process.env.MTN_MOMO_ENVIRONMENT || 'sandbox';
// Optional override for the MTN MoMo base URL (defaults: sandbox/production URLs).
export const MTN_MOMO_BASE_URL = process.env.MTN_MOMO_BASE_URL || '';
// Public HTTPS URL MTN posts the payer-result callback to. MUST be reachable
// from the internet (e.g. https://api.yourdomain.com/v1/payments/telecom-webhook).
export const MTN_MOMO_CALLBACK_URL = process.env.MTN_MOMO_CALLBACK_URL || '';
// Telecom webhook signature verification. When set, callbacks to
// /v1/payments/telecom-webhook must include a valid HMAC-SHA256 signature
// in the `X-Webhook-Signature` header computed over the raw request body.
export const TELECOM_WEBHOOK_SECRET = process.env.TELECOM_WEBHOOK_SECRET || '';
export const SENTRY_DSN = process.env.SENTRY_DSN || '';

// Email delivery (Nodemailer SMTP — SendGrid / SES / Resend / any relay)
export const SMTP_HOST = process.env.SMTP_HOST || '';
export const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
export const SMTP_SECURE = process.env.SMTP_SECURE === 'true';
export const SMTP_USER = process.env.SMTP_USER || '';
export const SMTP_PASS = process.env.SMTP_PASS || '';
export const SMTP_FROM = process.env.SMTP_FROM || 'Drexdel <no-reply@drexdel.app>';

// SMS delivery (Twilio)
export const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || '';
export const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
export const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '';

export function validateRuntimeEnv(): void {
  const isProd = process.env.NODE_ENV === 'production';
  if (!process.env.JWT_SECRET || isPlaceholderSecret(process.env.JWT_SECRET)) {
    if (isProd) {
      throw new Error('Missing or placeholder JWT_SECRET in production');
    }
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'dev-local-jwt-secret';
  }

  if (isProd && ALLOWED_ORIGINS.length === 0) {
    throw new Error('ALLOWED_ORIGINS must contain at least one trusted origin in production');
  }

  if (isProd && !process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in production');
  }

  if (isProd && !process.env.REDIS_URL && !process.env.REDIS_HOST) {
    throw new Error('REDIS_URL or REDIS_HOST is required in production');
  }

  // OTP delivery channels (email via SMTP, SMS via Twilio). Account recovery
  // — password reset AND email/phone verification — is impossible without at
  // least one working channel, so production refuses to boot with zero
  // channels configured. Operators who deliberately ship without either
  // (e.g. a staging-like environment) can set REQUIRE_OTP_DELIVERERS=false.
  const emailConfigured = !!process.env.SMTP_HOST;
  const smsConfigured = !!(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_FROM_NUMBER
  );
  if (isProd && !emailConfigured && !smsConfigured && process.env.REQUIRE_OTP_DELIVERERS !== 'false') {
    throw new Error(
      'No OTP delivery channel configured in production: set SMTP_HOST (email) or ' +
        'TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_FROM_NUMBER (SMS). ' +
        'Without one, password reset and verification codes are never delivered. ' +
        'Set REQUIRE_OTP_DELIVERERS=false to bypass this deliberately.'
    );
  }
}
