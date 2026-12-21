import React, { useState, useEffect, useCallback } from 'react';
import { 
  View, 
  Text, 
  StyleSheet, 
  ScrollView, 
  TouchableOpacity, 
  Alert,
  Platform,
  ActivityIndicator,
  RefreshControl
} from 'react-native';
import { OrganizerAnalytics } from '../../@types/events';
import { organizerApi } from '../../services/api/organizerApi';
import { useRouter } from 'expo-router';

export const OrganiserHub: React.FC = () => {
  const router = useRouter();
  const [analytics, setAnalytics] = useState<OrganizerAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async (asRefresh = false) => {
    if (asRefresh) setRefreshing(true); else setLoading(true);
    setError(null);
    try {
      const res = await organizerApi.getAnalytics();
      if (res.success && res.data) {
        setAnalytics(res.data);
      } else {
        setError(res.message || 'Failed to load analytics');
      }
    } catch (e: any) {
      setError(e.message || 'Network error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics]);

  // Issues a REAL short-lived gate code (generated server-side, stored in the
  // StaffCode table) for the organizer's most recent event.
  const handleGenerateStaffCode = async () => {
    if (creating) return;
    if (!analytics || analytics.events.length === 0) {
      Alert.alert('No Events', 'Create an event first before issuing gate staff codes.');
      return;
    }
    setCreating(true);
    try {
      const event = analytics.events[0];
      const res = await organizerApi.createStaffCode(event.id, 'Gate Staff', 8);
      if (res.success && res.data?.staffCode) {
        Alert.alert(
          'Gate Keeper Code Created',
          `Give code [ ${res.data.staffCode.code} ] to your gate staff worker. This allows them to securely scan entries while keeping your revenue figures hidden.`,
          [{ text: 'OK' }]
        );
        await loadAnalytics();
      } else {
        Alert.alert('Failed', res.message || 'Could not create staff code.');
      }
    } catch (e: any) {
      Alert.alert('Error', e.message || 'Could not create staff code.');
    } finally {
      setCreating(false);
    }
  };

  // Revokes a previously issued gate staff code, invalidating it immediately.
  const handleRevokeStaffCode = async (id: string) => {
    setCreating(true);
    try {
      const res = await organizerApi.revokeStaffCode(id);
      if (res.success) {
        await loadAnalytics();
      } else {
        Alert.alert('Failed', res.message || 'Could not revoke staff code.');
      }
    } catch (e: any) {
      Alert.alert('Error', e.message || 'Could not revoke staff code.');
    } finally {
      setCreating(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#7B2CBF" />
        <Text style={styles.centerText}>Loading live analytics…</Text>
      </View>
    );
  }

  const staffCodes = analytics?.activeStaffAccessCodes || [];
  const events = analytics?.events || [];
  const currency = analytics?.currency || 'RWF';
  // Revenue buckets: when the catalog trades in more than one currency the
  // backend sends 'MIXED' and per-currency nets — never sum across currencies.
  const revenueBuckets = Object.entries(analytics?.revenueByCurrency || {}).filter(([, v]) => v > 0);
  const fmtMoney = (n: number, cur?: string | null) => {
    const c = (cur || currency).toUpperCase();
    if (c === 'MIXED') return n.toLocaleString();
    if (c === 'RWF') return `${n.toLocaleString()} RWF`;
    if (c === 'USD') return `$${n.toLocaleString()}`;
    return `${n.toLocaleString()} ${c}`;
  };
  const fmtTime = (iso: string) =>
    new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <ScrollView
      style={styles.dashboardContainer}
      showsVerticalScrollIndicator={false}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => loadAnalytics(true)} tintColor="#7B2CBF" />
      }
    >
      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity onPress={() => loadAnalytics()} style={styles.retryButton}>
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* 1. FINANCIAL & HIGH-LEVEL STATS ROW */}
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>Financial Command Center</Text>
      </View>
      
      <View style={styles.statsGrid}>
        <View style={styles.statCardFull}>
          <Text style={styles.statLabel}>Total Gross Revenue</Text>
          <Text style={styles.revenueValue}>
            {revenueBuckets.length > 1
              ? revenueBuckets.map(([cur, v]) => fmtMoney(v, cur)).join('  ·  ')
              : fmtMoney(analytics?.totalRevenueAllTime || 0)}
          </Text>
          <Text style={styles.statSubText}>Real sales across {analytics?.eventCount || 0} event(s) — escrow-protected</Text>
        </View>

        <View style={styles.statCardHalf}>
          <Text style={styles.statLabel}>Tickets Sold</Text>
          <Text style={styles.statValue}>{analytics?.totalTicketsSoldAllTime?.toLocaleString() || 0}</Text>
          <Text style={styles.statSubText}>Units across all tiers</Text>
        </View>

        <View style={styles.statCardHalf}>
          <Text style={styles.statLabel}>Followers</Text>
          <Text style={styles.statValue}>{(analytics?.followersCount || 0).toLocaleString()}</Text>
          <Text style={styles.statSubText}>Audience on Drexdel</Text>
        </View>
      </View>

      {/* 2. STAFF DELEGATION MANAGER (Bouncer Permissions Control) */}
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>Gate Staff & Bouncer Access</Text>
        <TouchableOpacity style={styles.generateButton} onPress={handleGenerateStaffCode}>
          <Text style={styles.generateButtonText}>+ Issue Token</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.staffContainer}>
        <Text style={styles.panelDescription}>
          Generate short-lived cryptographic tokens below. Workers logging in with these codes can only access the high-frequency QR scanning layout.
        </Text>

        {staffCodes.length === 0 ? (
          <Text style={styles.emptyStaffText}>No active gate staff codes issued.</Text>
        ) : (
          staffCodes.map((staff) => (
            <View key={staff.id} style={styles.staffRow}>
              <View>
                <Text style={styles.staffName}>{staff.title}</Text>
                {staff.eventTitle ? <Text style={styles.staffEvent} numberOfLines={1}>{staff.eventTitle}</Text> : null}
                <Text style={styles.staffExpiry}>Expires: {fmtTime(staff.expiresAt)}</Text>
              </View>
              <View style={styles.tokenBadge}>
                <Text style={styles.tokenText}>{staff.code}</Text>
              </View>
              <TouchableOpacity
                style={styles.revokeButton}
                onPress={() => handleRevokeStaffCode(staff.id)}
              >
                <Text style={styles.revokeButtonText}>Revoke</Text>
              </TouchableOpacity>
            </View>
          ))
        )}

        <TouchableOpacity style={styles.gateCheckButton} onPress={() => router.push('/gate-check')}>
          <Text style={styles.gateCheckButtonText}>🛂 Open Gate Check (staff scan mode)</Text>
        </TouchableOpacity>

        <TouchableOpacity
          testID="organiser-legal-button"
          style={styles.legalLinkButton}
          onPress={() => router.push('/legal')}
        >
          <Text style={styles.legalLinkText}>⚖️ Legal &amp; Policies</Text>
        </TouchableOpacity>
      </View>

      {/* 3. REAL PER-EVENT INSIGHTS (revenue / tickets / engagement) */}
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>Event Insights</Text>
      </View>

      {events.length === 0 ? (
        <Text style={styles.emptyStaffText}>You have no events published yet.</Text>
      ) : (
      <View style={styles.insightsWrapper}>
        {events.map((ev) => {
          const isUpcoming = new Date(ev.date).getTime() > Date.now();
          const soldPct = ev.capacity > 0 ? Math.round((ev.ticketsSold / ev.capacity) * 100) : 0;
          return (
            <View key={ev.id} style={styles.insightListItem}>
              <View style={styles.insightListHeader}>
                <Text style={styles.eventPostTitle} numberOfLines={1}>{ev.title}</Text>
                <View style={[styles.statusTag, isUpcoming ? styles.tagFuture : styles.tagPast]}>
                  <Text style={styles.statusTagText}>{isUpcoming ? 'UPCOMING' : 'PAST'}</Text>
                </View>
              </View>

              <Text style={styles.metricItemVal}>🗳 {ev.ticketsSold}/{ev.capacity} tickets ({soldPct}%) · {fmtMoney(ev.revenue, ev.revenueCurrency)}</Text>

              {/* Real engagement row (likes + comments on the event's posts) */}
              <View style={styles.metricsRowGrid}>
                <View style={styles.metricBlock}>
                  <Text style={styles.metricItemVal}>🛒 {ev.ticketsSold.toLocaleString()}</Text>
                  <Text style={styles.metricItemLbl}>Tickets</Text>
                </View>
                <View style={styles.metricBlock}>
                  <Text style={styles.metricItemVal}>❤️ {ev.likes.toLocaleString()}</Text>
                  <Text style={styles.metricItemLbl}>Likes</Text>
                </View>
                <View style={styles.metricBlock}>
                  <Text style={styles.metricItemVal}>💬 {ev.comments.toLocaleString()}</Text>
                  <Text style={styles.metricItemLbl}>Comments</Text>
                </View>
              </View>
            </View>
          );
        })}
      </View>
      )}

    </ScrollView>
  );
};

