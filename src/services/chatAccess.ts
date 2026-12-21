import { prisma } from '../config/db';

/**
 * PROJECT DREXDEL - CHAT ROOM ACCESS (single source of truth)
 * FILE: src/services/chatAccess.ts
 *
 * Bond-room authorization used to be implemented twice: once in
 * `websocket/chatBroker.ts` (Socket.IO) and once in
 * `controllers/chatController.ts` (REST). The two copies had already drifted:
 * the socket path required the event to be live-eligible (PUBLISHED/COMPLETED)
 * while the REST path only required a BOOKED ticket. That meant a user whose
 * event was CANCELLED could no longer open the socket but could still read the
 * full room history and post messages over REST — the weaker authorization
 * decided the outcome.
 *
 * Both delivery paths now resolve access through this module so they can never
 * diverge again.
 */

/** Room ids are namespaced: "event_{eventId}" for bond rooms. */
export function extractEventId(roomId: string): string | null {
  return typeof roomId === 'string' && roomId.startsWith('event_') ? roomId.slice('event_'.length) : null;
}

/** DM/group room ids are namespaced "dm_{conversationId}" (see chatBroker join_dm). */
export function extractConversationId(roomId: string): string | null {
  return typeof roomId === 'string' && roomId.startsWith('dm_') ? roomId.slice('dm_'.length) : null;
}

/**
 * True when `userId` is an active member of a DM / group conversation room.
 *
 * WebRTC call signaling is offered from inside DM threads, whose room ids are
 * `dm_{conversationId}`. `verifyRoomAccess` only understands `event_*` ids, so
 * it returned false for every DM room and the broker rejected 100% of calls
 * with "Access denied" — the feature could never work. Call signaling must
 * therefore resolve BOTH namespaces (see `verifyCallRoomAccess`).
 */
export async function verifyConversationAccess(
  userId: string,
  conversationId: string
): Promise<boolean> {
  if (!conversationId) return false;
  const member = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    select: { id: true },
  });
  return !!member;
}

/**
 * True when `userId` may read/write the bond room. Requires BOTH:
 *  - a BOOKED ticket for the event, and
 *  - the event itself to be live-eligible (PUBLISHED or COMPLETED).
 *      DRAFT rooms are not discoverable; CANCELLED events must not keep an
 *      active chat running.
 */
export async function verifyRoomAccess(userId: string, roomId: string): Promise<boolean> {
  const eventId = extractEventId(roomId);
  if (!eventId) return false;

  const ticket = await prisma.ticket.findFirst({
    where: { userId, eventId, status: 'BOOKED' as any },
    select: { id: true },
  });
  if (!ticket) return false;

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { status: true },
  });
  if (!event) return false;

  return event.status === 'PUBLISHED' || event.status === 'COMPLETED';
}

/**
 * Authorization for WebRTC call signaling, covering BOTH chat namespaces.
 *
 * Calls are placed from DM threads (`dm_*`) and bond rooms (`event_*`), so a
 * single-namespace check silently denied one of them. Resolving both here
 * keeps every call event (offer/answer/ICE/reject/cancel/end) consistent.
 */
export async function verifyCallRoomAccess(userId: string, roomId: string): Promise<boolean> {
  if (typeof roomId !== 'string' || !roomId) return false;

  const conversationId = extractConversationId(roomId);
  if (conversationId) {
    return verifyConversationAccess(userId, conversationId);
  }

  // Bond rooms: fall through to the event/ticket rules.
  return verifyRoomAccess(userId, roomId);
}
