/**
 * PROJECT DREXDEL - PAYMENT WEBHOOK SIGNATURE-VERIFICATION TESTS
 * FILE: __tests__/paymentWebhooks.test.ts
 *
 * Closes the Step-8 launch gate: "Payment webhook signature-verification unit
 * tests for Stripe + telecom HMAC-SHA256 paths".
 *
 * Coverage:
 *   Telecom webhook (POST /v1/payments/telecom-webhook):
 *     - missing signature header is rejected (no ticket issued)
 *     - forged HMAC signature is rejected (no ticket issued)
 *     - valid HMAC signature issues a ticket (COMPLETED) + dedupes the tx
 *     - an already-processed transaction is not re-issued (idempotency)
 *   Stripe webhook (POST /v1/payments/stripe-webhook):
 *     - an invalid/missing signature yields 400
 *     - a valid payment_intent.succeeded event delegates to the telecom handler
 *     - non-payment events are acknowledged (200 { received: true })
 *     - payment events missing the Drexdel transaction metadata are rejected
 */
import { createHmac } from 'crypto';

// env.ts reads TELECOM_WEBHOOK_SECRET at import time. Force the HMAC path on for
// these tests, and restore the original afterwards so other suites are unaffected.
const ORIGINAL_TELECOM_SECRET = process.env.TELECOM_WEBHOOK_SECRET;
process.env.TELECOM_WEBHOOK_SECRET = 'whsec_test_secret';

const mockAdd = jest.fn();
const mockGetRedisClient = jest.fn();
const mockPaymentFindUnique = jest.fn();
const mockPaymentUpdate = jest.fn();
const mockTierFindUnique = jest.fn();
const mockEventUpdate = jest.fn();
const mockTicketCreate = jest.fn();
const mockTierUpdateMany = jest.fn();
const mockRedisSetEx = jest.fn();

jest.mock('../src/config/db', () => ({
  prisma: {
    payment: {
      findUnique: mockPaymentFindUnique,
      update: mockPaymentUpdate,
    },
    ticketTier: {
      findUnique: mockTierFindUnique,
      updateMany: mockTierUpdateMany,
    },
    event: { update: mockEventUpdate },
    ticket: { create: mockTicketCreate },
    $transaction: jest.fn(async (callback: any) =>
      callback({
        ticketTier: { findUnique: mockTierFindUnique, updateMany: mockTierUpdateMany },
        event: { update: mockEventUpdate },
        ticket: { create: mockTicketCreate },
        payment: { update: mockPaymentUpdate },
      }),
    ),
  },
}));

jest.mock('../src/config/redis', () => ({
  getRedisClient: mockGetRedisClient,
  getRedisConnection: jest.fn(),
}));

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: mockAdd })),
}));

// Control the Stripe signature-verification seam so we can exercise both the
// valid and invalid branches without a real Stripe SDK / HTTP call.
jest.mock('../src/services/payment/gatewayFactory', () => ({
  cardGateway: {
    constructWebhookEvent: jest.fn(),
    createPaymentIntent: jest.fn(),
  },
  paypalGateway: {},
  mtnMoMoGateway: {},
  airtelGateway: {},
  defaultPaymentProvider: 'stripe',
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { paymentController } = require('../src/controllers/paymentController');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { cardGateway } = require('../src/services/payment/gatewayFactory');

const TELECOM_SECRET = 'whsec_test_secret';

afterAll(() => {
  if (ORIGINAL_TELECOM_SECRET === undefined) {
    delete process.env.TELECOM_WEBHOOK_SECRET;
  } else {
    process.env.TELECOM_WEBHOOK_SECRET = ORIGINAL_TELECOM_SECRET;
  }
});

function resMock(): any {
  const status = jest.fn().mockReturnThis();
  const json = jest.fn();
  return { status, json };
}

function redisClientMock(getValue: any = null): any {
  return {
    get: jest.fn().mockResolvedValue(getValue),
    setEx: mockRedisSetEx.mockResolvedValue(undefined),
  };
}

function telecomPayload(): Record<string, any> {
  return {
    externalId: 'tx-1',
    status: 'SUCCESSFUL',
    transactionId: 'prov-1',
  };
}

function sign(rawBody: Buffer): string {
  return 'sha256=' + createHmac('sha256', TELECOM_SECRET).update(rawBody).digest('hex');
}

function freshPaymentMocks(): void {
  mockPaymentFindUnique.mockResolvedValue({
    transactionId: 'tx-1',
    tierId: 'tier-123',
    userId: 'user-1',
    eventId: 'event-1',
    amount: 125,
    currency: 'RWF',
  });
  mockTierFindUnique.mockResolvedValue({
    id: 'tier-123',
    totalAllocation: 50,
    ticketsSold: 10,
    isActive: true,
  });
  mockTierUpdateMany.mockResolvedValue({ count: 1 });
  mockEventUpdate.mockResolvedValue({});
    mockTicketCreate.mockResolvedValue({ id: 'ticket-789' });
  mockPaymentUpdate.mockResolvedValue({});
}

describe('PaymentController — telecom webhook HMAC verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRedisClient.mockReset();
  });

  it('rejects a callback with no signature header (fail-closed, no ticket issued)', async () => {
    mockGetRedisClient.mockResolvedValue(redisClientMock(null));
    const res = resMock();
    const req: any = {
      body: Buffer.from(JSON.stringify(telecomPayload())),
      headers: {},
    };

    await paymentController.handleTelecomCallback(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Missing signature' });
    expect(mockPaymentFindUnique).not.toHaveBeenCalled();
  });

  it('rejects a forged HMAC signature (fail-closed, no ticket issued)', async () => {
    mockGetRedisClient.mockResolvedValue(redisClientMock(null));
    const res = resMock();
    const req: any = {
      body: Buffer.from(JSON.stringify(telecomPayload())),
      headers: { 'x-webhook-signature': 'sha256=deadbeef' },
    };

    await paymentController.handleTelecomCallback(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid signature' });
    expect(mockPaymentFindUnique).not.toHaveBeenCalled();
  });

  it('issues a ticket (COMPLETED) when the HMAC signature is valid', async () => {
    mockGetRedisClient.mockResolvedValue(redisClientMock(null));
    freshPaymentMocks();
    const res = resMock();
    const rawBody = Buffer.from(JSON.stringify(telecomPayload()));
    const req: any = {
      body: rawBody,
      headers: { 'x-webhook-signature': sign(rawBody) },
    };

    await paymentController.handleTelecomCallback(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ status: 'RECEIVED' });
    expect(mockPaymentUpdate).toHaveBeenCalledWith({
      where: { transactionId: 'tx-1' },
      data: expect.objectContaining({ status: 'COMPLETED', gatewayReference: 'prov-1' }),
    });
    expect(mockTicketCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'BOOKED' }) }),
    );
    expect(mockRedisSetEx).toHaveBeenCalledWith('webhook:tx-1', 86400, 'completed');
  });

  it('dedupes an already-processed transaction (no re-issuance)', async () => {
    mockGetRedisClient.mockResolvedValue(redisClientMock('completed'));
    freshPaymentMocks();
    const res = resMock();
    const rawBody = Buffer.from(JSON.stringify(telecomPayload()));
    const req: any = {
      body: rawBody,
      headers: { 'x-webhook-signature': sign(rawBody) },
    };

    await paymentController.handleTelecomCallback(req, res);

    expect(res.json).toHaveBeenCalledWith({ status: 'RECEIVED' });
        expect(mockPaymentUpdate).not.toHaveBeenCalled();
    expect(mockTicketCreate).not.toHaveBeenCalled();
  });
});

