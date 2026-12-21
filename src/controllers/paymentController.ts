import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db';
import { getRedisConnection, getRedisClient } from '../config/redis';
import { Queue } from 'bullmq';
import { PaymentMethod, PaymentStatus, Prisma } from '@prisma/client';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { cardGateway, paypalGateway } from '../services/payment/gatewayFactory';
import { fromStripeMinor } from '../services/payment/cardGateway';
import { STRIPE_WEBHOOK_SECRET, TELECOM_WEBHOOK_SECRET, PAYPAL_RETURN_URL, PAYPAL_CANCEL_URL } from '../config/env';
import { logger } from '../config/logger';
import { generateTicketSignature as sharedGenerateTicketSignature } from '../services/ticketSecurity';
import { releaseHold } from '../services/ticketHold';

/** Coerce any value into a finite number, or null when it isn't numeric. */
function numberOnly(value: any): number | null {
  const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : null;
}

// Initialize queues (lazy — survives if Redis is down briefly)
let paymentLedgerQueue: Queue | null = null;

function getPaymentQueue(): Queue {
  if (!paymentLedgerQueue) {
    paymentLedgerQueue = new Queue('drexdel-payment-ledger', {
      connection: getRedisConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100, // Keep last 100 for debugging
        removeOnFail: 500,
      }
    });
  }
  return paymentLedgerQueue;
}

// Validation
export const checkoutSchema = z.object({
  eventId: z.string().cuid(),
  tierId: z.string().cuid(),
  quantity: z.number().int().min(1).max(10).default(1),
  amount: z.number().min(0),
  currency: z.enum(['RWF', 'USD', 'EUR']),
  paymentMethod: z.preprocess(
    (val) => typeof val === 'string' ? val.trim().toUpperCase() : val,
    // AIRTEL_MONEY intentionally removed — the backend gateway is a
    // simulation (airtelGateway.ts). Do NOT re-enable until a real Airtel
    // Money integration exists, or tickets are issued without any actual
    // collection.
    z.enum(['CREDIT_CARD', 'PAYPAL', 'MTN_MOMO'])
  ),
  customerPhone: z.string().optional(),
  customerEmail: z.string().email().optional(),
  idempotencyKey: z.string().uuid().optional(), // Client-generated for retry safety
});

export const paypalCreateOrderSchema = z.object({
  transactionId: z.string().min(1),
});

export const paypalCaptureSchema = z.object({
  transactionId: z.string().min(1),
});

export const refundSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  // Optional partial refund (Stripe only; omitted = full refund).
  amount: z.number().nonnegative().optional(),
  // For processors WITHOUT an automated refund API (PayPal/MTN), the operator
  // reverses the capture at the PSP first, then passes providerRefunded: true
  // so Drexdel records the REFUNDED state. Without it the request is rejected.
  providerRefunded: z.boolean().optional(),
});

export class PaymentController {
  
