/**
 * C3 — Admin CS console (refunds / disputes / content moderation / user bans).
 *
 * The primitives already existed in isolation: refunds
 * (POST /v1/payments/:transactionId/refund), dispute INGESTION
 * (charge.dispute.created → Payment.status = DISPUTED), account LOCKING
 * (isAccountLocked — enforced by requireAuth/login/refresh), and report WRITE
 * paths (POST /v1/posts/:id/report, POST /v1/users/:id/report). What never
 * existed was the OPERATOR side: no way to *find* a payment to refund, no way
 * to *act* on a reported post or user, and no endpoint toggling the lock.
 * This module is that missing read/act surface.
 *
 * Every route below is guarded by requireRole('ADMIN') at the router (app.ts).
 * Reports carry a resolution audit (resolvedAt/resolution/resolutionNote/
 * resolvedByUserId) so the queue splits into open vs history and every action
 * stays attributable.
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db';
import { getRedisClient } from '../config/redis';
import { logger } from '../config/logger';
import { revokeRefreshToken } from './authController';

/** Mirrors Prisma's PaymentStatus enum (validated without a DB round-trip). */
const PAYMENT_STATUSES = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'REFUNDED', 'DISPUTED'] as const;
/** Queue split for report lists. Default is 'open' — a queue shows work to do. */
const REPORT_STATUSES = ['open', 'resolved', 'all'] as const;

export const moderatePostSchema = z.object({
  decision: z.enum(['remove', 'dismiss']),
  reason: z.string().trim().min(3).max(500).optional(),
});

export const banUserSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

/**
 * Admin payment projection — EXPLICIT allow-list.
 * Deliberately excluded: `webhookPayload` (full provider callback — huge and
 * may carry PII), `gatewayResponse` (raw provider body) and `idempotencyKey`
 * (client retry secret). CS needs money/status/audit fields, not raw payloads.
 */
const PAYMENT_ADMIN_SELECT = {
  id: true, transactionId: true, eventId: true, userId: true,
  amount: true, currency: true, paymentMethod: true, provider: true, tierId: true,
  customerPhone: true, customerEmail: true, gatewayReference: true,
  status: true, errorMessage: true,
  refundedAmount: true, refundedAt: true, refundedByUserId: true, refundReason: true,
  disputeReason: true, disputedAt: true, webhookReceivedAt: true,
  createdAt: true, updatedAt: true,
  user: { select: { id: true, name: true, username: true, email: true, isAccountLocked: true } },
  event: { select: { id: true, title: true, date: true } },
};

