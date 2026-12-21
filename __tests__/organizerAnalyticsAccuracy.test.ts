/**
 * PROJECT DREXDEL - ORGANIZER ANALYTICS ACCURACY: REFUND COUNTER REVERSAL TESTS
 * FILE: __tests__/organizerAnalyticsAccuracy.test.ts
 *
 * The organizer dashboard aggregates the DENORMALIZED Event.ticketsSold /
 * Event.grossRevenue counters, so every refund path must reverse them in the
 * same transaction as the ticket void — otherwise the dashboard overstates
 * revenue and sold-out inventory forever.
 *
 * Covered paths:
 *   - POST /v1/payments/:transactionId/refund (operator-initiated, STAFF/ADMIN)
 *   - Stripe webhook charge.refunded (provider-initiated)
 */
process.env.TELECOM_WEBHOOK_SECRET = 'whsec_test_secret';

import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockUserFindUnique = jest.fn();
const mockPaymentFindUnique = jest.fn();
const mockPaymentFindFirst = jest.fn();
const mockPaymentUpdate = jest.fn();
const mockTicketUpdateMany = jest.fn();
const mockEventUpdate = jest.fn();
const mockTierUpdate = jest.fn();

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: mockUserFindUnique },
    payment: {
      findUnique: mockPaymentFindUnique,
      findFirst: mockPaymentFindFirst,
      update: mockPaymentUpdate,
    },
    ticket: { updateMany: mockTicketUpdateMany },
    event: { update: mockEventUpdate },
    ticketTier: { update: mockTierUpdate },
    $transaction: jest.fn(async (callback: any) =>
      callback({
        payment: { update: mockPaymentUpdate },
        ticket: { updateMany: mockTicketUpdateMany },
        event: { update: mockEventUpdate },
        ticketTier: { update: mockTierUpdate },
      }),
    ),
  },
}));

jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  cacheDelete: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn() })),
}));

jest.mock('../src/services/payment/gatewayFactory', () => ({
  cardGateway: {
    constructWebhookEvent: jest.fn(),
    createPaymentIntent: jest.fn(),
    refundPaymentIntent: jest.fn(),
    isConfigured: true,
  },
  paypalGateway: {},
  mtnMoMoGateway: {},
  airtelGateway: {},
  defaultPaymentProvider: 'stripe',
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const staffToken = jwt.sign({ sub: 'staff1', role: 'STAFF' }, JWT_SECRET, { expiresIn: '1h' });
const staffAuth = { Authorization: `Bearer ${staffToken}` };

function staffUser(): any {
  return { id: 'staff1', role: 'STAFF', isAccountLocked: false, tokenVersion: 0 };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUserFindUnique.mockImplementation(async (args: any) =>
    args?.where?.id === 'staff1' ? { id: 'staff1', role: 'STAFF', isAccountLocked: false, tokenVersion: 0 } : null
  );
  mockTicketUpdateMany.mockResolvedValue({ count: 1 });
  mockEventUpdate.mockResolvedValue({});
  mockTierUpdate.mockResolvedValue({});
  mockPaymentUpdate.mockResolvedValue({});
});

describe('POST /v1/payments/:transactionId/refund — analytics counter reversal', () => {
  it('decrements event revenue + tickets sold and frees the tier seat', async () => {
    mockPaymentFindUnique.mockResolvedValue({
      transactionId: 'tx-1',
      eventId: 'event-1',
      tierId: 'tier-1',
      amount: 25,
      currency: 'USD',
      status: 'COMPLETED',
      provider: 'mtn_momo',
    });

    const res = await request(app)
      .post('/v1/payments/tx-1/refund')
      .set(staffAuth)
      .send({ reason: 'Customer could not attend', providerRefunded: true });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('REFUNDED');

    // Ticket voided…
    expect(mockTicketUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { transactionId: 'tx-1' }, data: { status: 'REFUNDED' } })
    );
    // …event counters reversed…
    expect(mockEventUpdate).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { ticketsSold: { decrement: 1 }, grossRevenue: { decrement: 25 } },
    });
    // …and the tier seat returned to inventory (resellable).
    expect(mockTierUpdate).toHaveBeenCalledWith({
      where: { id: 'tier-1' },
      data: { ticketsSold: { decrement: 1 } },
    });
  });

  it('reverses only the refunded amount on a partial refund', async () => {
    mockPaymentFindUnique.mockResolvedValue({
      transactionId: 'tx-2',
      eventId: 'event-1',
      tierId: 'tier-1',
      amount: 100,
      currency: 'USD',
      status: 'COMPLETED',
      provider: 'mtn_momo',
    });

    const res = await request(app)
      .post('/v1/payments/tx-2/refund')
      .set(staffAuth)
      .send({ reason: 'Partial service failure', amount: 40, providerRefunded: true });

    expect(res.status).toBe(200);
    expect(res.body.refundedAmount).toBe(40);

    expect(mockEventUpdate).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { ticketsSold: { decrement: 1 }, grossRevenue: { decrement: 40 } },
    });
  });

  it('does NOT reverse counters when no ticket rows were voided', async () => {
    mockPaymentFindUnique.mockResolvedValue({
      transactionId: 'tx-3',
      eventId: 'event-1',
      tierId: 'tier-1',
      amount: 25,
      currency: 'USD',
      status: 'COMPLETED',
      provider: 'mtn_momo',
    });
    mockTicketUpdateMany.mockResolvedValue({ count: 0 });

    const res = await request(app)
      .post('/v1/payments/tx-3/refund')
      .set(staffAuth)
      .send({ reason: 'Nothing to void here', providerRefunded: true });

    expect(res.status).toBe(200);
    expect(mockEventUpdate).not.toHaveBeenCalled();
    expect(mockTierUpdate).not.toHaveBeenCalled();
  });
});

