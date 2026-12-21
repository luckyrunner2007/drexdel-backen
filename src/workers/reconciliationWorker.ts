/**
 * PROJECT DREXDEL - PAYMENT RECONCILIATION WORKER
 * FILE: drexdel-backend/src/workers/reconciliationWorker.ts
 *
 * Reconciles payments that never received a provider callback (a missed or
 * silently-dropped telecom webhook). MTN MoMo has no "confirmed success"
 * response at request time — the money moves only after the payer approves
 * the USSD prompt and MTN posts a SUCCESSFUL callback. If that callback is
 * ever lost (outage, timeout, misconfigured X-Callback-URL), the Payment stays
 * PENDING forever and the customer is charged with no ticket.
 *
 * This worker periodically queries the provider for each stale PENDING MTN
 * payment (via mtnMoMoGateway.checkTransactionStatus) and, when MTN reports
 * SUCCESSFUL, issues the ticket through the same atomic path as the webhook
 * (PaymentController.issueTicket) so inventory decrement + ticket + COMPLETED
 * stay consistent. issueTicket is idempotent, so this is safe to run alongside
 * the webhook.
 */

import { Queue, Worker, Job } from 'bullmq';
import { getRedisConnection, getRedisClient } from '../config/redis';
import { prisma } from '../config/db';
import { PaymentStatus } from '@prisma/client';
import { mtnMoMoGateway } from '../services/payment/gatewayFactory';
import { paymentController } from '../controllers/paymentController';
import { logger } from '../config/logger';

const RECONCILIATION_QUEUE = 'drexdel-reconciliation';
/** Only consider payments older than this — fresh ones still awaiting their webhook. */
const STALE_AFTER_MS = 10 * 60 * 1000;
/** How often the scheduler enqueues a reconciliation pass. */
const RECONCILE_EVERY_MS = 5 * 60 * 1000;

export const reconciliationQueue = new Queue(RECONCILIATION_QUEUE, {
  connection: getRedisConnection(),
  defaultJobOptions: { attempts: 3, removeOnComplete: 200, removeOnFail: 200 },
});

/**
 * One reconciliation pass over stale PENDING MTN MoMo payments.
 * Returns the number of payments the provider confirmed as SUCCESSFUL.
 */
export async function runReconciliation(): Promise<number> {
  const staleBefore = new Date(Date.now() - STALE_AFTER_MS);
  const stalePayments = await prisma.payment.findMany({
    where: {
      status: PaymentStatus.PENDING,
      provider: 'mtn_momo',
      gatewayReference: { not: null },
      updatedAt: { lt: staleBefore },
    },
    take: 200,
    orderBy: { updatedAt: 'asc' },
  });

  if (stalePayments.length === 0) {
    logger.info('Reconciliation: no stale pending payments');
    return 0;
  }
  logger.info({ count: stalePayments.length }, 'Reconciliation: processing stale pending payments');

  let completed = 0;
  for (const payment of stalePayments) {
    const referenceId = payment.gatewayReference;
    if (!referenceId) continue;

    try {
      let status: 'SUCCESSFUL' | 'FAILED' | 'PENDING';
      try {
        status = await mtnMoMoGateway.checkTransactionStatus(referenceId);
      } catch {
        // Provider unreachable — skip; retried on the next pass.
        logger.warn({ transactionId: payment.transactionId, referenceId }, 'Reconciliation: provider status check failed, skipping');
        continue;
      }

      if (status === 'SUCCESSFUL') {
        // Webhook-miss recovery: atomically complete + issue the ticket.
        const issued = await paymentController.issueTicket(
          payment.transactionId,
          referenceId,
          { provider: 'mtn_momo', reconciled: true, status: 'SUCCESSFUL' },
        );
        if (issued) {
          completed++;
          logger.info({ transactionId: payment.transactionId }, 'Reconciliation: payment completed + ticket issued');
        } else {
          logger.error({ transactionId: payment.transactionId }, 'Reconciliation: issueTicket failed');
        }
      } else if (status === 'FAILED') {
        await prisma.payment.update({
          where: { transactionId: payment.transactionId },
          data: { status: PaymentStatus.FAILED, errorMessage: 'Reconciliation: provider reported FAILED' },
        });
        logger.info({ transactionId: payment.transactionId }, 'Reconciliation: payment marked FAILED by provider');
      }
      // PENDING: still awaiting the payer — leave as-is.
    } catch (err) {
      logger.error({ err, transactionId: payment.transactionId }, 'Reconciliation: pass error for payment');
    }
  }
  return completed;
}

/** BullMQ worker that consumes reconciliation passes. */
export const reconciliationWorker = new Worker(
  RECONCILIATION_QUEUE,
  async (job: Job) => {
    logger.info({ jobId: job.id }, 'Reconciliation pass started');
    const completed = await runReconciliation();
    logger.info({ jobId: job.id, completed }, 'Reconciliation pass finished');
    return { completed };
  },
  { connection: getRedisConnection(), concurrency: 1 }
);

/**
 * Registers a recurring reconciliation job. Uses a Redis guard key so only ONE
 * process (the worker leader) schedules it; subsequent workers see the key and
 * skip. Safe to call at startup on the primary worker process.
 */
export async function scheduleReconciliation(): Promise<boolean> {
  const client = await getRedisClient();
  if (!client) {
    logger.warn('Reconciliation scheduler: Redis unavailable, recurring job NOT scheduled');
    return false;
  }
  const guardKey = 'reconciliation:scheduler:active';
  const already = await client.set(guardKey, '1', { NX: true, EX: 24 * 60 * 60 });
  if (!already) {
    logger.info('Reconciliation scheduler: another worker already owns scheduling');
    return false;
  }
  await reconciliationQueue.add(
    'reconcile',
    { scheduled: true },
    { repeat: { every: RECONCILE_EVERY_MS, limit: 1000 } },
  );
  logger.info({ everyMs: RECONCILE_EVERY_MS }, 'Reconciliation recurring job scheduled');
  return true;
}