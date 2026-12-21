import { prisma } from '../config/db';

/**
 * Single source of truth for "is this pair allowed to interact?", shared by the
 * social and posts surfaces.
 *
 * A block is modelled as a UserFollow row (follower=blocker, followee=target,
 * status=BLOCKED), which means a block is *directional*. Every read and write
 * must therefore consider BOTH directions, otherwise the block is trivially
 * bypassed: the blocked party can still reach the blocker because their own
 * (reverse) row is untouched. One query, both directions.
 *
 * `none` means no block exists in either direction.
 */
export async function getBlockPairStatus(a: string, b: string) {
  if (!a || !b || a === b) return 'none' as const;
  const rows = await prisma.userFollow.findMany({
    where: {
      status: 'BLOCKED',
      OR: [
        { followerId: a, followeeId: b },
        { followerId: b, followeeId: a },
      ],
    },
    select: { followerId: true, followeeId: true },
  });
  const aBlocksB = rows.some((r) => r.followerId === a && r.followeeId === b);
  const bBlocksA = rows.some((r) => r.followerId === b && r.followeeId === a);
  if (aBlocksB && bBlocksA) return 'both' as const;
  if (aBlocksB) return 'outbound' as const;
  if (bBlocksA) return 'inbound' as const;
  return 'none' as const;
}

/** Convenience wrapper: true when a block exists in EITHER direction. */
export async function isBlockedEitherWay(a: string, b: string): Promise<boolean> {
  return (await getBlockPairStatus(a, b)) !== 'none';
}

/**
 * Ids that must be excluded from a viewer's surface: everyone who blocked the
 * viewer plus everyone the viewer blocked. One query for the whole set, so
 * callers can filter a whole page of results without an N+1 lookup.
 */
export async function getBlockedUserIdsFor(viewerId: string): Promise<string[]> {
  const rows = await prisma.userFollow.findMany({
    where: {
      status: 'BLOCKED',
      OR: [{ followerId: viewerId }, { followeeId: viewerId }],
    },
    select: { followerId: true, followeeId: true },
  });
  return Array.from(new Set(rows.map((r) => (r.followerId === viewerId ? r.followeeId : r.followerId))));
}