describe('Stripe webhook charge.refunded — analytics counter reversal', () => {
  const resMock = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

  function loadHarness() {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { cardGateway } = require('../src/services/payment/gatewayFactory');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { paymentController } = require('../src/controllers/paymentController');
    return { cardGateway, paymentController };
  }

  it('decrements event revenue + tickets sold for a provider-initiated refund', async () => {
    const { cardGateway, paymentController } = loadHarness();

    (cardGateway.constructWebhookEvent as jest.Mock).mockReturnValue({
      type: 'charge.refunded',
      data: { object: { payment_intent: 'pi_123', amount_refunded: 1250, metadata: { transactionId: 'tx-1' } } }, // RWF → zero-decimal
    });
    mockPaymentFindFirst.mockResolvedValue({
      transactionId: 'tx-1',
      eventId: 'event-1',
      tierId: 'tier-1',
      amount: 1250,
      currency: 'RWF',
      status: 'COMPLETED',
    });

    const res = resMock();
    await paymentController.handleStripeWebhook(
      { body: Buffer.from('{}'), headers: { 'stripe-signature': 'sig' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockEventUpdate).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { ticketsSold: { decrement: 1 }, grossRevenue: { decrement: 1250 } },
    });
    expect(mockTierUpdate).toHaveBeenCalledWith({
      where: { id: 'tier-1' },
      data: { ticketsSold: { decrement: 1 } },
    });
  });

  it('defaults to the full payment amount when the charge omits amount_refunded', async () => {
    const { cardGateway, paymentController } = loadHarness();

    (cardGateway.constructWebhookEvent as jest.Mock).mockReturnValue({
      type: 'charge.refunded',
      data: { object: { payment_intent: 'pi_123', metadata: { transactionId: 'tx-1' } } }, // no amount_refunded field
    });
    mockPaymentFindFirst.mockResolvedValue({
      transactionId: 'tx-1',
      eventId: 'event-1',
      tierId: null, // legacy payment without a tier — event-only reversal
      amount: 25,
      currency: 'USD',
      status: 'COMPLETED',
    });

    const res = resMock();
    await paymentController.handleStripeWebhook(
      { body: Buffer.from('{}'), headers: { 'stripe-signature': 'sig' } },
      res
    );

    expect(mockEventUpdate).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      data: { ticketsSold: { decrement: 1 }, grossRevenue: { decrement: 25 } },
    });
    expect(mockTierUpdate).not.toHaveBeenCalled();
  });
});