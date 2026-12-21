import { Worker, Job } from 'bullmq';
import { getRedisConnection } from '../config/redis';
import { prisma } from '../config/db';
import { PaymentStatus } from '@prisma/client';
import { cardGateway, mtnMoMoGateway } from '../services/payment/gatewayFactory';
import { logger } from '../config/logger';

// Circuit breaker state
const circuitBreakers = new Map<string, { failures: number; lastFailure: number; open: boolean }>();

function isCircuitOpen(provider: string): boolean {
  const state = circuitBreakers.get(provider);
  if (!state || !state.open) return false;
  // Reset after 30 seconds
  if (Date.now() - state.lastFailure > 30000) {
    state.open = false;
    state.failures = 0;
    return false;
  }
  return true;
}

function recordFailure(provider: string) {
  const state = circuitBreakers.get(provider) || { failures: 0, lastFailure: 0, open: false };
  state.failures++;
  state.lastFailure = Date.now();
  if (state.failures >= 5) state.open = true;
  circuitBreakers.set(provider, state);
}

function recordSuccess(provider: string) {
  circuitBreakers.delete(provider);
}

export const paymentLedgerWorker = new Worker(
  'drexdel-payment-ledger',
  async (job: Job) => {
    const payload = job.data;
    logger.info({ jobId: job.id, transactionId: payload.transactionId }, 'Payment worker processing');

    let gatewayResult;
    const provider = payload.paymentMethod.toLowerCase();

    // PayPal is approval-based: the buyer approves in the PayPal flow and the
    // server captures via POST /v1/payments/paypal/capture, which issues the
    // ticket on a COMPLETED capture. The worker must NOT pre-issue here.
    if (payload.paymentMethod === 'PAYPAL') {
      logger.info({ transactionId: payload.transactionId }, 'PayPal payment awaiting buyer approval/capture — skipping');
      recordSuccess(provider);
      return;
    }

    if (isCircuitOpen(provider)) {
      throw new Error(`Circuit breaker open for ${provider}`);
    }

    try {
      // AIRTEL_MONEY removed: the Airtel gateway was a simulation that faked
      // collection. Do not re-add until a real Airtel Money integration exists.
      switch (payload.paymentMethod) {
        case 'MTN_MOMO':
          gatewayResult = await mtnMoMoGateway.requestPayment(payload);
          break;
        case 'CREDIT_CARD':
          throw new Error('Card payments must be confirmed through the Stripe Payment Intent flow.');
        default:
          throw new Error(`Unsupported: ${payload.paymentMethod}`);
      }

      if (!gatewayResult.success) {
        recordFailure(provider);
        await prisma.payment.update({
          where: { transactionId: payload.transactionId },
          data: {
            status: PaymentStatus.FAILED,
            gatewayReference: gatewayResult.gatewayReference,
            errorMessage: gatewayResult.error,
          }
        });
        throw new Error(gatewayResult.error);
      }

      // Persist the provider reference (e.g. MTN X-Reference-Id) so the telecom
      // webhook can correlate its callback to the original Payment row.
      await prisma.payment.update({
        where: { transactionId: payload.transactionId },
        data: {
          gatewayReference: gatewayResult.gatewayReference,
          gatewayResponse: JSON.parse(JSON.stringify(gatewayResult)),
          status: PaymentStatus.PENDING,
          provider: provider,
        },
      });
      logger.info(
        { transactionId: payload.transactionId, gatewayReference: gatewayResult.gatewayReference },
        'Payment request accepted by provider; awaiting telecom callback'
      );

      recordSuccess(provider);
    } catch (error: any) {
      // Provider rejection is already persisted as FAILED above — don't retry.
      if (gatewayResult && !gatewayResult.success) {
        logger.error({ err: error, transactionId: payload.transactionId }, 'Payment rejected by provider');
        return;
      }
      logger.error({ err: error, transactionId: payload.transactionId }, 'Payment worker failed');
      throw error; // BullMQ will retry based on job options
    }
  },
  {
    connection: getRedisConnection(),
    concurrency: 20, // Start conservative, scale up with CPU
    limiter: {
      max: 100,
      duration: 1000,
    }
  }
);

paymentLedgerWorker.on('completed', (job) => {
  logger.info({ jobId: job.id }, 'Payment worker job completed');
});

paymentLedgerWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err: err?.message }, 'Payment worker job failed');
});
