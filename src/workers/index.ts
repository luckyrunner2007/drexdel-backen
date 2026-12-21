import { disconnectDB } from '../config/db';
import { validateRuntimeEnv } from '../config/env';
import { logger } from '../config/logger';
import { getRedisClient } from '../config/redis';
import { paymentLedgerWorker } from './paymentQueue';
import { ticketGenerationWorker } from './ticketWorker';
import { reconciliationWorker, scheduleReconciliation } from './reconciliationWorker';
import { pushReceiptWorker, schedulePushReceiptChecks } from './pushReceiptWorker';

validateRuntimeEnv();

const workers = [paymentLedgerWorker, ticketGenerationWorker, reconciliationWorker, pushReceiptWorker];
let isShuttingDown = false;

/**
 * Register the recurring jobs (payment reconciliation + O6 push receipts),
 * leader-guarded in Redis.
 *
 * This used to be two fire-and-forget `void schedule*()` calls at boot, and a
 * real boot showed why that is not enough: during startup the Redis client is
 * still racing its own connect ("Socket already opened / will retry in 5s"),
 * getRedisClient() returns null for that window, and the push-receipt pass
 * logged "recurring job NOT scheduled" — then never retried. The recurring job
 * simply never existed for the lifetime of that worker: no reconciliation, no
 * dead-token cleanup, until a lucky restart.
 *
 * So: retry only while Redis itself is unavailable (bounded, with backoff the
 * config layer already applies). Once a client exists, call each scheduler
 * exactly ONCE — a `false` result then genuinely means "another replica holds
 * the NX guard", which is the correct end state and must not be re-fought.
 */
async function scheduleRecurringJobs(attempts = 12, delayMs = 5000): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (isShuttingDown) return;
    try {
      const client = await getRedisClient();
      if (!client) throw new Error('Redis client not available yet');
      const reconciliation = await scheduleReconciliation();
      const pushReceipts = await schedulePushReceiptChecks();
      logger.info({ reconciliation, pushReceipts, attempt }, 'Recurring job scheduling pass complete');
      return;
    } catch (err) {
      logger.warn({ attempt, attempts, retryInMs: delayMs, err }, 'Redis not ready; retrying recurring-job scheduling');
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  logger.error(
    { attempts },
    'Could not schedule recurring jobs: Redis never became available — reconciliation and push-receipt passes will not run until a worker restart'
  );
}

void scheduleRecurringJobs();

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, 'Stopping Drexdel workers');

  try {
    await Promise.all(workers.map((worker) => worker.close()));
    await disconnectDB();
    logger.info('Drexdel workers stopped');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Worker shutdown failed');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught worker exception');
  void shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled worker rejection');
});

logger.info(
  { workers: ['drexdel-payment-ledger', 'drexdel-ticket-generation', 'drexdel-reconciliation', 'drexdel-push-receipts'] },
  'Drexdel workers started'
);
