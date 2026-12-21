/**
 * Backend runtime environment (API + workers).
 * The Expo/mobile config lives in ./clientEnv.ts.
 */

export function isPlaceholderSecret(value: string | undefined | null): boolean {
  if (!value) return true;
  const n = value.trim().toLowerCase();
  return (
    n === '' ||
    n.includes('replace_me') ||
    n.includes('replace-me') ||
    n.includes('your-') ||
    n.includes('changeme') ||
    n.includes('example') ||
    n.includes('todo')
  );
}

const str = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();

export const BACKEND_PORT = Number(process.env.PORT || process.env.BACKEND_PORT || 5050);
export const BACKEND_HOST = str('BACKEND_HOST', '0.0.0.0');

export const ALLOWED_ORIGINS: string[] = str('ALLOWED_ORIGINS')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

export const PAYMENT_PROVIDER = str('PAYMENT_PROVIDER', 'stripe');

export const STRIPE_SECRET_KEY = str('STRIPE_SECRET_KEY');
export const STRIPE_WEBHOOK_SECRET = str('STRIPE_WEBHOOK_SECRET');

export const PAYPAL_CLIENT_ID = str('PAYPAL_CLIENT_ID');
export const PAYPAL_SECRET = str('PAYPAL_SECRET');
export const PAYPAL_MODE = str('PAYPAL_MODE', 'sandbox');
export const PAYPAL_RETURN_URL = str('PAYPAL_RETURN_URL');
export const PAYPAL_CANCEL_URL = str('PAYPAL_CANCEL_URL');

export const TELECOM_WEBHOOK_SECRET = str('TELECOM_WEBHOOK_SECRET');

export const MTN_MOMO_CONSUMER_KEY = str('MTN_MOMO_CONSUMER_KEY');
export const MTN_MOMO_CONSUMER_SECRET = str('MTN_MOMO_CONSUMER_SECRET');
export const MTN_MOMO_SUBSCRIPTION_KEY = str('MTN_MOMO_SUBSCRIPTION_KEY');
export const MTN_MOMO_ENVIRONMENT = str('MTN_MOMO_ENVIRONMENT', 'sandbox');
export const MTN_MOMO_BASE_URL = str('MTN_MOMO_BASE_URL');
export const MTN_MOMO_CALLBACK_URL = str('MTN_MOMO_CALLBACK_URL');

/** Fails fast in production when critical secrets are missing or placeholders. */
export function validateRuntimeEnv(): void {
  if (process.env.NODE_ENV !== 'production') return;
  const required = ['JWT_SECRET', 'DATABASE_URL'];
  const bad = required.filter((k) => isPlaceholderSecret(process.env[k]));
  if (bad.length) {
    throw new Error(`Missing or placeholder required env vars: ${bad.join(', ')}`);
  }
}