  async handleCheckout(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || checkoutSchema.parse(req.body);
      const userId = req.user!.sub;

      if (['CREDIT_CARD', 'PAYPAL'].includes(data.paymentMethod) && !data.customerEmail) {
        res.status(400).json({ success: false, message: 'Customer email is required for credit card and PayPal payments.' });
        return;
      }

      if (data.paymentMethod === 'MTN_MOMO' && !data.customerPhone) {
        res.status(400).json({ success: false, message: 'Customer phone number is required for MTN MoMo payments.' });
        return;
      }

      // Currency lock: MTN MoMo only settles in RWF.
      if (data.paymentMethod === 'MTN_MOMO' && data.currency !== 'RWF') {
        res.status(400).json({ success: false, message: 'MTN MoMo payments are only available in RWF.' });
        return;
      }

      const idempotencyKey = data.idempotencyKey || randomUUID();
      
      // Check for existing payment with this key
      const existing = await prisma.payment.findUnique({
        where: { idempotencyKey }
      });
      
      if (existing) {
        // Return cached result
        res.status(200).json({
          success: true,
          transactionId: existing.transactionId,
          status: existing.status,
          message: 'Payment request already processed.'
        });
        return;
      }

      // Verify event and tier exist + have inventory
      const tier = await prisma.ticketTier.findUnique({
        where: { id: data.tierId },
        include: { event: true }
      });

      if (!tier || !tier.isActive) {
        res.status(400).json({ success: false, message: 'Invalid ticket tier' });
        return;
      }

      if (tier.eventId !== data.eventId) {
        res.status(400).json({ success: false, message: 'Selected ticket tier does not belong to the requested event' });
        return;
      }

      if (tier.currency !== data.currency) {
        res.status(400).json({ success: false, message: 'Ticket tier currency mismatch' });
        return;
      }

      if (data.quantity !== 1) {
        res.status(400).json({ success: false, message: 'Multiple ticket checkout is not supported yet. Please purchase one ticket at a time.' });
        return;
      }

      const expectedAmount = Number(tier.price) * data.quantity;
      if (Number(data.amount) !== expectedAmount) {
        res.status(400).json({ success: false, message: 'Checkout amount does not match selected ticket tier price' });
        return;
      }

      const available = tier.totalAllocation - tier.ticketsSold;
      if (available < data.quantity) {
        res.status(400).json({ success: false, message: 'Not enough tickets available' });
        return;
      }

      // Enforce the per-user purchase cap across multiple separate checkouts.
      const userTicketsForEvent = await prisma.ticket.count({
        where: { userId, eventId: data.eventId, status: { not: 'CANCELLED' } },
      });
      if (userTicketsForEvent >= tier.maxPerUser) {
        res.status(400).json({ success: false, message: `You can only purchase up to ${tier.maxPerUser} tickets for this tier.` });
        return;
      }

      // Collision-proof transaction id (UUID); the old `Date.now() + 8-char`
      // scheme was guessable and could collide on the @unique constraint.
      const transactionId = `tx_${randomUUID()}`;

      // Create pending payment record
      await prisma.payment.create({
        data: {
          transactionId,
          eventId: data.eventId,
          userId,
          amount: data.amount,
          currency: data.currency,
          paymentMethod: data.paymentMethod as PaymentMethod,
          provider: this.mapProvider(data.paymentMethod),
          customerPhone: data.customerPhone,
          customerEmail: data.customerEmail,
          status: PaymentStatus.PENDING,
          idempotencyKey,
          tierId: data.tierId,
        }
      });

      if (data.paymentMethod === 'CREDIT_CARD') {
        try {
          const intent = await cardGateway.createPaymentIntent({
            transactionId, eventId: data.eventId, userId, amount: data.amount,
            currency: data.currency, customerEmail: data.customerEmail,
          });
          await prisma.payment.update({ where: { transactionId }, data: { gatewayReference: intent.id } });
          res.status(201).json({ success: true, transactionId, paymentIntentClientSecret: intent.clientSecret, status: 'requires_payment_method' });
          return;
        } catch (stripeError: any) {
          await prisma.payment.update({ where: { transactionId }, data: { status: PaymentStatus.FAILED, errorMessage: stripeError.message } });
          res.status(502).json({ success: false, message: 'Unable to initialise card payment.' });
          return;
        }
      }

      // Enqueue for async processing
      try {
        await getPaymentQueue().add(`payment_${transactionId}`, {
          transactionId,
          eventId: data.eventId,
          tierId: data.tierId,
          userId,
          quantity: data.quantity,
          amount: data.amount,
          currency: data.currency,
          paymentMethod: data.paymentMethod,
          customerPhone: data.customerPhone,
          customerEmail: data.customerEmail,
        });
      } catch (queueError: any) {
                  logger.error({ err: queueError }, 'Payment queue enqueue failed');
        await prisma.payment.update({
          where: { transactionId },
          data: {
            status: PaymentStatus.FAILED,
            gatewayReference: 'FAILED_JOB_ENQUEUE',
            errorMessage: 'Payment request could not be queued for processing.',
          }
        });
        res.status(502).json({
          success: false,
          message: 'Payment provider queue is unavailable. Please try again later.'
        });
        return;
      }

      res.status(202).json({
        success: true,
        transactionId,
        status: 'pending',
        message: 'Payment request accepted for processing.',
        checkStatusUrl: `/v1/payments/status/${transactionId}` // Frontend polls this
      });

    } catch (error: any) {
            logger.error({ err: error }, 'Checkout error');
      res.status(500).json({ success: false, message: error.message || 'Checkout failed' });
    }
  }

  /**
   * Stripe webhook entrypoint. Processes synchronously and responds AFTER the
   * ticket is issued so Stripe's retry policy can recover from transient
   * failures (acknowledging before processing would silently drop the event
   * and the customer would be charged without ever receiving a ticket).
   */
  async handleStripeWebhook(req: Request, res: Response): Promise<void> {
    let event: any;
    try {
      event = cardGateway.constructWebhookEvent(
        req.body as Buffer,
        req.headers['stripe-signature'] as string | undefined,
        STRIPE_WEBHOOK_SECRET
      );
    } catch (error: any) {
      logger.warn({ err: error?.message }, 'Stripe webhook signature verification failed');
      res.status(400).json({ error: 'Invalid stripe signature' });
      return;
    }

    const intent = event.data?.object;
    const transactionId = intent?.metadata?.transactionId;
    if (!transactionId) {
      logger.warn({ eventType: event.type }, 'Stripe webhook missing transaction metadata');
      res.status(400).json({ error: 'Missing Drexdel transaction metadata' });
      return;
    }

    if (event.type === 'payment_intent.succeeded') {
      try {
        const payment = await prisma.payment.findUnique({ where: { transactionId } });
        if (!payment) {
          logger.warn({ transactionId }, 'Stripe webhook: payment not found');
          res.status(400).json({ error: 'Payment not found' });
          return;
        }

        // Stripe amounts are in minor units; convert back to major units and
        // reject forged/mismatched callbacks — the amount and currency must
        // match the original Payment row.
        const callbackAmount = fromStripeMinor(Number(intent.amount || 0), String(intent.currency || payment.currency));
        if (callbackAmount !== Number(payment.amount)) {
          logger.warn({ transactionId, callbackAmount, expected: Number(payment.amount) }, 'Stripe webhook amount mismatch');
          res.status(400).json({ error: 'Amount mismatch' });
          return;
        }
        if (String(intent.currency || '').toLowerCase() !== payment.currency.toLowerCase()) {
          logger.warn({ transactionId, callbackCurrency: intent.currency, expected: payment.currency }, 'Stripe webhook currency mismatch');
          res.status(400).json({ error: 'Currency mismatch' });
          return;
        }

        const issued = await this.issueTicket(transactionId, intent.id, {
          provider: 'stripe',
          intentId: intent.id,
          amount: intent.amount,
          currency: intent.currency,
        });
        if (!issued) {
          logger.error({ transactionId }, 'Stripe webhook: ticket issuance failed');
          res.status(500).json({ error: 'Ticket issuance failed' });
          return;
        }
      } catch (error: any) {
        logger.error({ err: error, transactionId }, 'Stripe webhook processing error');
        res.status(500).json({ error: 'Internal processing error' });
        return;
      }
      res.status(200).json({ received: true });
      return;
    }

    if (event.type === 'payment_intent.payment_failed') {
      try {
        const payment = await prisma.payment.findUnique({ where: { transactionId } });
        // Never downgrade an already-completed payment.
        if (!payment || payment.status === PaymentStatus.COMPLETED) {
          res.status(200).json({ received: true });
          return;
        }
        await prisma.payment.update({
          where: { transactionId },
          data: {
            status: PaymentStatus.FAILED,
            gatewayReference: intent.id,
            errorMessage: intent.last_payment_error?.message || 'Payment failed',
            gatewayResponse: intent,
            webhookReceivedAt: new Date(),
            webhookPayload: { provider: 'stripe', ...intent },
          },
        });
        logger.info({ transactionId }, 'Stripe payment_failed marked FAILED');
      } catch (error: any) {
        logger.error({ err: error, transactionId }, 'Stripe payment_failed update error');
        res.status(500).json({ error: 'Internal processing error' });
        return;
      }
      res.status(200).json({ received: true });
      return;
    }

    // Provider-initiated refund (e.g. from the Stripe dashboard or an automated
    // reconciliation). Idempotent: already-refunded payments are untouched.
    if (event.type === 'charge.refunded') {
      const charge = event.data?.object;
      const chargePid = charge?.payment_intent as string | undefined;
      const chargeTxId = charge?.metadata?.transactionId as string | undefined;
      const find = chargeTxId
        ? { transactionId: chargeTxId }
        : chargePid ? { gatewayReference: chargePid } : null;
      const payment = find ? await prisma.payment.findFirst({ where: find }) : null;
      if (payment && payment.status !== PaymentStatus.REFUNDED) {
        try {
          const refundedMajor = numberOnly(charge?.amount_refunded) !== null
            ? fromStripeMinor(numberOnly(charge?.amount_refunded) as number, payment.currency)
            : undefined;
          await prisma.$transaction(async (tx) => {
            await tx.payment.update({
              where: { transactionId: payment.transactionId },
              data: {
                status: PaymentStatus.REFUNDED,
                refundedAmount: refundedMajor ?? undefined,
                refundedAt: new Date(),
                refundReason: 'Provider-initiated refund',
                webhookReceivedAt: new Date(),
                webhookPayload: { provider: 'stripe', eventType: event.type, ...charge },
              },
            });
            const voided = await tx.ticket.updateMany({
              where: { transactionId: payment.transactionId },
              data: { status: 'REFUNDED' },
            });
            // Keep organizer analytics accurate: reverse revenue + tickets sold
            // and free the tier seat (same guarantees as the refund endpoint).
            await this.reverseRevenueCounters(tx, {
              eventId: payment.eventId,
              tierId: payment.tierId,
              ticketCount: voided.count,
              // If the provider payload omits amount_refunded, assume the full
              // payment was returned (a refund event always implies some
              // reversal and the full amount is the conservative default).
              refundAmount: refundedMajor ?? Number(payment.amount),
            });
          });
          logger.info({ transactionId: payment.transactionId }, 'charge.refunded marked REFUNDED');
        } catch (err: any) {
          logger.error({ err: err?.message, transactionId: payment.transactionId }, 'charge.refunded update error');
          res.status(500).json({ error: 'Internal processing error' });
          return;
        }
      }
      res.status(200).json({ received: true });
      return;
    }

    // Chargeback / dispute opened by the cardholder's bank.
    if (event.type === 'charge.dispute.created') {
      const dispute = event.data?.object;
      const disputePid = dispute?.payment_intent as string | undefined;
      const disputeTxId = dispute?.metadata?.transactionId as string | undefined;
      const find = disputeTxId
        ? { transactionId: disputeTxId }
        : disputePid ? { gatewayReference: disputePid } : null;
      const payment = find ? await prisma.payment.findFirst({ where: find }) : null;
      if (payment && payment.status !== PaymentStatus.DISPUTED) {
        try {
          await prisma.payment.update({
            where: { transactionId: payment.transactionId },
            data: {
              status: PaymentStatus.DISPUTED,
              disputeReason: dispute?.reason || 'Unknown dispute reason',
              disputedAt: new Date(),
              errorMessage: 'Dispute opened: ' + (dispute?.reason || 'unknown'),
              webhookReceivedAt: new Date(),
              webhookPayload: { provider: 'stripe', eventType: event.type, ...dispute },
            },
          });
          logger.info({ transactionId: payment.transactionId, reason: dispute?.reason }, 'charge.dispute.created marked DISPUTED');
        } catch (err: any) {
          logger.error({ err: err?.message, transactionId: payment.transactionId }, 'dispute update error');
          res.status(500).json({ error: 'Internal processing error' });
          return;
        }
      }
      res.status(200).json({ received: true });
      return;
    }

    // Acknowledge all other event types (invoices, payout events, ...).
    res.status(200).json({ received: true });
  }

  async getPaymentStatus(req: Request, res: Response): Promise<void> {
    try {
      const transactionId = String(req.params.transactionId || '');
      const userId = req.user!.sub;
      const userRole = req.user!.role;
      
      const payment = await prisma.payment.findUnique({
        where: { transactionId },
        select: {
          userId: true,
          status: true,
          amount: true,
          currency: true,
          gatewayReference: true,
          errorMessage: true,
          createdAt: true,
          updatedAt: true,
        }
      });

      if (!payment) {
        res.status(404).json({ error: 'Transaction not found' });
        return;
      }

      // Only the payer or authorised staff/admin can view a transaction
      const isOwner = payment.userId === userId;
      const isPrivileged = ['STAFF', 'ADMIN'].includes(userRole);
      if (!isOwner && !isPrivileged) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
      // H9: privileged cross-account access is audit-logged so staff viewing
      // payments leaves a traceable record.
      if (!isOwner && isPrivileged) {
        logger.info(
          { transactionId, viewerId: userId, viewerRole: userRole, ownerId: payment.userId },
          'AUDIT: privileged payment-status access'
        );
      }

      // Don't expose userId in the response
      const { userId: _ownerId, ...safePayment } = payment;
      res.status(200).json(safePayment);
      
    } catch (error) {
            logger.error({ err: error }, 'Failed to fetch payment status');
      res.status(500).json({ error: 'Failed to fetch status' });
    }
  }

  async handleTelecomCallback(req: Request, res: Response): Promise<void> {
    // Process-then-acknowledge: unlike the old "respond 200 immediately and
    // process in the background" pattern, this handler ONLY acknowledges after
    // the payment/ticket has been fully processed. Any validation or processing
    // failure returns a non-2xx so the provider retries — otherwise a customer
    // could be charged with no ticket and no record of why.
    try {
      // 1. Verify webhook signature (when a secret is configured).
      if (TELECOM_WEBHOOK_SECRET) {
        const signature = req.headers['x-webhook-signature'] as string | undefined;
        if (!signature) {
          logger.warn({}, 'Webhook missing signature header');
          res.status(400).json({ error: 'Missing signature' });
          return;
        }

        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(JSON.stringify(req.body));

        const expected = createHmac('sha256', TELECOM_WEBHOOK_SECRET)
          .update(rawBody)
          .digest('hex');

        // Constant-time comparison to prevent timing attacks.
        const received = signature.startsWith('sha256=') ? signature.slice(7) : signature;
        const a = Buffer.from(expected);
        const b = Buffer.from(received);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          logger.warn({}, 'Webhook invalid signature');
          res.status(400).json({ error: 'Invalid signature' });
          return;
        }
      }

      let payload: any = req.body;
      if (Buffer.isBuffer(payload)) {
        try {
          payload = JSON.parse(payload.toString('utf8'));
        } catch (parseError) {
          logger.warn({ err: parseError }, 'Webhook invalid JSON payload');
          res.status(400).json({ error: 'Invalid JSON payload' });
          return;
        }
      }

      if (!payload || typeof payload !== 'object') {
        logger.warn({}, 'Webhook invalid payload');
        res.status(400).json({ error: 'Invalid payload' });
        return;
      }

      const internalTxId = payload.externalId || payload.reference;
      if (!internalTxId) {
        logger.warn({}, 'Webhook missing transaction reference');
        res.status(400).json({ error: 'Missing transaction reference' });
        return;
      }

      const processedKey = `webhook:${internalTxId}`;
      const client = await getRedisClient();
      if (client) {
        const alreadyProcessed = await client.get(processedKey);
        if (alreadyProcessed === 'completed' || alreadyProcessed === 'failed') {
          // Already fully processed — acknowledge idempotently.
          logger.info({ transactionId: internalTxId }, 'Webhook already processed');
          res.status(200).json({ status: 'RECEIVED' });
          return;
        }
        if (alreadyProcessed !== 'processing') {
          await client.setEx(processedKey, 300, 'processing');
        }
      } else {
        logger.warn({}, 'Redis unavailable for webhook dedup, processing without deduplication');
      }

      const executionStatus = payload.status;
      logger.info({ transactionId: internalTxId, status: executionStatus }, 'Telecom callback received');

      if (executionStatus !== 'SUCCESSFUL') {
        await prisma.payment.update({
          where: { transactionId: internalTxId },
          data: {
            status: PaymentStatus.FAILED,
            errorMessage: payload.reason || 'Provider reported failure',
            gatewayResponse: payload,
            webhookReceivedAt: new Date(),
            webhookPayload: payload,
          }
        });
        if (client) {
          await client.setEx(processedKey, 86400, 'failed'); // Cache longer for audit
        }
        res.status(200).json({ status: 'RECEIVED' });
        return;
      }

      // Success path — atomic ticket creation.
      const payment = await prisma.payment.findUnique({
        where: { transactionId: internalTxId }
      });

      if (!payment) {
        logger.warn({ transactionId: internalTxId }, 'Telecom callback: payment not found');
        res.status(422).json({ error: 'Payment not found' }); // non-2xx -> provider retries
        return;
      }

      // Validate callback amount/currency matches the original payment
      // to prevent forged callbacks with mismatched values.
      if (payload.amount !== undefined) {
        const callbackAmount = Number(payload.amount);
        const originalAmount = Number(payment.amount);
        if (callbackAmount !== originalAmount) {
          logger.warn({ transactionId: internalTxId, callbackAmount, originalAmount }, 'Telecom callback amount mismatch');
          res.status(422).json({ error: 'Amount mismatch' });
          return;
        }
      }
      if (payload.currency !== undefined && payload.currency !== payment.currency) {
        logger.warn({ transactionId: internalTxId, callbackCurrency: payload.currency, expected: payment.currency }, 'Telecom callback currency mismatch');
        res.status(422).json({ error: 'Currency mismatch' });
        return;
      }

      // Atomically decrement inventory, create the ticket and mark the
      // payment COMPLETED. Shared with the PayPal worker path so every
      // successful payment method issues a ticket.
      const issued = await this.issueTicket(
        internalTxId,
        payload.transactionId || payload.reference,
        payload,
      );

      if (client) {
        await client.setEx(processedKey, 86400, issued ? 'completed' : 'failed');
      }

      // Only AFTER the ticket is issued do we acknowledge the callback.
      if (issued) {
        res.status(200).json({ status: 'RECEIVED' });
      } else {
        res.status(500).json({ error: 'Ticket issuance failed' });
      }
    } catch (error) {
      // Fail closed: do NOT acknowledge — the provider will retry and the
      // reconciliation worker can also complete the payment.
      logger.error({ err: error }, 'Telecom webhook processing error');
      if (!res.headersSent) {
        res.status(500).json({ error: 'Webhook processing failed' });
      }
    }
  }

  /**
   * POST /v1/payments/paypal/create-order
   * Creates a PayPal Order for an existing PENDING PAYPAL payment and returns
   * the buyer approval URL. The ticket is NOT issued here — money only moves
   * after the buyer approves and the order is captured.
   */
  async paypalCreateOrder(req: Request, res: Response): Promise<void> {
    try {
            const data = (req as any).validatedBody || paypalCreateOrderSchema.parse(req.body);
      const userId = req.user!.sub;

      const payment = await prisma.payment.findUnique({ where: { transactionId: data.transactionId } });
      if (!payment || payment.userId !== userId) {
        res.status(404).json({ success: false, message: 'Payment not found' });
        return;
      }
      if (!payment.customerEmail) {
        res.status(400).json({ success: false, message: 'A customer email is required to start a PayPal payment.' });
        return;
      }
      if (payment.status !== PaymentStatus.PENDING) {
        res.status(409).json({ success: false, message: `Payment is ${String(payment.status).toLowerCase()}` });
        return;
      }

      const { orderId, approveUrl } = await paypalGateway.createOrder(
        {
          transactionId: payment.transactionId,
          amount: Number(payment.amount),
          currency: payment.currency as 'RWF' | 'USD' | 'EUR',
          customerEmail: (payment as any).customerEmail || undefined,
        },
        PAYPAL_RETURN_URL,
        PAYPAL_CANCEL_URL
      );

      await prisma.payment.update({
        where: { transactionId: payment.transactionId },
        data: { gatewayReference: orderId },
      });

      res.status(200).json({ success: true, orderId, approveUrl });
    } catch (error: any) {
      logger.error({ err: error, path: req.path }, 'PayPal create-order failed');
      res.status(502).json({ success: false, message: error?.message || 'PayPal order creation failed.' });
    }
  }

  /**
   * POST /v1/payments/paypal/capture
   * Captures an approved PayPal Order. Tickets are issued ONLY on a COMPLETED
   * capture via the shared atomic path; failed captures mark the payment FAILED.
   */
  async paypalCaptureOrder(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || paypalCaptureSchema.parse(req.body);
      const userId = req.user!.sub;

      const payment = await prisma.payment.findUnique({ where: { transactionId: data.transactionId } });
      if (!payment || payment.userId !== userId) {
        res.status(404).json({ success: false, message: 'Payment not found' });
        return;
      }

      // Idempotent: already completed -> just confirm.
      if (payment.status === PaymentStatus.COMPLETED) {
        res.status(200).json({ success: true, status: PaymentStatus.COMPLETED });
        return;
      }
      if (payment.status !== PaymentStatus.PENDING) {
        res.status(409).json({ success: false, message: `Payment is ${String(payment.status).toLowerCase()}` });
        return;
      }

      const orderId = payment.gatewayReference;
      if (!orderId) {
        res.status(400).json({ success: false, message: 'No PayPal order exists for this payment yet.' });
        return;
      }

      const capture = await paypalGateway.captureOrder(orderId);
      if (!capture.captured) {
        await prisma.payment.update({
          where: { transactionId: payment.transactionId },
          data: { status: PaymentStatus.FAILED, errorMessage: `PayPal capture ${capture.status}` } as any,
        });
        res.status(402).json({ success: false, status: PaymentStatus.FAILED, message: `PayPal capture ${capture.status}.` });
        return;
      }

      const issued = await this.issueTicket(payment.transactionId, capture.reference, {
        provider: 'paypal',
        orderId,
        captureStatus: capture.status,
      } as any);
      if (!issued) {
        res.status(500).json({ success: false, message: 'Payment captured but ticket issuance failed.' });
        return;
      }

      res.status(200).json({ success: true, status: PaymentStatus.COMPLETED });
    } catch (error: any) {
      logger.error({ err: error, path: req.path }, 'PayPal capture failed');
      res.status(502).json({ success: false, message: error?.message || 'PayPal capture failed.' });
    }
  }

  /**
   * Atomically issue a ticket for a successful payment: decrement inventory,
   * create the cryptographic ticket, mark the payment COMPLETED, and enqueue
   * ticket delivery. Shared by webhook handlers (Stripe/telecom) and the
   * payment worker (PayPal) so every successful method issues a ticket.
   *
   * Returns true when the ticket exists (already-completed payments are a
   * no-op success for idempotency), false when issuance could not complete.
   */
  public async issueTicket(
    internalTxId: string,
    gatewayReference: string,
    gatewayResponse: any,
  ): Promise<boolean> {
    const payment = await prisma.payment.findUnique({
      where: { transactionId: internalTxId }
    });

    if (!payment) {
      logger.warn({ transactionId: internalTxId }, 'Ticket issuance: payment not found');
      return false;
    }

    // Idempotency: if the payment is already completed a ticket was issued.
    if (payment.status === PaymentStatus.COMPLETED) {
      // Belt-and-braces: a previous attempt may have committed the ticket and
      // then died before dropping the hold. Releasing is idempotent, so this
      // only ever frees seats nobody is waiting for.
      if (payment.tierId) await releaseHold(payment.tierId, payment.userId);
      return true;
    }

    if (!payment.tierId) {
      logger.warn({ transactionId: internalTxId }, 'Ticket issuance: payment has no tierId');
      await prisma.payment.update({
        where: { transactionId: internalTxId },
        data: {
          status: PaymentStatus.FAILED,
          errorMessage: 'Missing ticket tier ID for payment',
        }
      });
      return false;
    }

    const tierId = payment.tierId;

    try {
      await prisma.$transaction(async (tx) => {
        // Lock inventory via a conditional update to prevent concurrent overbooking
        const tier = await tx.ticketTier.findUnique({
          where: { id: tierId }
        });

        if (!tier || !tier.isActive) {
          throw new Error('Invalid ticket tier');
        }

        const tierUpdate = await tx.ticketTier.updateMany({
          where: {
            id: tier.id,
            ticketsSold: { lt: tier.totalAllocation },
          },
          data: { ticketsSold: { increment: 1 } }
        });

        if (tierUpdate.count !== 1) {
          throw new Error('Inventory exhausted');
        }

        await tx.event.update({
          where: { id: payment.eventId },
          data: {
            ticketsSold: { increment: 1 },
            grossRevenue: { increment: payment.amount }
          }
        });

        const secretSeed = randomUUID();
        const ticketSignature = generateTicketSignature(
          {
            ticketId: internalTxId,
            userId: payment.userId,
            eventId: payment.eventId,
            tierId: tier.id,
          },
          secretSeed
        );

        const ticket = await tx.ticket.create({
          data: {
            transactionId: internalTxId,
            eventId: payment.eventId,
            userId: payment.userId,
            tierId: tier.id,
            cryptographicToken: secretSeed,
            qrCodeString: ticketSignature,
            status: 'BOOKED',
          }
        });

        await tx.payment.update({
          where: { transactionId: internalTxId },
          data: {
            status: PaymentStatus.COMPLETED,
            gatewayReference,
            gatewayResponse,
            webhookReceivedAt: new Date(),
            webhookPayload: gatewayResponse,
          }
        });

        // Enqueue ticket delivery to user device (full payload the crypto
        // worker needs to re-sign and dispatch the pass).
        try {
          await getTicketQueue().add(`ticket_${ticket.id}`, {
            ticketId: ticket.id,
            userId: payment.userId,
            eventId: payment.eventId,
            tierId: tier.id,
            secretSeed,
          });
        } catch (ticketQueueError: any) {
                    logger.error({ err: ticketQueueError, ticketId: ticket.id }, 'Ticket queue enqueue failed');
        }
      });

      // The seats are now real inventory (ticketsSold was incremented inside the
      // transaction), so this buyer's pre-checkout hold must stop counting
      // against availability — otherwise the seats stay locked for the rest of
      // the hold TTL even though they have been paid for.
      await releaseHold(tierId, payment.userId);

      return true;
    } catch (error) {
            logger.error({ err: error, transactionId: internalTxId }, 'Ticket issuance failed');
      // Issuance failed (e.g. inventory exhausted between hold and payment):
      // free this buyer's hold so the last seats become available to others
      // immediately rather than at TTL expiry.
      await releaseHold(tierId, payment.userId);
      return false;
    }
  }

  /**
   * Reverse the denormalized analytics counters for a refund.
   *
   * The organizer dashboard (GET /v1/organizer/analytics) aggregates
   * Event.ticketsSold / Event.grossRevenue, so every refund path must
   * decrement them inside the same transaction as the ticket void, otherwise
   * the dashboard overstates revenue and sell-through forever. The tier seat
   * is also returned to inventory so it can be resold.
   *
   * `refundAmount` is in the payment's currency — pass the amount actually
   * refunded (the refund schema allows partial Stripe refunds).
   */
  private async reverseRevenueCounters(
    tx: Prisma.TransactionClient,
    args: { eventId: string; tierId?: string | null; ticketCount: number; refundAmount: number },
  ): Promise<void> {
    if (args.ticketCount <= 0) return;
    await tx.event.update({
      where: { id: args.eventId },
      data: {
        ticketsSold: { decrement: args.ticketCount },
        grossRevenue: { decrement: args.refundAmount },
      },
    });
    if (args.tierId) {
      await tx.ticketTier.update({
        where: { id: args.tierId },
        data: { ticketsSold: { decrement: args.ticketCount } },
      });
    }
  }

  /**
   * POST /v1/payments/:transactionId/refund (STAFF/ADMIN)
   *
   * Refunds a COMPLETED payment. Stripe refunds are executed through the Stripe
   * API; PayPal/MTN have no automated refund here, so the operator must first
   * reverse the capture at the PSP and pass `providerRefunded: true`. The ticket
   * is voided (REFUNDED) so it can never be scanned at a gate.
   */
  async refundPayment(req: Request, res: Response): Promise<void> {
    try {
      const transactionId = String(req.params.transactionId || '');
      const data = (req as any).validatedBody || refundSchema.parse(req.body);
      const refundedByUserId = req.user?.sub;

      const payment = await prisma.payment.findUnique({ where: { transactionId } });
      if (!payment) {
        res.status(404).json({ error: 'Payment not found' });
        return;
      }
      if (payment.status === PaymentStatus.REFUNDED) {
        res.status(409).json({ error: 'Payment is already refunded' });
        return;
      }
      if (payment.status === PaymentStatus.DISPUTED) {
        res.status(409).json({ error: 'Payment is under dispute; resolve the dispute before refunding' });
        return;
      }
      if (payment.status !== PaymentStatus.COMPLETED) {
        res.status(409).json({ error: 'Only completed payments can be refunded' });
        return;
      }

      let providerRefundId: string | undefined;
      if (payment.provider === 'stripe') {
        if (!payment.gatewayReference || !cardGateway.isConfigured) {
          res.status(502).json({ error: 'Stripe refund is not configured' });
          return;
        }
        try {
          const refund = await cardGateway.refundPaymentIntent(
            payment.gatewayReference,
            data.amount !== undefined ? data.amount : Number(payment.amount),
            payment.currency,
          );
          providerRefundId = refund.refundId;
        } catch (err: any) {
          logger.error({ err: err?.message, transactionId }, 'Stripe refund failed');
          res.status(502).json({ error: 'Stripe refund failed: ' + (err?.message || 'unknown error') });
          return;
        }
      } else if (payment.provider === 'paypal' || payment.provider === 'mtn_momo') {
        // No automated refund API for these rails yet. Require the operator to
        // confirm the reversal happened at the PSP first — never mark REFUNDED
        // for money that was not actually returned.
        if (!data.providerRefunded) {
          res.status(400).json({
            error: 'Refund this payment at the provider first, then retry with providerRefunded: true',
          });
          return;
        }
      }

      const refundAmount = data.amount ?? Number(payment.amount);

      await prisma.$transaction(async (tx) => {
        await tx.payment.update({
          where: { transactionId },
          data: {
            status: PaymentStatus.REFUNDED,
            refundedAmount: refundAmount,
            refundedAt: new Date(),
            refundReason: data.reason,
            refundedByUserId: refundedByUserId || null,
            gatewayResponse: {
              ...(payment.gatewayResponse as object | undefined),
              providerRefundId,
              providerRefundedFlag: data.providerRefunded || false,
              refundedByUserId,
            },
          },
        });
        // Void the ticket so a refunded pass can never be scanned at a gate,
        // and reverse the denormalized analytics counters (grossRevenue /
        // ticketsSold) + tier inventory so organizer analytics stays accurate
        // and the seat becomes resellable.
        const voided = await tx.ticket.updateMany({
          where: { transactionId },
          data: { status: 'REFUNDED' },
        });
        await this.reverseRevenueCounters(tx, {
          eventId: payment.eventId,
          tierId: payment.tierId,
          ticketCount: voided.count,
          refundAmount,
        });
      });

      logger.info(
        { transactionId, refundedByUserId, refundAmount: refundAmount, providerRefundId },
        'AUDIT: payment refunded'
      );
      res.status(200).json({ success: true, transactionId, status: 'REFUNDED', refundedAmount: refundAmount });
    } catch (error: any) {
      logger.error({ err: error, transactionId: req.params.transactionId }, 'Refund failed');
      res.status(500).json({ error: error?.message || 'Refund failed' });
    }
  }

  private mapProvider(method: string): string {
    const map: Record<string, string> = {
      'CREDIT_CARD': 'stripe',
      'PAYPAL': 'paypal',
      'MTN_MOMO': 'mtn_momo',
    };
    return map[method] || method;
  }
}

// Delegated to the shared ticketSecurity service so issuance and gate-scan
// verification can never drift apart (single source of truth for the format).
function generateTicketSignature(payload: { ticketId: string; userId: string; eventId: string; tierId: string }, secretSeed: string) {
  return sharedGenerateTicketSignature(payload, secretSeed);
}

// Lazy ticket queue initialization
let ticketGenerationQueue: Queue | null = null;
function getTicketQueue(): Queue {
  if (!ticketGenerationQueue) {
    ticketGenerationQueue = new Queue('drexdel-ticket-generation', {
      connection: getRedisConnection(),
    });
  }
  return ticketGenerationQueue;
}

export const paymentController = new PaymentController();
