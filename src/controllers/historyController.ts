import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { logger } from '../config/logger';

/**
 * PROJECT DREXDEL - HISTORY VAULT CONTROLLER
 * FILE: src/controllers/historyController.ts
 *
 * Returns the authenticated user's REAL attendance history: every ticket they
 * hold, joined with the event + tier. "Attended" is derived truth — a ticket is
 * marked attended when it has been redeemed (USED, set by the server-authoritative
 * gate scan) or a UserAttendedEvent check-in row exists for that event.
 */

const CATEGORY_ICONS: Record<string, string> = {
  'business_forum': '💼',
  'BAR/BUSINESS': '💼',
  'BUSINESS FORUM': '💼',
  'party': '🎤',
  'PARTY': '🎤',
  'cosplay': '🦊',
  'COSPLAY': '🦊',
  'workshop': '🛠️',
  'WORKSHOP': '🛠️',
  'sports': '🏅',
  'SPORTS': '🏅',
  'charity': '🎗️',
  'CHARITY': '🎗️',
  'hotel_promotion': '🏨',
  'HOTEL PROMOTION': '🏨',
};

function iconFor(category?: string | null): string {
  if (!category) return '🎟️';
  return CATEGORY_ICONS[category] || '🎟️';
}

export class HistoryController {
  /** GET /v1/me/history */
  async getMyHistory(req: Request, res: Response): Promise<void> {
    try {
      const me = req.user!.sub;

      const tickets = await prisma.ticket.findMany({
        where: { userId: me },
        orderBy: { createdAt: 'desc' },
        include: { event: true, tier: true },
      });

      const checkedInEventIds = (
        await prisma.userAttendedEvent.findMany({
          where: { userId: me },
          select: { eventId: true },
        })
      ).map((u) => u.eventId);
      const attendedSet = new Set(checkedInEventIds);

      const history = tickets.map((t) => {
        const eventDate = t.event.date.toISOString();
        const isGpsVerified = t.status === 'USED' || attendedSet.has(t.eventId);
        return {
          id: t.id,
          eventId: t.eventId,
          title: t.event.title,
          category: t.event.category || '',
          dateAttended: t.usedAt ? t.usedAt.toISOString() : eventDate,
          venueName: t.event.location,
          ticketTierName: t.tier.name,
          isGpsVerified,
          iconBadge: iconFor(t.event.category),
          ticketStatus: t.status,
        };
      });

      res.status(200).json({ success: true, history });
    } catch (error) {
      logger.error({ err: error, path: req.path }, 'History error');
      res.status(500).json({ error: 'Failed to load attendance history' });
    }
  }
}

export const historyController = new HistoryController();