/**
 * PROJECT DREXDEL - CRYPTOGRAPHIC TICKET DELIVERY WORKER
 * FILE: drexdel-backend/src/workers/ticketWorker.ts
 *
 * Consumes `drexdel-ticket-generation` jobs emitted by PaymentController.
 *issueTicket and, for every job:
 *   1. Re-signs the ticket with the REAL time-synced HMAC generator
 *      (src/services/ticketSecurity.ts — same format the gate scanner verifies).
 *   2. Persists the fresh signature on the Ticket row (wallet always re-mints
 *      on open too, so this keeps stored data canonical).
 *   3. Dispatches the pass to the user's device via push notification.
 */

import { Queue, Worker, Job } from 'bullmq';
import { getRedisConnection } from '../config/redis';
import { prisma } from '../config/db';
import { logger } from '../config/logger';
import { generateTicketSignature, TicketSignaturePayload } from '../services/ticketSecurity';
import { sendPushToUser } from '../services/pushService';

// 1. INITIALIZE THE CRYPTO WORKER QUEUE CHANNEL
export const ticketGenerationQueue = new Queue('drexdel-ticket-generation', {
  connection: getRedisConnection(),
  defaultJobOptions: {
    attempts: 2,
    removeOnComplete: true,
    removeOnFail: false,
  }
});

interface TicketGenerationPayload {
  ticketId: string;
  userId: string;
  eventId: string;
  tierId: string;
  secretSeed: string; // The private hash key baked into that specific user's ticket profile
}

// 2. BUILD THE REUSABLE CRYPTO COMPILATION WORKER POOL
export const ticketGenerationWorker = new Worker(
  'drexdel-ticket-generation',
  async (job: Job<TicketGenerationPayload>) => {
    const payload = job.data;
    logger.info({ jobId: job.id, ticketId: payload.ticketId }, 'Signing + delivering ticket');

    const signerPayload: TicketSignaturePayload = {
      ticketId: payload.ticketId,
      userId: payload.userId,
      eventId: payload.eventId,
      tierId: payload.tierId,
    };

    // 3. REAL TIME-SYNCED SIGNATURE (30s rotating HMAC, gate-scan compatible).
    const signedAuthEnvelope = generateTicketSignature(signerPayload, payload.secretSeed);

    // 4. Persist the canonical signature on the permanent Ticket row.
    await prisma.ticket.update({
      where: { id: payload.ticketId },
      data: { qrCodeString: signedAuthEnvelope },
    });

    // 5. DISPATCH: push the pass straight to the user's device.
    const event = await prisma.event.findUnique({
      where: { id: payload.eventId },
      select: { title: true },
    });
    const eventTitle = event?.title || 'your event';

    await sendPushToUser(payload.userId, {
      title: '🎟️ Your ticket is ready',
      body: `Your pass for ${eventTitle} is in your wallet. Show the rotating QR at the gate.`,
      data: { type: 'ticket_delivered', ticketId: payload.ticketId, eventId: payload.eventId },
    });

    logger.info(
      { ticketId: payload.ticketId, userId: payload.userId, eventId: payload.eventId },
      'Ticket signed, persisted, and dispatched'
    );
  },
  {
    connection: getRedisConnection(),
    concurrency: 100,
  }
);