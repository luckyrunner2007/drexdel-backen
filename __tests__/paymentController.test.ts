export {};

const mockAdd = jest.fn();
const mockGetRedisClient = jest.fn();
const mockPaymentFindUnique = jest.fn();
const mockTierFindUnique = jest.fn();
const mockEventUpdate = jest.fn();
const mockTicketCreate = jest.fn();
const mockPaymentUpdate = jest.fn();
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
    event: {
      update: mockEventUpdate,
    },
    ticket: {
      create: mockTicketCreate,
    },
    $transaction: jest.fn(async (callback: any) => callback({
      ticketTier: {
        findUnique: mockTierFindUnique,
        updateMany: mockTierUpdateMany,
      },
      event: {
        update: mockEventUpdate,
      },
      ticket: {
        create: mockTicketCreate,
      },
      payment: {
        update: mockPaymentUpdate,
      },
    })),
  },
}));

jest.mock('../src/config/redis', () => ({
  getRedisClient: mockGetRedisClient,
  getRedisConnection: jest.fn(),
}));

jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({
    add: mockAdd,
  })),
}));

const { paymentController } = require('../src/controllers/paymentController');

describe('PaymentController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('processes a successful telecom callback and atomically books a ticket', async () => {
    mockGetRedisClient.mockResolvedValue({
      get: jest.fn().mockResolvedValue(null),
      setEx: mockRedisSetEx.mockResolvedValue(undefined),
    });

    mockPaymentFindUnique.mockResolvedValue({
      transactionId: 'tx-123',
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

    const req: any = {
      body: {
        externalId: 'tx-123',
        status: 'SUCCESSFUL',
        transactionId: 'provider-xyz',
      },
    };

    const statusMock = jest.fn().mockReturnThis();
    const jsonMock = jest.fn();
    const res: any = { status: statusMock, json: jsonMock };

    await paymentController.handleTelecomCallback(req, res);

    expect(statusMock).toHaveBeenCalledWith(200);
    expect(jsonMock).toHaveBeenCalledWith({ status: 'RECEIVED' });
    expect(mockPaymentFindUnique).toHaveBeenCalledWith({ where: { transactionId: 'tx-123' } });
    expect(mockTierUpdateMany).toHaveBeenCalledWith({
      where: {
        id: 'tier-123',
        ticketsSold: { lt: 50 },
      },
      data: { ticketsSold: { increment: 1 } },
    });
    expect(mockTicketCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        transactionId: 'tx-123',
        eventId: 'event-1',
        userId: 'user-1',
        tierId: 'tier-123',
        status: 'BOOKED',
      }),
    });
    expect(mockPaymentUpdate).toHaveBeenCalledWith({
      where: { transactionId: 'tx-123' },
      data: expect.objectContaining({
        status: 'COMPLETED',
        gatewayReference: 'provider-xyz',
      }),
    });
    expect(mockRedisSetEx).toHaveBeenCalledWith('webhook:tx-123', 86400, 'completed');
  });
});
