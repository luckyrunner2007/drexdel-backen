import { PaymentRequestPayload, PaymentResponseResult } from '../../@types/drexdel_app_types';

/**
 * Stripe amounts are always expressed in the currency's smallest unit.
 * For most currencies that is 1/100 of the major unit (cents), but
 * zero-decimal currencies (JPY, KRW, and notably RWF) have no minor
 * unit — 1 major unit === 1 minor unit.
 *
 * These helpers convert between the app's major-unit amounts and the
 * Stripe minor-unit amounts without the old `* 100` bug that would
 * overcharge RWF customers 100× (e.g. a 50,000 RWF ticket being sent
 * to Stripe as 5,000,000 RWF).
 */

// ISO 4217 currencies with NO minor unit (Stripe's 'zero_decimal')
const ZERO_DECIMAL_CURRENCIES = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg',
  'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);

/** True when the currency has no minor unit (e.g. RWF, JPY). */
export function isZeroDecimalCurrency(currency: string): boolean {
  return ZERO_DECIMAL_CURRENCIES.has(String(currency).toLowerCase());
}

/** Convert a major-unit amount to the Stripe minor-unit integer amount. */
export function toStripeMinor(amountMajor: number, currency: string): number {
  const normalized = String(currency || 'usd').toLowerCase();
  if (isZeroDecimalCurrency(normalized)) {
    return Math.round(amountMajor);
  }
  return Math.round(amountMajor * 100);
}

/** Convert a Stripe minor-unit integer amount back to major units. */
export function fromStripeMinor(amountMinor: number, currency: string): number {
  const normalized = String(currency || 'usd').toLowerCase();
  if (isZeroDecimalCurrency(normalized)) {
    return amountMinor;
  }
  return amountMinor / 100;
}

export class CardGateway {
  private stripeClient: any;

  constructor(secretKey: string) {
    if (secretKey) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const Stripe = require('stripe');
        this.stripeClient = new Stripe(secretKey, { apiVersion: '2024-11-01' });
      } catch {
        this.stripeClient = null;
      }
    }
  }

  public get isConfigured(): boolean {
    return Boolean(this.stripeClient);
  }

  public async createPaymentIntent(payload: PaymentRequestPayload): Promise<{ id: string; clientSecret: string }> {
    if (!payload.customerEmail) {
      throw new Error('Credit card payments require a customer email for receipts.');
    }

    if (!this.stripeClient) {
      throw new Error('Stripe credentials are not available in the backend environment.');
    }

    try {
      const currency = String(payload.currency || 'usd').toLowerCase();
      // Zero-decimal currency fix: RWF/JPY/etc. must NOT be multiplied by 100
      // or the customer is overcharged 100x the ticket price.
      const amountMinor = toStripeMinor(payload.amount || 0, currency);
      const paymentIntent = await this.stripeClient.paymentIntents.create({
        amount: amountMinor,
        currency,
        receipt_email: payload.customerEmail,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: {
          transactionId: payload.transactionId,
          eventId: payload.eventId,
          userId: payload.userId || 'guest',
        },
      });

      if (!paymentIntent.client_secret) throw new Error('Stripe did not provide a client secret.');
      return { id: paymentIntent.id, clientSecret: paymentIntent.client_secret };
    } catch (error: any) {
      throw new Error(error?.message || 'Stripe payment intent creation failed.');
    }
  }

  public constructWebhookEvent(rawBody: Buffer, signature: string | undefined, webhookSecret: string): any {
    if (!this.stripeClient || !webhookSecret) throw new Error('Stripe webhook is not configured.');
    if (!signature) throw new Error('Missing Stripe signature.');
    return this.stripeClient.webhooks.constructEvent(rawBody, signature, webhookSecret);
  }

  /**
   * Refunds a captured PaymentIntent through Stripe. When `amountMajor` is
   * omitted the ENTIRE charge is refunded. Returns the Stripe refund id/status
   * so the caller can persist the provider reference for the audit trail.
   */
  public async refundPaymentIntent(
    paymentIntentId: string,
    amountMajor?: number,
    currency?: string
  ): Promise<{ refundId: string; status: string }> {
    if (!this.stripeClient) throw new Error('Stripe credentials are not available in the backend environment.');
    const amountMinor =
      amountMajor !== undefined && currency ? toStripeMinor(amountMajor, currency) : undefined;
    const refund = await this.stripeClient.refunds.create({
      payment_intent: paymentIntentId,
      ...(amountMinor !== undefined ? { amount: amountMinor } : {}),
    });
    return { refundId: refund.id, status: refund.status };
  }
}
