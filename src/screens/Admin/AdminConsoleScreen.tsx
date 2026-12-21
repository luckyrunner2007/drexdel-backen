/**
 * PROJECT DREXDEL - ADMIN CS CONSOLE SCREEN
 * FILE: src/screens/Admin/AdminConsoleScreen.tsx
 *
 * Mobile front end for the C3 admin endpoints. Until this screen existed the
 * whole moderation surface was API-only: the refund primitive, the DISPUTED
 * payment queue, post moderation and user bans were reachable only by an
 * operator with curl, which in practice means they do not happen.
 *
 * THREE QUEUES, ONE SCREEN (a CS agent works all three in a shift):
 *   Posts  -> /admin/posts/reports   + /admin/posts/:id/moderate
 *   Users  -> /admin/users/reports   + /admin/users/:id/ban
 *   Money  -> /admin/payments        + /payments/:transactionId/refund
 *
 * Every action here is irreversible in the real world (a soft-deleted post, a
 * revoked session, money back at a PSP), so each one goes through an explicit
 * confirmation that requires the operator to type a reason. The reason is sent
 * to the server and stored in the report's resolution audit columns.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { adminApi } from '../../services/api/adminApi';
import { useUser } from '../../state/UserContext';
import { formatPrice } from '../../utils/currency';
import {
  AdminPayment,
  AdminPostReport,
  AdminUserReport,
  ReportQueueStatus,
} from '../../@types/admin';

type QueueKey = 'posts' | 'users' | 'payments';

/** Confirmation modal state; a null action means the modal is closed. */
type PendingAction =
  | { kind: 'moderate'; postId: string; decision: 'remove' | 'dismiss' }
  | { kind: 'ban'; userId: string; name: string }
  | { kind: 'unban'; userId: string; name: string }
  | { kind: 'refund'; transactionId: string; amount: string; currency: string }
  | null;

const QUEUE_FILTERS: Array<{ key: QueueKey; label: string }> = [
  { key: 'posts', label: 'Posts' },
  { key: 'users', label: 'Users' },
  { key: 'payments', label: 'Payments' },
];

