import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../config/db';
import { logger } from '../config/logger';
import { getBlockPairStatus } from '../services/blockGuard';

/**
 * PROJECT DREXDEL - EVENT-BACKED SOCIAL GRAPH CONTROLLER
 * FILE: src/controllers/socialController.ts
 *
 * Implements the "Event-Backed Social Graph" differentiator: @username
 * identity, Instagram-style follows, and relationships that carry real
 * provenance (mutual events + mutual friends) derived from ticket-verified
 * attendance (UserAttendedEvent) and accepted follows.
 */

export const updateMeSchema = z.object({
  username: z.string().trim().min(2).max(30).regex(/^[a-zA-Z0-9_.]+$/).optional(),
  bio: z.string().trim().max(300).optional(),
  avatarUrl: z.string().trim().url().max(1000).optional(),
});

export const searchUsersSchema = z.object({
  query: z.string().trim().min(1).max(50),
  limit: z.coerce.number().int().positive().max(50).optional(),
});

export const reportUserSchema = z.object({
  reason: z.enum(['SPAM', 'HARMFUL', 'IMPERSONATION', 'COPYRIGHT', 'OTHER']),
  details: z.string().trim().max(500).optional(),
});

/** Expo push token registered from the device after login. */
export const registerPushTokenSchema = z.object({
  token: z.string().trim().min(8).max(256),
});

class SocialController {
  private async getBlockPairStatus(a: string, b: string) {
    return getBlockPairStatus(a, b);
  }

  private safeProfile(user: any, extra: Record<string, unknown> = {}) {
    return {
      id: user.id,
      name: user.name,
      username: user.username || null,
      avatarUrl: user.avatarUrl || null,
      bio: user.bio || null,
      role: user.role,
      isVerified: user.isVerified ?? false,
      // Contact-channel verification (M6): durable timestamps on User —
      // surfaced as booleans so clients can badge verified email/phone.
      emailVerified: !!user.emailVerifiedAt,
      phoneVerified: !!user.phoneVerifiedAt,
      ...extra,
    };
  }

