/**
 * PROJECT DREXDEL - PUSH RECEIPT WORKER
 * FILE: drexdel-backend/src/workers/pushReceiptWorker.ts
 *
 * O6: Expo's `/push/send` response only says a message was QUEUED. The real
 * per-device outcome arrives later as a push receipt, and that is where an
 * uninstalled app (or revoked token) shows up as `DeviceNotRegistered`. Without
 * a receipt pass the dead-token rows never shrink, so every notification keeps
 * being sent — and rate-limit budget spent — on devices that cannot receive it.
 */

import { Queue, Worker, Job } from 'bullmq';
import { getRedisConnection, getRedisClient } from '../config/redis';
import { checkPushReceipts } from '../services/pushService';
import { logger } from '../config/logger';

const PUSH_RECEIPT_QUEUE = 'drexdel-push-receipts';
/**
 * Expo receipts are normally produced within seconds of the send. A short
 * cadence keeps dead-token cleanup timely while staying far below any provider
 * rate limit (the pass is a no-op when nothing is pending).
 */
const RECEIPT_CHECK_EVERY_MS = 2 * 60 * 1000;
const SCHEDULER_GUARD_KEY = 'push:receipts:scheduler:active';

export const pushReceiptQueue = new Queue(PUSH_RECEIPT_QUEUE, {
  connection: getRedisConnection(),
  defaultJobOptions: { attempts: 2, removeOnComplete: 200, removeOnFail: 200 },
});

/** One receipt pass. Returns how many receipts were resolved and tokens dropped. */
export async function runPushReceiptCheck(): Promise<{ checked: number; deadTokensRemoved: number }> {
  const summary = await checkPushReceipts();
  logger.info(summary, 'Push receipt pass finished');
  return summary;
}

export const pushReceiptWorker = new Worker(
  PUSH_RECEIPT_QUEUE,
  async (job: Job) => {
    logger.info({ jobId: job.id }, 'Push receipt pass started');
    return runPushReceiptCheck();
  },
  { connection: getRedisConnection(), concurrency: 1 }
);

/**
 * Registers the recurring receipt pass. Uses a Redis guard key so only ONE
 * process (whichever starts first) schedules it; the others skip. Safe to call
 * at startup on every worker process — see scheduleReconciliation for the same
 * pattern.
 */
export async function schedulePushReceiptChecks(): Promise<boolean> {
  const client = await getRedisClient();
  if (!client) {
    logger.warn('Push receipt scheduler: Redis unavailable, recurring job NOT scheduled');
    return false;
  }

  const alreadyOwned = await client.set(SCHEDULER_GUARD_KEY, '1', { NX: true, EX: 24 * 60 * 60 });
  if (!alreadyOwned) {
    logger.info('Push receipt scheduler: another worker already owns scheduling');
    return false;
  }

  await pushReceiptQueue.add(
    'check-receipts',
    { scheduled: true },
    { repeat: { every: RECEIPT_CHECK_EVERY_MS, limit: 1000 } }
  );
  logger.info({ everyMs: RECEIPT_CHECK_EVERY_MS }, 'Push receipt recurring job scheduled');
  return true;
}