const pageParams = (q: any): { page: number; limit: number; skip: number } => {
  const page = Math.max(1, parseInt(String(q.page || '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(q.limit || '20'), 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};

const paginationOf = (page: number, limit: number, total: number, returned: number) => ({
  page, limit, total, totalPages: Math.ceil(total / limit),
  hasMore: (page - 1) * limit + returned < total,
});

/** 'open' | 'resolved' | 'all' → Prisma filter fragment (or 400 + null). */
function reportStatusWhere(raw: unknown, res: Response): { where: any } | null {
  const status = String(raw || 'open').toLowerCase();
  if (!(REPORT_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: 'Invalid status. Allowed: open, resolved, all' });
    return null;
  }
  if (status === 'open') return { where: { resolvedAt: null } };
  if (status === 'resolved') return { where: { resolvedAt: { not: null } } };
  return { where: {} };
}

export class AdminController {
  /**
   * GET /v1/admin/payments — payment lookup for CS (refund/dispute work).
   * `?status=DISPUTED` is the chargeback queue; filters combine with AND.
   */
  async listPayments(req: Request, res: Response): Promise<void> {
    try {
      const { page, limit, skip } = pageParams(req.query);
      const where: any = {};
      if (req.query.status) {
        const status = String(req.query.status).toUpperCase();
        if (!(PAYMENT_STATUSES as readonly string[]).includes(status)) {
          res.status(400).json({ error: 'Invalid status. Allowed: ' + PAYMENT_STATUSES.join(', ') });
          return;
        }
        where.status = status;
      }
      if (req.query.userId) where.userId = String(req.query.userId);
      if (req.query.transactionId) where.transactionId = String(req.query.transactionId);
      const [payments, total] = await Promise.all([
        prisma.payment.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit, select: PAYMENT_ADMIN_SELECT as any }),
        prisma.payment.count({ where }),
      ]);
      res.status(200).json({ success: true, data: payments, pagination: paginationOf(page, limit, total, payments.length) });
    } catch (err) {
      logger.error({ err, path: req.path }, 'Admin list payments error');
      res.status(500).json({ error: 'Failed to load payments' });
    }
  }

  /**
   * POST /v1/admin/posts/:postId/moderate — act on a reported post.
   *  - remove:  soft-delete (feed + GET already hide soft-deleted rows) — the
   *             author-only deletePost route is bypassed BY DESIGN here.
   *  - dismiss: keep the post, just clear the isReported flag.
   * Either way every OPEN report on the post is resolved with who/what/when,
   * so the queue never re-serves a decided item.
   */
  async moderatePost(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user!.sub;
      const postId = String(req.params.postId);
      const body = (req as any).validatedBody || moderatePostSchema.parse(req.body);
      const post = await prisma.post.findUnique({ where: { id: postId } });
      if (!post) {
        res.status(404).json({ error: 'Post not found' });
        return;
      }
      const now = new Date();
      const resolution = body.decision === 'remove' ? 'removed' : 'dismissed';
      const alreadyRemoved = !!post.isSoftDeleted;
      await prisma.$transaction(async (tx: any) => {
        if (body.decision === 'remove') {
          // Preserve the original deletedAt if a re-remove arrives — the audit
          // should reflect when the content first went down, not the retry.
          await tx.post.update({
            where: { id: postId },
            data: {
              ...(alreadyRemoved ? {} : { isSoftDeleted: true, deletedAt: now, deletedBy: actor }),
              isReported: false,
            },
          });
        } else if (post.isReported) {
          await tx.post.update({ where: { id: postId }, data: { isReported: false } });
        }
        await tx.postReport.updateMany({
          where: { postId, resolvedAt: null },
          data: { resolvedAt: now, resolution, resolutionNote: body.reason || null, resolvedByUserId: actor },
        });
      });
      logger.info({ postId, decision: body.decision, actor }, 'Admin post moderation decision');
      res.status(200).json({
        success: true,
        data: { postId, decision: body.decision, resolution, resolvedAt: now, alreadyRemoved },
      });
    } catch (err) {
      logger.error({ err, path: req.path }, 'Admin moderate post error');
      res.status(500).json({ error: 'Failed to moderate post' });
    }
  }

  /**
   * GET /v1/admin/users/reports — user-report queue (default: open).
   * Embeds reporter AND target (with ban state) so CS can decide without
   * extra round-trips. `POST /v1/users/:id/report` has persisted rows since
   * day one; nothing read them until this endpoint existed.
   */
  async listUserReports(req: Request, res: Response): Promise<void> {
    try {
      const { page, limit, skip } = pageParams(req.query);
      const filter = reportStatusWhere(req.query.status, res);
      if (!filter) return;
      const where: any = { ...filter.where };
      if (req.query.targetId) where.targetId = String(req.query.targetId);
      const [reports, total] = await Promise.all([
        prisma.userReport.findMany({
          where, orderBy: { createdAt: 'asc' }, skip, take: limit,
          select: {
            id: true, userId: true, targetId: true, reason: true, details: true, createdAt: true,
            resolvedAt: true, resolution: true, resolutionNote: true, resolvedByUserId: true,
            user: { select: { id: true, name: true, username: true, avatarUrl: true, isVerified: true } },
            target: { select: { id: true, name: true, username: true, avatarUrl: true, isVerified: true, role: true, isAccountLocked: true, bannedAt: true, bannedReason: true } },
          },
        }),
        prisma.userReport.count({ where }),
      ]);
      res.status(200).json({ success: true, data: reports, pagination: paginationOf(page, limit, total, reports.length) });
    } catch (err) {
      logger.error({ err, path: req.path }, 'Admin list user reports error');
      res.status(500).json({ error: 'Failed to load user reports' });
    }
  }

  /**
   * POST /v1/admin/users/:userId/ban — lock an account + kill every session.
   *
   * Locking is the EXISTING enforcement primitive (requireAuth → 401, login →
   * 403, refresh → 401); this endpoint only toggles it, and reuses account
   * deletion's session-kill (tokenVersion++ kills outstanding JWTs, refresh
   * revoked, cached session purged) so a banned user cannot ride out a 24h
   * token. Deliberately does NOT anonymize: bans are reversible, deletion is
   * not. Open reports against the target resolve as 'banned' so the queue
   * reflects the action taken.
   */
  async banUser(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user!.sub;
      const userId = String(req.params.userId);
      const body = (req as any).validatedBody || banUserSchema.parse(req.body);
      if (userId === actor) {
        res.status(400).json({ error: 'You cannot ban your own account.' });
        return;
      }
      const target = await prisma.user.findUnique({ where: { id: userId } });
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      // A GDPR-deleted row is anonymized (passwordHash='DELETED') and locked
      // forever — banning it would imply it is still a live account.
      if (target.passwordHash === 'DELETED') {
        res.status(409).json({ error: 'This account was deleted and cannot be banned.' });
        return;
      }
      if (target.isAccountLocked && target.bannedAt) {
        res.status(409).json({ error: 'Account is already banned.' });
        return;
      }
      const now = new Date();
      await prisma.user.update({
        where: { id: userId },
        data: {
          isAccountLocked: true,
          bannedAt: now,
          bannedReason: body.reason,
          bannedByUserId: actor,
          tokenVersion: { increment: 1 },
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });
      await revokeRefreshToken(userId);
      const redis = await getRedisClient();
      if (redis) await redis.del('session:' + userId);
      await prisma.userReport.updateMany({
        where: { targetId: userId, resolvedAt: null },
        data: { resolvedAt: now, resolution: 'banned', resolutionNote: body.reason, resolvedByUserId: actor },
      });
      logger.info({ userId, actor }, 'Admin banned user');
      res.status(200).json({ success: true, data: { id: userId, isAccountLocked: true, bannedAt: now, bannedReason: body.reason } });
    } catch (err) {
      logger.error({ err, path: req.path }, 'Admin ban user error');
      res.status(500).json({ error: 'Failed to ban user' });
    }
  }

  /**
   * DELETE /v1/admin/users/:userId/ban — lift an admin ban.
   * Refuses deleted rows (unbanning must never resurrect a GDPR-erased
   * account) and reports nothing-to-do as 409 so the console is explicit.
   * tokenVersion is NOT bumped on lift: the ban already killed pre-ban
   * sessions, and the user signs in fresh afterwards anyway. Reports resolved
   * at ban time stay resolved — the action DID happen, and the audit should
   * keep saying so.
   */
  async unbanUser(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user!.sub;
      const userId = String(req.params.userId);
      const target = await prisma.user.findUnique({ where: { id: userId } });
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      if (target.passwordHash === 'DELETED') {
        res.status(409).json({ error: 'This account was deleted and cannot be restored.' });
        return;
      }
      if (!target.isAccountLocked && !target.bannedAt) {
        res.status(409).json({ error: 'Account is not banned.' });
        return;
      }
      const now = new Date();
      await prisma.user.update({
        where: { id: userId },
        data: {
          isAccountLocked: false,
          bannedAt: null,
          bannedReason: null,
          bannedByUserId: null,
          lockedUntil: null,
          failedLoginAttempts: 0,
        },
      });
      logger.info({ userId, actor }, 'Admin lifted user ban');
      res.status(200).json({ success: true, data: { id: userId, isAccountLocked: false, unbannedAt: now } });
    } catch (err) {
      logger.error({ err, path: req.path }, 'Admin unban user error');
      res.status(500).json({ error: 'Failed to unban user' });
    }
  }
}

export const adminController = new AdminController();