const styles = StyleSheet.create({
  dashboardContainer: {
    flex: 1,
    backgroundColor: '#FAFAFE',
    paddingHorizontal: 16,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FAFAFE',
    padding: 32,
  },
  centerText: {
    marginTop: 12,
    fontSize: 14,
    color: '#6C757D',
    fontWeight: '600',
  },
  errorBox: {
    backgroundColor: '#FDECEA',
    borderWidth: 1,
    borderColor: '#F5B7B1',
    borderRadius: 12,
    padding: 14,
    marginTop: 16,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  errorText: {
    flex: 1,
    color: '#B71C1C',
    fontSize: 13,
    marginRight: 12,
  },
  retryButton: {
    backgroundColor: '#7B2CBF',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  retryButtonText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  staffEvent: {
    fontSize: 11,
    color: '#7B2CBF',
    fontWeight: '600',
    marginTop: 2,
  },
  gateCheckButton: {
    marginTop: 12,
    backgroundColor: '#212529',
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
  },
  gateCheckButtonText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 13,
  },
  revokeButton: {
    backgroundColor: '#C62828',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
    marginLeft: 8,
  },
  revokeButtonText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 11,
  },
  legalLinkButton: {
    marginTop: 12,
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#7B2CBF',
  },
  legalLinkText: {
    color: '#7B2CBF',
    fontWeight: '700',
    fontSize: 14,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 24,
    marginBottom: 12,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#121214',
  },
  generateButton: {
    backgroundColor: '#7B2CBF', // Drexdel Branding Purple
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  generateButtonText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  statCardFull: {
    width: '100%',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 16,
    padding: 20,
    marginBottom: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.02,
    shadowRadius: 4,
    elevation: 1,
  },
  statCardHalf: {
    width: '48%',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 16,
    padding: 16,
    marginBottom: 16,
  },
  statLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#6C757D',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  revenueValue: {
    fontSize: 32,
    fontWeight: '900',
    color: '#7B2CBF',
  },
  statValue: {
    fontSize: 22,
    fontWeight: '800',
    color: '#212529',
  },
  statSubText: {
    fontSize: 10,
    color: '#ADB5BD',
    marginTop: 6,
  },
  panelDescription: {
    fontSize: 12,
    color: '#6C757D',
    lineHeight: 18,
    marginBottom: 14,
  },
  staffContainer: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 16,
    padding: 16,
  },
  emptyStaffText: {
    fontSize: 13,
    color: '#ADB5BD',
    textAlign: 'center',
    paddingVertical: 10,
    fontStyle: 'italic',
  },
  staffRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F8F9FA',
  },
  staffName: {
    fontSize: 14,
    fontWeight: '600',
    color: '#212529',
  },
  staffExpiry: {
    fontSize: 11,
    color: '#2A9D8F', // Accent Green for active state timelines
    fontWeight: '500',
    marginTop: 2,
  },
  tokenBadge: {
    backgroundColor: '#F5ECFF',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#D8BBFF',
  },
  tokenText: {
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    fontSize: 12,
    fontWeight: 'bold',
    color: '#7B2CBF',
  },
  insightsWrapper: {
    marginBottom: 40,
  },
  insightListItem: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 16,
    padding: 16,
    marginBottom: 12,
  },
  insightListHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#F8F9FA',
    paddingBottom: 10,
    marginBottom: 12,
  },
  eventPostTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#212529',
    flex: 1,
    marginRight: 10,
  },
  statusTag: {
    paddingVertical: 3,
    paddingHorizontal: 6,
    borderRadius: 4,
  },
  tagFuture: {
    backgroundColor: '#E3F2FD',
    color: '#0D47A1',
  },
  tagPast: {
    backgroundColor: '#F3E5F5',
    color: '#6A1B9A',
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  metric: {
    fontSize: 13,
    color: '#495057',
    fontWeight: '700',
  },
  metricsRowGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  metricBlock: {
    alignItems: 'center',
  },
  metricItemVal: {
    fontSize: 14,
    fontWeight: '800',
    color: '#212529',
  },
  metricItemLbl: {
    fontSize: 11,
    color: '#6C757D',
    marginTop: 4,
  },
  statusTagText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#121214',
  },
});