describe('PaymentController — Stripe webhook signature verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cardGateway.constructWebhookEvent.mockReset();
  });

  it('returns 400 when the Stripe signature is invalid', async () => {
    cardGateway.constructWebhookEvent.mockImplementation(() => {
      throw new Error('Invalid Stripe signature');
    });
    const res = resMock();
    const req: any = {
      body: Buffer.from(JSON.stringify({ type: 'payment_intent.succeeded' })),
      headers: { 'stripe-signature': 'bad-sig' },
    };

    await paymentController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid stripe signature' });
    expect(cardGateway.constructWebhookEvent).toHaveBeenCalledWith(
      req.body,
      'bad-sig',
      expect.any(String),
    );
  });

  it('issues a ticket synchronously for a valid payment_intent.succeeded event', async () => {
    freshPaymentMocks();
    cardGateway.constructWebhookEvent.mockReturnValue({
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_123',
          // RWF is zero-decimal: minor === major (125 RWF).
          amount: 125,
          currency: 'rwf',
          metadata: { transactionId: 'tx-1' },
        },
      },
    });
    const res = resMock();
    const rawBody = Buffer.from('raw');
    const req: any = {
      body: rawBody,
      headers: { 'stripe-signature': 'good-sig' },
    };

    await paymentController.handleStripeWebhook(req, res);

    // Amount/currency are validated against the original Payment row.
    expect(mockPaymentFindUnique).toHaveBeenCalledWith({ where: { transactionId: 'tx-1' } });
    // Ticket is issued atomically (inventory decrement + ticket + COMPLETED).
    expect(mockTicketCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'BOOKED' }) }),
    );
    expect(mockPaymentUpdate).toHaveBeenCalledWith({
      where: { transactionId: 'tx-1' },
      data: expect.objectContaining({
        status: 'COMPLETED',
        gatewayReference: 'pi_123',
      }),
    });
    // The handler responds with a normal Stripe ack.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ received: true });
  });

  it('rejects a payment_intent.succeeded event whose amount does not match', async () => {
    freshPaymentMocks();
    cardGateway.constructWebhookEvent.mockReturnValue({
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_123',
          amount: 9999,
          currency: 'rwf',
          metadata: { transactionId: 'tx-1' },
        },
      },
    });
    const res = resMock();
    const req: any = {
      body: Buffer.from('raw'),
      headers: { 'stripe-signature': 'good-sig' },
    };

    await paymentController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Amount mismatch' });
    expect(mockTicketCreate).not.toHaveBeenCalled();
  });

  it('acknowledges (200) non-payment events without delegating', async () => {
    cardGateway.constructWebhookEvent.mockReturnValue({
      type: 'ping',
      data: { object: { id: 'evt_1', metadata: { transactionId: 'tx-1' } } },
    });
    const spy = jest.spyOn(paymentController, 'handleTelecomCallback');
    const res = resMock();
    const req: any = {
      body: Buffer.from('raw'),
      headers: { 'stripe-signature': 'good-sig' },
    };

    await paymentController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ received: true });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('rejects a payment_intent event missing the Drexdel transaction metadata', async () => {
    cardGateway.constructWebhookEvent.mockReturnValue({
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_1', metadata: {} } },
    });
    const res = resMock();
    const req: any = {
      body: Buffer.from('raw'),
      headers: { 'stripe-signature': 'good-sig' },
    };

    await paymentController.handleStripeWebhook(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Missing Drexdel transaction metadata' });
  });
});