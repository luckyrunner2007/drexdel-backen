/**
 * PROJECT DREXDEL - ADMIN CS CONSOLE TYPES
 * FILE: src/@types/admin.d.ts
 *
 * Mirrors the backend C3 surface (src/controllers/adminController.ts):
 * payment/dispute queue, post-report moderation, user-report queue + ban/unban.
 */

export type AdminPaymentStatus =
  | 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REFUNDED' | 'DISPUTED';

/** Queue split understood by every C3 list endpoint (default 'open'). */
export type ReportQueueStatus = 'open' | 'resolved' | 'all';

export type ModerationDecision = 'remove' | 'dismiss';

/** Server envelope for C3 action endpoints: { success, data }. */
export interface AdminActionEnvelope<T> {
  success: boolean;
  data: T;
}

/** Resolution audit shared by PostReport and UserReport rows. */
export interface AdminReportRow {
  id: string;
  reason: string;
  details: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null; // 'removed' | 'dismissed' | 'banned'
  resolutionNote: string | null;
  resolvedByUserId: string | null;
}

export interface AdminPayment {
  id: string;
  transactionId: string;
  eventId: string;
  userId: string;
  amount: string; // Prisma Decimal serializes as string
  currency: string;
  paymentMethod: string;
  provider: string;
  gatewayReference: string | null;
  status: AdminPaymentStatus;
  errorMessage: string | null;
  refundedAmount: string | null;
  refundedAt: string | null;
  refundedByUserId: string | null;
  refundReason: string | null;
  disputeReason: string | null;
  disputedAt: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  webhookReceivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  user?: { id: string; name: string; username: string | null; email: string; isAccountLocked: boolean } | null;
  event?: { id: string; title: string; date: string } | null;
}

export interface AdminPostReport extends AdminReportRow {
  postId: string;
  userId: string;
  post?: {
    id: string;
    mediaUrl: string;
    mediaType: string;
    caption: string;
    isSoftDeleted: boolean;
    isReported: boolean;
    createdAt: string;
    user?: { id: string; name: string; username: string | null; avatarUrl: string | null; isVerified: boolean } | null;
  } | null;
}

export interface AdminUserReport extends AdminReportRow {
  userId: string;
  targetId: string;
  user?: { id: string; name: string; username: string | null; avatarUrl: string | null; isVerified: boolean } | null;
  target?: {
    id: string;
    name: string;
    username: string | null;
    avatarUrl: string | null;
    isVerified: boolean;
    role: string;
    isAccountLocked: boolean;
    bannedAt: string | null;
    bannedReason: string | null;
  } | null;
}

export interface AdminModerationResult {
  postId: string;
  decision: ModerationDecision;
  resolution: string;
  resolvedAt: string;
  alreadyRemoved: boolean;
}

export interface AdminBanResult {
  id: string;
  isAccountLocked: boolean;
  bannedAt?: string | null;
  bannedReason?: string | null;
  unbannedAt?: string;
}
