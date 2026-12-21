import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db';
import { logger } from '../config/logger';
import { getRedisClient } from '../config/redis';
import { revokeRefreshToken } from './authController';
import { purgeAllPresenceForUser } from './presenceController';

export const deleteAccountSchema = z.object({
  reason: z.string().max(500).optional(),
});

/**
 * DELETE /v1/me — GDPR Article 17 (Right to Erasure).
 *
 * Permanently removes the user's profile, posts, messages, and personal data.
 * Transaction records are retained in anonymized form as required by law.
 * All active sessions and tokens are revoked immediately.
 */
export async function deleteMyAccount(req: Request, res: Response): Promise<void> {
  const userId = req.user?.sub;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  try {
    // 1. Revoke all active sessions (force logout everywhere) — M8: bump the
    // per-user tokenVersion so every previously issued JWT is rejected at the
    // next requireAuth check (the old blacklist approach could not enumerate
    // tokens). Also revoke the refresh token for silent-renewal attempts.
    logger.info({ userId }, 'Account deletion requested');

    // 2. Anonymize user record (keep for legal compliance, remove PII)
    await prisma.user.update({
      where: { id: userId },
      data: {
        email: `deleted-${userId}@deleted.drexdel`,
        phoneNumber: null,
        name: 'Deleted User',
        username: null,
        bio: null,
        avatarUrl: null,
        passwordHash: 'DELETED',
        devicePushToken: null,
        isAccountLocked: true,
        tokenVersion: { increment: 1 },
      },
    });

    // 2. Sever the session chain so a deleted account cannot be resurrected:
    // refresh token revoked AND cached session cleared. (Access tokens are
    // dead already via the tokenVersion bump above; requireAuth also rejects
    // isAccountLocked as defense in depth.)
    await revokeRefreshToken(userId);
    const redis = await getRedisClient();
    if (redis) {
      await redis.del('session:' + userId);
    }

    // 2.1 Revoke organiser gate authority — staff codes issued by this user
    // must no longer authorise venue scans once the account is gone.
    await prisma.staffCode.deleteMany({ where: { createdById: userId } });

    // 3. Delete posts, messages, comments, likes, shares, follows, conversations
    await prisma.message.deleteMany({ where: { senderId: userId } });
    await prisma.comment.deleteMany({ where: { userId } });
    await prisma.like.deleteMany({ where: { userId } });
    // Share has two directional FKs: given (sharedById) and received (sharedToId).
    await prisma.share.deleteMany({ where: { OR: [{ sharedById: userId }, { sharedToId: userId }] } });
    await prisma.userFollow.deleteMany({ where: { OR: [{ followerId: userId }, { followeeId: userId }] } });
    await prisma.post.deleteMany({ where: { userId } });
    await prisma.conversationMember.deleteMany({ where: { userId } });
    // 2.2 Purge ALL presence state (privacy: a deleted account must not
    // remain visible as "here now" at any event, and its arrival feed dies).
    await purgeAllPresenceForUser(userId);
    await prisma.errorReport.deleteMany({ where: { userId } });
    await prisma.userReport.deleteMany({ where: { OR: [{ userId }, { targetId: userId }] } });
    await prisma.savedPost.deleteMany({ where: { userId } });
    await prisma.postReport.deleteMany({ where: { userId } });
    await prisma.userAttendedEvent.deleteMany({ where: { userId } });

    // 4. Anonymize payment records (keep for tax compliance, remove PII link)
    // Payments are kept but unlinked from the user via anonymization above.

    logger.info({ userId }, 'Account deleted successfully');
    res.status(200).json({
      message: 'Account deleted. Your data will be fully removed within 30 days.',
      deletedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    logger.error({ err, userId }, 'Account deletion failed');
    res.status(500).json({ error: 'Account deletion failed. Please contact support.' });
  }
}