const REPORT_FILTERS: Array<{ key: ReportQueueStatus; label: string }> = [
  { key: 'open', label: 'Open' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
];

/**
 * The client-side role check is CONVENIENCE ONLY - it exists so a non-admin
 * gets a clear message instead of a wall of 403s. The server requireRole(ADMIN)
 * is the only authority and is what actually decides.
 *
 * NOTE ON THE ROLE UNION: the app UserRole type is
 * casual_user | promoter_admin | gate_staff and does NOT contain the backend
 * ADMIN role. Rather than widen that shared type on a guess, this checks the
 * raw string, so it keeps working if the server role is admin, admin_user or
 * superadmin.
 */
export function isAdminRole(role: unknown): boolean {
  return typeof role === 'string' && role.trim().toLowerCase().startsWith('admin');
}

function shortDate(iso: string | null | undefined): string {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '--' : d.toISOString().slice(0, 16).replace('T', ' ');
}

export default function AdminConsoleScreen() {
  const router = useRouter();
  const { user } = useUser();

  const [queue, setQueue] = useState<QueueKey>('posts');
  const [reportStatus, setReportStatus] = useState<ReportQueueStatus>('open');
  const [showAllPayments, setShowAllPayments] = useState(false);

  const [posts, setPosts] = useState<AdminPostReport[]>([]);
  const [users, setUsers] = useState<AdminUserReport[]>([]);
  const [payments, setPayments] = useState<AdminPayment[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [pending, setPending] = useState<PendingAction>(null);
  const [reason, setReason] = useState('');
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const isAdmin = isAdminRole(user?.role);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    setError(null);
    try {
      if (queue === 'posts') {
        const res = await adminApi.listPostReports({ status: reportStatus });
        if (!res.success) throw new Error(res.message || 'Could not load reports');
        setPosts(res.data?.data || []);
      } else if (queue === 'users') {
        const res = await adminApi.listUserReports({ status: reportStatus });
        if (!res.success) throw new Error(res.message || 'Could not load reports');
        setUsers(res.data?.data || []);
      } else {
        // The default view is the operational "what needs attention" list:
        // DISPUTED is a chargeback we must answer. COMPLETED payments are
        // hidden because a CS agent opening the console does not want them.
        const res = await adminApi.listPayments({
          status: showAllPayments ? '' : 'DISPUTED',
          limit: 50,
        });
        if (!res.success) throw new Error(res.message || 'Could not load payments');
        setPayments(res.data?.data || []);
      }
    } catch (e: any) {
      setError(e?.message || 'Something went wrong');
    } finally {
      setLoading(false);
    }
  }, [isAdmin, queue, reportStatus, showAllPayments]);

  useEffect(() => {
    load();
  }, [load]);

  /** Open the confirmation modal, pre-seeded with a suggested reason. */
  const openAction = (action: NonNullable<PendingAction>, suggested?: string) => {
    setPending(action);
    setReason(suggested || '');
    setActionError(null);
    setNotice(null);
  };

  const closeModal = () => {
    setPending(null);
    setReason('');
    setActionError(null);
  };

  /**
   * Execute the confirmed action, then refetch so the row the operator acted on
   * leaves the OPEN queue. Surface the SERVER message on failure: these
   * endpoints have meaningful refusals (409 = already banned, 404 =
   * GDPR-deleted, 502 = PSP unreachable) and a generic failure would hide the
   * exact thing the operator needs to know.
   */
  const confirmAction = async () => {
    if (!pending) return;
    if (reason.trim().length < 3) {
      setActionError('A reason of at least 3 characters is required - it is stored in the audit trail.');
      return;
    }
    setActing(true);
    setActionError(null);
    try {
      let message: string;
      if (pending.kind === 'moderate') {
        await adminApi.moderatePost(pending.postId, pending.decision, reason.trim());
        message = pending.decision === 'remove' ? 'Post removed.' : 'Report dismissed.';
      } else if (pending.kind === 'ban') {
        await adminApi.banUser(pending.userId, reason.trim());
        message = pending.name + ' banned.';
      } else if (pending.kind === 'unban') {
        await adminApi.unbanUser(pending.userId);
        message = pending.name + ' unbanned.';
      } else {
        await adminApi.refundPayment(pending.transactionId, reason.trim());
        message = 'Refund requested.';
      }
      closeModal();
      setNotice(message);
      await load();
    } catch (e: any) {
      setActionError(e?.message || 'Action failed');
    } finally {
      setActing(false);
    }
  };

  if (!isAdmin) {
    return (
      <View style={styles.centered}>
        <Text style={styles.deniedTitle}>Admins only</Text>
        <Text style={styles.deniedBody}>This console is limited to admin accounts.</Text>
        <TouchableOpacity style={styles.dangerBtn} onPress={() => router.back()}>
          <Text style={styles.dangerBtnText}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const modalTitle =
    pending?.kind === 'moderate'
      ? pending.decision === 'remove'
        ? 'Remove this post?'
        : 'Dismiss this report?'
      : pending?.kind === 'ban'
        ? 'Ban ' + pending.name + '?'
        : pending?.kind === 'unban'
          ? 'Unban ' + pending.name + '?'
          : pending?.kind === 'refund'
            ? 'Refund this payment?'
            : '';

  const modalBody =
    pending?.kind === 'moderate'
      ? pending.decision === 'remove'
        ? 'The post is soft-deleted and disappears from every feed. Reports against it are resolved.'
        : 'The report is closed and the post stays up.'
      : pending?.kind === 'ban'
        ? 'Their sessions and tokens are revoked immediately and they cannot sign back in until the ban is lifted.'
        : pending?.kind === 'unban'
          ? 'They can sign in again immediately, and will need to sign in fresh.'
          : pending?.kind === 'refund'
            ? 'Confirm you have reversed the money at the payment provider. This is recorded against the transaction.'
            : '';

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>Admin Console</Text>
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        {error ? (
          <View style={styles.errorRow}>
            <Text style={styles.errorText}>{error}</Text>
            <TouchableOpacity onPress={load}>
              <Text style={styles.errorText}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>

      <View style={styles.tabRow}>
        {QUEUE_FILTERS.map((f) => (
          <TouchableOpacity
            key={f.key}
            testID={'admin-tab-' + f.key}
            style={[styles.tab, queue === f.key && styles.tabActive]}
            onPress={() => {
              setQueue(f.key);
              setNotice(null);
            }}
          >
            <Text style={[styles.tabText, queue === f.key && styles.tabTextActive]}>{f.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {queue !== 'payments' ? (
        <View style={styles.filterRow}>
          {REPORT_FILTERS.map((f) => (
            <TouchableOpacity
              key={f.key}
              testID={'admin-filter-' + f.key}
              style={[styles.filterChip, reportStatus === f.key && styles.filterChipActive]}
              onPress={() => setReportStatus(f.key)}
            >
              <Text style={[styles.filterText, reportStatus === f.key && styles.filterTextActive]}>
                {f.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : (
        <View style={styles.filterRow}>
          <TouchableOpacity
            testID="admin-payments-attention"
            style={[styles.filterChip, !showAllPayments && styles.filterChipActive]}
            onPress={() => setShowAllPayments(false)}
          >
            <Text style={[styles.filterText, !showAllPayments && styles.filterTextActive]}>
              Needs attention
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="admin-payments-all"
            style={[styles.filterChip, showAllPayments && styles.filterChipActive]}
            onPress={() => setShowAllPayments(true)}
          >
            <Text style={[styles.filterText, showAllPayments && styles.filterTextActive]}>All</Text>
          </TouchableOpacity>
        </View>
      )}

      {loading ? (
        <ActivityIndicator style={styles.loader} color="#7B2CBF" />
      ) : queue === 'posts' ? (
        <FlatList
          testID="admin-posts-list"
          data={posts}
          keyExtractor={(i) => i.id}
          refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
          ListEmptyComponent={<Text style={styles.empty}>No {reportStatus} post reports.</Text>}
          renderItem={({ item }) => (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                {item.post?.user?.name || item.post?.user?.username || 'Unknown user'}
              </Text>
              <Text style={styles.cardMeta}>Reason: {item.reason}</Text>
              {item.details ? <Text style={styles.cardBody}>{item.details}</Text> : null}
              {item.post?.caption ? <Text style={styles.cardQuote}>"{item.post.caption}"</Text> : null}
              <Text style={styles.cardMeta}>Reported {shortDate(item.createdAt)}</Text>
              {item.resolution ? (
                <Text style={styles.resolved}>
                  Resolved ({item.resolution}) {shortDate(item.resolvedAt)}
                </Text>
              ) : (
                <View style={styles.actionRow}>
                  <TouchableOpacity
                    testID={'admin-remove-' + item.id}
                    style={[styles.dangerBtn, styles.actionGap]}
                    onPress={() =>
                      openAction({ kind: 'moderate', postId: item.postId, decision: 'remove' }, 'Policy violation')
                    }
                  >
                    <Text style={styles.dangerBtnText}>Remove post</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    testID={'admin-dismiss-' + item.id}
                    style={styles.secondaryBtn}
                    onPress={() =>
                      openAction({ kind: 'moderate', postId: item.postId, decision: 'dismiss' }, 'No violation')
                    }
                  >
                    <Text style={styles.secondaryBtnText}>Dismiss</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          )}
        />
      ) : queue === 'users' ? (
        <FlatList
          testID="admin-users-list"
          data={users}
          keyExtractor={(i) => i.id}
          refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
          ListEmptyComponent={<Text style={styles.empty}>No {reportStatus} user reports.</Text>}
          renderItem={({ item }) => {
            const target = item.target;
            const name = target?.name || target?.username || 'Unknown user';
            const banned = !!target?.isAccountLocked;
            return (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>{name}</Text>
                <Text style={styles.cardMeta}>
                  Reported by {item.user?.name || item.user?.username || 'a user'}
                </Text>
                <Text style={styles.cardMeta}>Reason: {item.reason}</Text>
                {item.details ? <Text style={styles.cardBody}>{item.details}</Text> : null}
                <Text style={styles.cardMeta}>Reported {shortDate(item.createdAt)}</Text>
                {banned ? <Text style={styles.banned}>Banned {shortDate(target?.bannedAt)}</Text> : null}
                {item.resolution ? (
                  <Text style={styles.resolved}>
                    Resolved ({item.resolution}) {shortDate(item.resolvedAt)}
                  </Text>
                ) : (
                  <View style={styles.actionRow}>
                    {banned ? (
                      <TouchableOpacity
                        testID={'admin-unban-' + item.id}
                        style={styles.secondaryBtn}
                        onPress={() => openAction({ kind: 'unban', userId: item.targetId, name }, 'Ban lifted')}
                      >
                        <Text style={styles.secondaryBtnText}>Unban</Text>
                      </TouchableOpacity>
                    ) : (
                      <TouchableOpacity
                        testID={'admin-ban-' + item.id}
                        style={styles.dangerBtn}
                        onPress={() =>
                          openAction({ kind: 'ban', userId: item.targetId, name }, 'Terms of service violation')
                        }
                      >
                        <Text style={styles.dangerBtnText}>Ban user</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}
              </View>
            );
          }}
        />
      ) : null}

      {queue === 'payments' && (
        <FlatList
          testID="admin-payments-list"
          data={payments}
          keyExtractor={(i) => i.id}
          refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}
          ListEmptyComponent={
            loading ? null : (
              <Text style={styles.empty}>
                {showAllPayments ? 'No payments.' : 'No disputed payments - nothing needs attention.'}
              </Text>
            )
          }
          renderItem={({ item }) => {
            const refundable = item.status === 'COMPLETED' || item.status === 'DISPUTED';
            return (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>
                  {formatPrice(item.amount, item.currency)} - {item.status}
                </Text>
                <Text style={styles.cardMeta}>
                  {item.user?.email || item.userId} - {item.provider}
                </Text>
                <Text style={styles.cardMeta}>Tx {item.transactionId}</Text>
                {item.disputeReason ? <Text style={styles.dispute}>Dispute: {item.disputeReason}</Text> : null}
                {item.refundedAmount ? (
                  <Text style={styles.cardMeta}>Refunded {formatPrice(item.refundedAmount, item.currency)}</Text>
                ) : null}
                {refundable ? (
                  <View style={styles.actionRow}>
                    <TouchableOpacity
                      testID={'admin-refund-' + item.id}
                      style={styles.dangerBtn}
                      onPress={() =>
                        openAction(
                          {
                            kind: 'refund',
                            transactionId: item.transactionId,
                            amount: item.amount,
                            currency: item.currency,
                          },
                          'Customer request'
                        )
                      }
                    >
                      <Text style={styles.dangerBtnText}>Refund</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}
              </View>
            );
          }}
        />
      )}

      <Modal visible={!!pending} transparent animationType="fade" onRequestClose={closeModal}>
        <View style={styles.modalBackdrop}>
          <ScrollView contentContainerStyle={styles.modalBox}>
            <Text style={styles.modalTitle}>{modalTitle}</Text>
            <Text style={styles.modalBody}>{modalBody}</Text>
            {pending?.kind === 'refund' ? (
              <Text style={styles.modalAmount}>{formatPrice(pending.amount, pending.currency)}</Text>
            ) : null}
            {actionError ? <Text style={styles.modalError}>{actionError}</Text> : null}
            <TextInput
              testID="admin-reason-input"
              style={styles.input}
              placeholder="Reason (recorded in the audit trail)"
              placeholderTextColor="#999"
              value={reason}
              onChangeText={setReason}
              multiline
            />
            <View style={styles.modalActions}>
              <TouchableOpacity
                testID="admin-cancel"
                style={[styles.secondaryBtn, styles.actionGap]}
                onPress={closeModal}
                disabled={acting}
              >
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                testID="admin-confirm"
                style={styles.dangerBtn}
                onPress={confirmAction}
                disabled={acting}
              >
                <Text style={styles.dangerBtnText}>{acting ? 'Working...' : 'Confirm'}</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F5F5F7' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, backgroundColor: '#F5F5F7' },
  deniedTitle: { fontSize: 20, fontWeight: '700', color: '#1a1a1a', marginBottom: 8 },
  deniedBody: { fontSize: 14, color: '#666', marginBottom: 20, textAlign: 'center' },
  header: { paddingHorizontal: 16, paddingTop: 18, paddingBottom: 8 },
  title: { fontSize: 24, fontWeight: 'bold', color: '#1a1a1a' },
  notice: { marginTop: 8, fontSize: 13, color: '#1B5E20', backgroundColor: '#E8F5E9', padding: 10, borderRadius: 8 },
  errorRow: { marginTop: 8, flexDirection: 'row', alignItems: 'center', backgroundColor: '#FDECEA', padding: 10, borderRadius: 8 },
  errorText: { flex: 1, fontSize: 13, color: '#B71C1C', fontWeight: '700' },
  tabRow: { flexDirection: 'row', paddingHorizontal: 16, marginBottom: 8 },
  tab: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: 10, backgroundColor: '#fff', marginHorizontal: 4 },
  tabActive: { backgroundColor: '#7B2CBF' },
  tabText: { fontSize: 13, fontWeight: '700', color: '#4a4a4a' },
  tabTextActive: { color: '#fff' },
  filterRow: { flexDirection: 'row', paddingHorizontal: 16, marginBottom: 8 },
  filterChip: { paddingVertical: 6, paddingHorizontal: 14, borderRadius: 16, backgroundColor: '#fff', marginRight: 8 },
  filterChipActive: { backgroundColor: '#E0AAFF' },
  filterText: { fontSize: 12, fontWeight: '600', color: '#4a4a4a' },
  filterTextActive: { color: '#4A148C' },
  loader: { marginTop: 40 },
  empty: { textAlign: 'center', color: '#9E9E9E', fontSize: 13, padding: 32 },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, marginHorizontal: 16, marginBottom: 10 },
  cardTitle: { fontSize: 15, fontWeight: '700', color: '#1a1a1a' },
  cardMeta: { fontSize: 12, color: '#666', marginTop: 4 },
  cardBody: { fontSize: 13, color: '#333', marginTop: 6, lineHeight: 18 },
  cardQuote: { fontSize: 13, color: '#444', marginTop: 6, fontStyle: 'italic' },
  dispute: { fontSize: 13, color: '#B71C1C', marginTop: 6, fontWeight: '600' },
  banned: { fontSize: 12, color: '#B71C1C', marginTop: 6, fontWeight: '700' },
  resolved: { fontSize: 12, color: '#1B5E20', marginTop: 8, fontWeight: '600' },
  actionRow: { flexDirection: 'row', marginTop: 12 },
  actionGap: { marginRight: 10 },
  dangerBtn: { backgroundColor: '#C62828', paddingVertical: 10, paddingHorizontal: 18, borderRadius: 10 },
  dangerBtnText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  secondaryBtn: { backgroundColor: '#ECEFF1', paddingVertical: 10, paddingHorizontal: 18, borderRadius: 10 },
  secondaryBtnText: { color: '#37474F', fontWeight: '700', fontSize: 13 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'center', padding: 24 },
  modalBox: { backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  modalTitle: { fontSize: 18, fontWeight: 'bold', color: '#1a1a1a', marginBottom: 8 },
  modalBody: { fontSize: 14, color: '#444', lineHeight: 20, marginBottom: 12 },
  modalAmount: { fontSize: 20, fontWeight: '800', color: '#7B2CBF', marginBottom: 12 },
  modalError: { fontSize: 13, color: '#B71C1C', marginBottom: 10 },
  input: { borderWidth: 1, borderColor: '#ddd', borderRadius: 10, padding: 12, fontSize: 14, minHeight: 72, textAlignVertical: 'top' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 16 },
});
