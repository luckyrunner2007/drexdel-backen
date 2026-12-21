/**
 * PROJECT DREXDEL - REAL MTN MoMo GATEWAY UNIT TESTS
 * FILE: __tests__/momoGateway.test.ts
 *
 * Verifies the gateway NEVER fabricates a successful payment:
 *  - With a phone but without full MTN config -> hard FAILED_MTN_CONFIG_INCOMPLETE.
 *  - Without a phone -> FAILED_MTN_MISSING_PHONE.
 *  - isConfigured() is false until every required var is present.
 *
 * The consumer key + secret are all that's Authorised for the app; the OAuth
 * token + RequestToPay HTTP calls and the SUCCESSFUL/FAILED webhook that issues
 * a ticket are covered by the real integration when FULLY configured env vars
 * (subscription key + callback URL) are supplied.
 */
import { mtnMoMoGateway, MtnMoMoGateway } from '../src/services/payment/momoGateway';

const originalEnv = process.env;

describe('MtnMoMoGateway', () => {
  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    delete process.env.MTN_MOMO_CONSUMER_KEY;
    delete process.env.MTN_MOMO_CONSUMER_SECRET;
    delete process.env.MTN_MOMO_SUBSCRIPTION_KEY;
    delete process.env.MTN_MOMO_CALLBACK_URL;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('is not configured when any required MTN var is missing', () => {
    expect(mtnMoMoGateway.isConfigured()).toBe(false);
  });

  it('is configured once every required var is present', () => {
    process.env.MTN_MOMO_CONSUMER_KEY = 'consumer-key';
    process.env.MTN_MOMO_CONSUMER_SECRET = 'consumer-secret';
    process.env.MTN_MOMO_SUBSCRIPTION_KEY = 'subscription-key';
    process.env.MTN_MOMO_CALLBACK_URL = 'https://api.example.com/v1/payments/telecom-webhook';

    jest.resetModules();
    const { mtnMoMoGateway: configuredGateway } = require('../src/services/payment/momoGateway');
    expect(configuredGateway.isConfigured()).toBe(true);
  });

  it('returns a hard failure (not a fake success) when MTN config is incomplete', async () => {
    const result = await mtnMoMoGateway.requestPayment({
      transactionId: 'tx_123',
      amount: 15000,
      currency: 'RWF',
      customerPhone: '+250700000001',
    });

    expect(result.success).toBe(false);
    expect(result.gatewayReference).toBe('FAILED_MTN_CONFIG_INCOMPLETE');
    expect(result.error).toContain('MTN_MOMO_SUBSCRIPTION_KEY');
    expect(result.error).toContain('MTN_MOMO_CALLBACK_URL');
  });

  it('returns FAILED_MTN_MISSING_PHONE when no phone is provided', async () => {
    const result = await mtnMoMoGateway.requestPayment({
      transactionId: 'tx_456',
      amount: 5000,
      currency: 'RWF',
    });

    expect(result.success).toBe(false);
    expect(result.gatewayReference).toBe('FAILED_MTN_MISSING_PHONE');
  });
});