  /**
   * POST /v1/me/push-token — store the device's Expo push token so the
   * backend can deliver ticket/DM/presence pushes to this user.
   */
  async registerPushToken(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || registerPushTokenSchema.parse(req.body);
      await prisma.user.update({
        where: { id: req.user!.sub },
        data: { devicePushToken: data.token },
      });
      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Push token registration failed');
      res.status(500).json({ error: 'Failed to register push token' });
    }
  }

  /**
   * GET /v1/users/me — the authenticated user's OWN profile. Unlike the
   * public profile, this includes private fields (email) and the durable
   * contact-verification state. Powers cold-start session restoration on
   * the mobile client and any "my account" surface.
   */
  async getMe(req: Request, res: Response): Promise<void> {
    try {
      const user = await prisma.user.findUnique({ where: { id: req.user!.sub } });
      if (!user) {
        res.status(404).json({ success: false, error: 'User not found' });
        return;
      }
      res.status(200).json({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username || null,
          role: user.role,
          avatarUrl: user.avatarUrl || null,
          bio: user.bio || null,
          emailVerified: !!user.emailVerifiedAt,
          phoneVerified: !!user.phoneVerifiedAt,
        },
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Get me error');
      res.status(500).json({ success: false, error: 'Failed to load profile' });
    }
  }

  /** GET /v1/users/:identifier - public profile by @username or id. */
  async getPublicProfile(req: Request, res: Response): Promise<void> {    try {
      const identifier = String(req.params.identifier || '');
      const viewerId = req.user!.sub;

      const user = identifier.startsWith('@')
        ? await prisma.user.findUnique({ where: { username: identifier.slice(1) } })
        : await prisma.user.findUnique({ where: { id: identifier } });

      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      // A block hides the profile in both directions. Returning the profile
      // anyway would let someone continue to monitor the person who blocked
      // them, which is the abuse case blocking exists to stop.
      if (viewerId !== user.id) {
        const blockStatus = await this.getBlockPairStatus(viewerId, user.id);
        if (blockStatus !== 'none') {
          res.status(404).json({ error: 'User not found' });
          return;
        }
      }

      const [followerCount, followingCount] = await Promise.all([
        prisma.userFollow.count({ where: { followeeId: user.id, status: 'ACCEPTED' } }),
        prisma.userFollow.count({ where: { followerId: user.id, status: 'ACCEPTED' } }),
      ]);

      const rel = await prisma.userFollow.findFirst({
        where: { followerId: viewerId, followeeId: user.id },
      });

      const sharedEvents = await prisma.userAttendedEvent.findMany({
        where: { userId: viewerId },
        select: { eventId: true },
      });
      const sharedEventIds = sharedEvents.map((e) => e.eventId);

      const mutualEvents = await prisma.userAttendedEvent.count({
        where: {
          eventId: { in: sharedEventIds },
          userId: user.id,
        },
      });

      const profile = this.safeProfile(user, {
        followerCount,
        followingCount,
        relationship: {
          isSelf: viewerId === user.id,
          status: rel?.status ?? null,
          isFollowing: !!rel && rel.status === 'ACCEPTED',
        },
        mutualEvents,
      });

      res.status(200).json({ success: true, profile });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Profile error');
      res.status(500).json({ error: 'Failed to load profile' });
    }
  }

  /** PATCH /v1/users/me - update own @username / bio / avatar. */
  async updateMe(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const data = (req as any).validatedBody || updateMeSchema.parse(req.body);

      const updated = await prisma.user.update({
        where: { id: userId },
        data: {
          ...(data.username !== undefined ? { username: data.username } : {}),
          ...(data.bio !== undefined ? { bio: data.bio } : {}),
          ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
        },
      });

      res.status(200).json({ success: true, profile: this.safeProfile(updated) });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        res.status(409).json({ success: false, message: 'That @username is already taken.' });
        return;
      }
      logger.error({ err: error, path: req.path }, 'Update profile error');
      res.status(500).json({ error: 'Failed to update profile' });
    }
  }

  /** POST /v1/users/:id/follow - follow (or request to follow) a user. */
  async followUser(req: Request, res: Response): Promise<void> {
    try {
      const followerId = req.user!.sub;
      const followeeId = String(req.params.id || '');

      if (followerId === followeeId) {
        res.status(400).json({ error: 'You cannot follow yourself.' });
        return;
      }

      const target = await prisma.user.findUnique({ where: { id: followeeId } });
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      const existing = await prisma.userFollow.findUnique({
        where: { followerId_followeeId: { followerId, followeeId } },
      });

      // A block in EITHER direction forbids the follow. Previously only
      // `existing` (the viewer's own row) was inspected, so a user who had been
      // blocked could still follow their blocker back.
      const blockStatus = await this.getBlockPairStatus(followerId, followeeId);
      if (blockStatus !== 'none') {
        res.status(403).json({ error: 'Unable to follow this user.' });
        return;
      }

      // All accounts are open-follow for v1 (ACCEPTED). A private-account
      // (REQUESTED) flow can be layered on when an account-privacy flag exists.
      if (existing) {
        const updated = await prisma.userFollow.update({
          where: { id: existing.id },
          data: { status: 'ACCEPTED' },
        });
        res.status(200).json({ success: true, status: updated.status });
        return;
      }

      const created = await prisma.userFollow.create({
        data: { followerId, followeeId, status: 'ACCEPTED' },
      });
      res.status(201).json({ success: true, status: created.status });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Follow user error');
      res.status(500).json({ error: 'Failed to follow user' });
    }
  }

  /** DELETE /v1/users/:id/follow - unfollow a user. */
  async unfollowUser(req: Request, res: Response): Promise<void> {
    try {
      const followerId = req.user!.sub;
      const followeeId = String(req.params.id || '');

      const existing = await prisma.userFollow.findUnique({
        where: { followerId_followeeId: { followerId, followeeId } },
      });

      // A BLOCKED row is a block, not a follow. Deleting it here would let the
      // blocked user lift the block placed on them by calling "unfollow", so it
      // is only cleared through DELETE /v1/users/:id/block.
      if (existing && existing.status === 'BLOCKED') {
        res.status(403).json({ error: 'Unable to modify this relationship.' });
        return;
      }

      if (existing) {
        await prisma.userFollow.delete({ where: { id: existing.id } });
      }

      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Unfollow user error');
      res.status(500).json({ error: 'Failed to unfollow user' });
    }
  }

  /** GET /v1/users/:id/relationship - event-backed relationship summary. */
  async getRelationship(req: Request, res: Response): Promise<void> {
    try {
      const viewerId = req.user!.sub;
      const otherId = String(req.params.id || '');

      // Don't reveal mutual-attendance or mutual-friend data across a block in
      // either direction — that is exactly the "who do they know" signal a
      // blocked party must not be able to read.
      if (viewerId !== otherId) {
        const blockStatus = await this.getBlockPairStatus(viewerId, otherId);
        if (blockStatus !== 'none') {
          res.status(200).json({
            success: true,
            relationship: {
              status: null,
              isFollowing: false,
              isFollowedBy: false,
              isBlocked: true,
              mutualEvents: 0,
              mutualFriends: 0,
              sharedEventNames: [],
            },
          });
          return;
        }
      }

      const [viewerEvents, otherEvents, followRel, inbound] = await Promise.all([
        prisma.userAttendedEvent.findMany({ where: { userId: viewerId }, select: { eventId: true } }),
        prisma.userAttendedEvent.findMany({ where: { userId: otherId }, select: { eventId: true } }),
        prisma.userFollow.findUnique({ where: { followerId_followeeId: { followerId: viewerId, followeeId: otherId } } }),
        prisma.userFollow.findUnique({ where: { followerId_followeeId: { followerId: otherId, followeeId: viewerId } } }),
      ]);

      const viewerEventIds = new Set(viewerEvents.map((e) => e.eventId));
      const shared = otherEvents.filter((e) => viewerEventIds.has(e.eventId));
      const sharedEventIds = shared.map((e) => e.eventId);
      const sharedEventTitles = sharedEventIds.length
        ? await prisma.event.findMany({ where: { id: { in: sharedEventIds } }, select: { title: true } })
        : [];
      const sharedEventNames = sharedEventTitles.map((e) => e.title);

      // Mutual friends = accepted follows shared by both users.
      const myFollowing = await prisma.userFollow.findMany({
        where: { followerId: viewerId, status: 'ACCEPTED' },
        select: { followeeId: true },
      });
      const myFollowingIds = new Set(myFollowing.map((f) => f.followeeId));
      const theirFollowers = await prisma.userFollow.count({
        where: { followeeId: otherId, status: 'ACCEPTED', followerId: { in: Array.from(myFollowingIds) } },
      });

      res.status(200).json({
        success: true,
        relationship: {
          status: followRel?.status ?? null,
          isFollowing: !!followRel && followRel.status === 'ACCEPTED',
          isFollowedBy: !!inbound,
          mutualEvents: shared.length,
          mutualFriends: theirFollowers,
          sharedEventNames: sharedEventNames.slice(0, 5),
        },
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Relationship error');
      res.status(500).json({ error: 'Failed to load relationship' });
    }
  }

  /** GET /v1/users/search?q=query - search users by name or username. */
  async searchUsers(req: Request, res: Response): Promise<void> {
    try {
      const viewerId = req.user!.sub;
      const query = String((req.query as any).query || '').trim();
      const limit = Math.min(parseInt(String((req.query as any).limit || '20'), 10) || 20, 50);

      if (query.length < 1) {
        res.status(400).json({ error: 'Search query must be at least 1 character.' });
        return;
      }

      const isUsername = query.startsWith('@');
      const searchTerm = isUsername ? query.slice(1) : query;

      const where: any = {
        AND: [
          { id: { not: viewerId } },
          {
            OR: [
              { name: { contains: searchTerm, mode: 'insensitive' } },
              { username: { contains: searchTerm, mode: 'insensitive' } },
            ],
          },
        ],
      };

      const users = await prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          username: true,
          avatarUrl: true,
          isVerified: true,
        },
        take: limit,
      });

      // Fetch every relationship with a single grouped query rather than one
      // lookup per result (N+1). Blocking is directional, so we need both the
      // viewer's outbound rows AND rows where the viewer has been blocked.
      const ids = users.map((u) => u.id);
      const relRows = ids.length
        ? await prisma.userFollow.findMany({
            where: {
              OR: [
                { followerId: viewerId, followeeId: { in: ids } },
                { followerId: { in: ids }, followeeId: viewerId },
              ],
            },
            select: { followerId: true, followeeId: true, status: true },
          })
        : [];

      const relByTarget = new Map<string, { isFollowing: boolean; isBlocked: boolean }>();
      for (const row of relRows) {
        const key = row.followerId === viewerId ? row.followeeId : row.followerId;
        const current = relByTarget.get(key) || { isFollowing: false, isBlocked: false };
        if (row.followerId === viewerId) {
          current.isFollowing = row.status === 'ACCEPTED';
          current.isBlocked = row.status === 'BLOCKED';
        } else {
          // Someone else blocked the viewer — that also hides the result.
          if (row.status === 'BLOCKED') current.isBlocked = true;
        }
        relByTarget.set(key, current);
      }

      // Never surface a user who blocked the viewer, in either direction.
      const results = users
        .filter((u) => !relByTarget.get(u.id)?.isBlocked)
        .map((u) => ({
          ...u,
          relationship: relByTarget.get(u.id) || { isFollowing: false, isBlocked: false },
        }));

      res.status(200).json({ success: true, users: results });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Search users error');
      res.status(500).json({ error: 'Failed to search users' });
    }
  }

  /** GET /v1/users/me/suggestions - ranked by shared events + mutual friends. */
  async getSuggestions(req: Request, res: Response): Promise<void> {
    try {
      const viewerId = req.user!.sub;
      const limit = Math.min(parseInt(String(req.query.limit || '20'), 10) || 20, 50);

      const myFollows = await prisma.userFollow.findMany({
        where: { followerId: viewerId },
        select: { followeeId: true, status: true },
      });
      const blockedOrFollowing = new Set(
        myFollows.filter((f) => f.status === 'ACCEPTED' || f.status === 'BLOCKED').map((f) => f.followeeId),
      );

      // Users who blocked the VIEWER must also be excluded. Previously only the
      // viewer's own outbound rows were considered, so a harasser who blocked
      // the victim would still be suggested back to them.
      const inboundBlocks = await prisma.userFollow.findMany({
        where: { followerId: { not: viewerId }, followeeId: viewerId, status: 'BLOCKED' },
        select: { followerId: true },
      });
      for (const b of inboundBlocks) blockedOrFollowing.add(b.followerId);

      const attendees = await prisma.userAttendedEvent.findMany({
        where: { userId: viewerId },
        select: { eventId: true },
      });
      const myEventIds = attendees.map((a) => a.eventId);

      const coAttendees = await prisma.userAttendedEvent.findMany({
        where: { eventId: { in: myEventIds } },
        include: { user: { select: { id: true, name: true, username: true, avatarUrl: true, isVerified: true } } },
      });

      const suggestions = new Map<string, { user: any; sharedEvents: Set<string> }>();
      for (const ca of coAttendees) {
        if (ca.userId === viewerId || blockedOrFollowing.has(ca.userId)) continue;
        const entry = suggestions.get(ca.userId) || { user: ca.user, sharedEvents: new Set<string>() };
        entry.sharedEvents.add(ca.eventId);
        suggestions.set(ca.userId, entry);
      }

      const ranked = Array.from(suggestions.values())
        .sort((a, b) => b.sharedEvents.size - a.sharedEvents.size)
        .slice(0, limit)
        .map((s) => ({ ...s.user, sharedEvents: s.sharedEvents.size }));

      res.status(200).json({ success: true, suggestions: ranked });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Suggestions error');
      res.status(500).json({ error: 'Failed to load suggestions' });
    }
  }

  /** POST /v1/users/:id/block - block a user. */
  async blockUser(req: Request, res: Response): Promise<void> {
    try {
      const blockerId = req.user!.sub;
      const targetId = String(req.params.id || '');

      if (blockerId === targetId) {
        res.status(400).json({ error: 'You cannot block yourself.' });
        return;
      }

      const target = await prisma.user.findUnique({ where: { id: targetId } });
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      const existing = await prisma.userFollow.findFirst({
        where: { followerId: blockerId, followeeId: targetId },
      });

      // Blocking must also tear down the REVERSE follow. Otherwise the blocked
      // user keeps showing up in the blocker's followers list, and the blocker
      // still counts as "following" someone they blocked. Both rows are written
      // in one transaction so a failure can't leave a half-applied block.
      const reverse = await prisma.userFollow.findUnique({
        where: { followerId_followeeId: { followerId: targetId, followeeId: blockerId } },
      });

      await prisma.$transaction(async (tx) => {
        if (existing) {
          if (existing.status === 'BLOCKED') return; // already blocked
          await tx.userFollow.update({
            where: { id: existing.id },
            data: { status: 'BLOCKED' },
          });
        } else {
          await tx.userFollow.create({
            data: { followerId: blockerId, followeeId: targetId, status: 'BLOCKED' },
          });
        }
        if (reverse) {
          await tx.userFollow.delete({ where: { id: reverse.id } });
        }
      });

      res.status(201).json({ success: true, status: 'BLOCKED' });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Block user error');
      res.status(500).json({ error: 'Failed to block user' });
    }
  }

  /** DELETE /v1/users/:id/block - unblock a user. */
  async unblockUser(req: Request, res: Response): Promise<void> {
    try {
      const unblockerId = req.user!.sub;
      const targetId = String(req.params.id || '');

      const existing = await prisma.userFollow.findFirst({
        where: { followerId: unblockerId, followeeId: targetId, status: 'BLOCKED' },
      });

      if (!existing) {
        res.status(404).json({ error: 'No active block found.' });
        return;
      }

      await prisma.userFollow.delete({ where: { id: existing.id } });
      res.status(200).json({ success: true });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Unblock user error');
      res.status(500).json({ error: 'Failed to unblock user' });
    }
  }

  /** POST /v1/users/:id/report - report a user. */
  async reportUser(req: Request, res: Response): Promise<void> {
    try {
      const reporterId = req.user!.sub;
      const targetId = String(req.params.id || '');
      const body = (req as any).validatedBody || reportUserSchema.parse(req.body);

      if (reporterId === targetId) {
        res.status(400).json({ error: 'You cannot report yourself.' });
        return;
      }

      const target = await prisma.user.findUnique({ where: { id: targetId } });
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      const existing = await prisma.userReport.findFirst({
        where: { userId: reporterId, targetId, reason: body.reason },
      });

      if (existing) {
        res.status(200).json({ success: true, data: { reported: true, id: existing.id } });
        return;
      }

      const report = await prisma.userReport.create({
        data: {
          userId: reporterId,
          targetId,
          reason: body.reason,
          details: body.details || null,
        },
      });

      res.status(201).json({ success: true, data: { id: report.id, reported: true } });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Report user error');
      res.status(500).json({ error: 'Failed to report user' });
    }
  }

  /** GET /v1/users/:id/followers - list followers of a user. */
  async getFollowers(req: Request, res: Response): Promise<void> {
    try {
      const targetId = String(req.params.id || '');
      const viewerId = req.user!.sub;
      const limit = Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 100);
      const cursor = String(req.query.cursor || '');

      const where: any = { followeeId: targetId, status: 'ACCEPTED' };
      if (cursor) {
        where.id = { lt: cursor };
      }

      // Hide anyone who blocked the viewer — their follow of the target would
      // otherwise keep this user visible in lists the viewer is entitled to see.
      const hidden = await prisma.userFollow.findMany({
        where: { followeeId: viewerId, status: 'BLOCKED' },
        select: { followerId: true },
      });
      const blockedBy = new Set(hidden.map((h) => h.followerId));
      if (blockedBy.size) {
        where.followerId = { notIn: Array.from(blockedBy) };
      }

      const follows = await prisma.userFollow.findMany({
        where,
        include: { follower: { select: { id: true, name: true, username: true, avatarUrl: true, isVerified: true } } },
        take: limit + 1,
        orderBy: { id: 'desc' },
      });

      // nextCursor must be the last item RETURNED, not the extra probe row,
      // otherwise the caller re-fetches a page it already has.
      const hasMore = follows.length > limit;
      const page = hasMore ? follows.slice(0, limit) : follows;
      const nextCursor = hasMore ? page[page.length - 1].id : null;
      const items = page.map((f) => ({
        ...f.follower,
        relationship: f.followerId === viewerId
          ? { isSelf: true, isFollowing: false }
          : undefined,
      }));

      res.status(200).json({ success: true, users: items, nextCursor });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Get followers error');
      res.status(500).json({ error: 'Failed to load followers' });
    }
  }

  /** GET /v1/users/:id/following - list users that a user follows. */
  async getFollowing(req: Request, res: Response): Promise<void> {
    try {
      const targetId = String(req.params.id || '');
      const viewerId = req.user!.sub;
      const limit = Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 100);
      const cursor = String(req.query.cursor || '');

      const where: any = { followerId: targetId, status: 'ACCEPTED' };
      if (cursor) {
        where.id = { lt: cursor };
      }

      // Don't surface accounts that blocked the viewer, nor the viewer themself.
      const hidden = await prisma.userFollow.findMany({
        where: { followeeId: viewerId, status: 'BLOCKED' },
        select: { followerId: true },
      });
      const blockedBy = new Set(hidden.map((h) => h.followerId));
      if (blockedBy.size) {
        where.followeeId = { notIn: Array.from(blockedBy) };
      }

      const follows = await prisma.userFollow.findMany({
        where,
        include: { followee: { select: { id: true, name: true, username: true, avatarUrl: true, isVerified: true } } },
        take: limit + 1,
        orderBy: { id: 'desc' },
      });

      // Same cursor fix as getFollowers: use the last RETURNED row.
      const hasMore = follows.length > limit;
      const page = hasMore ? follows.slice(0, limit) : follows;
      const nextCursor = hasMore ? page[page.length - 1].id : null;
      const items = page.map((f) => ({
        ...f.followee,
        relationship: f.followeeId === viewerId
          ? { isSelf: true, isFollowing: false }
          : undefined,
      }));

      res.status(200).json({ success: true, users: items, nextCursor });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'Get following error');
      res.status(500).json({ error: 'Failed to load following' });
    }
  }
}

export const socialController = new SocialController();
