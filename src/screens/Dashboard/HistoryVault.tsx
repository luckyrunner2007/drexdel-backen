import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Dimensions, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { historyApi } from '../../services/api/historyApi';
import { HistoryMemory } from '../../@types/events';
import { useUser } from '../../state/UserContext';
import { isAdminRole } from '../Admin/AdminConsoleScreen';

const { width } = Dimensions.get('window');

export const HistoryVault: React.FC = () => {
  const router = useRouter();
  const { user } = useUser();
  // The C3 console has to be reachable from inside the app, or the whole admin
  // API stays operator-and-curl only (which is the same as not shipping it).
  const showAdminLink = isAdminRole(user?.role);
  const [attendedHistory, setAttendedHistory] = useState<HistoryMemory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await historyApi.getMyHistory();
      if (res.success && res.data?.history) {
        setAttendedHistory(res.data.history);
      } else {
        setError(res.message || 'Failed to load history');
      }
    } catch (e: any) {
      setError(e.message || 'Network error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const formatDate = (iso: string) =>
    new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });

  const renderHistoryItem = ({ item, index }: { item: HistoryMemory; index: number }) => {
    return (
      <View style={styles.timelineRow}>
        {/* Left Side: Dynamic Timeline Pillar Line and Dot nodes */}
        <View style={styles.timelineLeftPillar}>
          <View style={[styles.timelineDot, item.isGpsVerified ? styles.dotActive : styles.dotInactive]} />
          {index !== attendedHistory.length - 1 && <View style={styles.timelineVerticalLine} />}
        </View>

        {/* Right Side: Card Content block node */}
        <TouchableOpacity style={styles.vaultCard} activeOpacity={0.8}>
          <View style={styles.cardHeaderRow}>
            <View style={styles.categoryBadge}>
              <Text style={styles.categoryBadgeText}>{item.category}</Text>
            </View>
            <Text style={styles.nodeDateText}>{formatDate(item.dateAttended)}</Text>
          </View>

          <Text style={styles.eventTitleText} numberOfLines={1}>{item.title}</Text>
          
          <Text style={styles.venueLocationText}>📍 {item.venueName}</Text>

          {/* Bottom row displaying Tier verification states */}
          <View style={styles.cardFooterRow}>
            <Text style={styles.tierNameLabel}>Access: <Text style={styles.tierNameValue}>{item.ticketTierName}</Text></Text>
            
            {/* Dynamic Geofenced Verification Tag */}
            {item.isGpsVerified ? (
              <View style={styles.verifiedBadgeBox}>
                <Text style={styles.verifiedBadgeText}>✓ Attended</Text>
              </View>
            ) : (
              <View style={styles.unverifiedBadgeBox}>
                <Text style={styles.unverifiedBadgeText}>🎟️ Unclaimed</Text>
              </View>
            )}
          </View>
        </TouchableOpacity>
      </View>
    );
  };

  if (loading) {
    return (
      <View style={styles.masterVaultContainer}>
        <View style={styles.center}>
          <ActivityIndicator size="large" color="#7B2CBF" />
          <Text style={styles.centerText}>Loading your memories…</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.masterVaultContainer}>
      {/* Vault Summary Banner layout block */}
      <View style={styles.summaryBanner}>
        <View style={styles.bannerTopRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.bannerCounterTitle}>{attendedHistory.length}</Text>
            <Text style={styles.bannerCounterLabel}>Memories Captured</Text>
          </View>
          <View style={styles.bannerActions}>
            {showAdminLink ? (
              <TouchableOpacity
                testID="vault-admin-button"
                style={[styles.searchButton, styles.bannerActionSpacing]}
                onPress={() => router.push('/admin')}
              >
                <Text style={styles.searchButtonText}>🛡️ Admin</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              testID="vault-legal-button"
              style={[styles.searchButton, styles.bannerActionSpacing]}
              onPress={() => router.push('/legal')}
            >
              <Text style={styles.searchButtonText}>⚖️ Legal</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.searchButton} onPress={() => router.push('/UserSearch')}>
              <Text style={styles.searchButtonText}>🔍 Find People</Text>
            </TouchableOpacity>
          </View>
        </View>
        <Text style={styles.bannerSubtitle}>Your secure historical timeline of bonding experiences and summits.</Text>
      </View>

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity onPress={loadHistory} style={styles.retryButton}>
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Vertical Timeline scrolling engine list node */}
      <FlatList
        data={attendedHistory}
        keyExtractor={item => item.id}
        renderItem={renderHistoryItem}
        contentContainerStyle={styles.listContainerPadding}
        showsVerticalScrollIndicator={false}
        ListEmptyComponent={
          <Text style={styles.emptyHistoryText}>
            {error ? null : 'No memories yet. Buy a ticket to an event and it will appear here once it happens.'}
          </Text>
        }
      />
    </View>
  );
};

const styles = StyleSheet.create({
  masterVaultContainer: {
    flex: 1,
    backgroundColor: '#FAFAFE',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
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
    marginHorizontal: 16,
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
  emptyHistoryText: {
    textAlign: 'center',
    color: '#ADB5BD',
    fontSize: 13,
    paddingVertical: 32,
    paddingHorizontal: 24,
    lineHeight: 20,
  },
  summaryBanner: {
    backgroundColor: '#7B2CBF', // Drexdel Signature Purple
    paddingVertical: 28,
    paddingHorizontal: 24,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  bannerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    marginBottom: 8,
  },
  searchButton: {
    backgroundColor: '#FFFFFF',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 20,
  },
  searchButtonText: {
    color: '#7B2CBF',
    fontWeight: '700',
    fontSize: 13,
  },
  bannerActions: {
    flexDirection: 'column',
    alignItems: 'flex-end',
  },
  bannerActionSpacing: {
    marginBottom: 8,
  },
  bannerCounterTitle: {
    fontSize: 36,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  bannerCounterLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: '#E0AAFF',
    marginTop: 2,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  bannerSubtitle: {
    fontSize: 12,
    color: '#F5ECFF',
    textAlign: 'center',
    marginTop: 8,
    lineHeight: 16,
    maxWidth: width * 0.8,
  },
  listContainerPadding: {
    paddingHorizontal: 16,
    paddingVertical: 24,
  },
  timelineRow: {
    flexDirection: 'row',
    width: '100%',
  },
  timelineLeftPillar: {
    width: 30,
    alignItems: 'center',
    position: 'relative',
  },
  timelineDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#CED4DA',
    zIndex: 2,
    marginTop: 18,
    borderWidth: 2,
    borderColor: '#FAFAFE',
  },
  dotActive: {
    backgroundColor: '#2A9D8F', // Rich green for successful GPS verification
    shadowColor: '#2A9D8F',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.4,
    shadowRadius: 4,
  },
  dotInactive: {
    backgroundColor: '#E63946', // Red state for skipped gate scanners
  },
  timelineVerticalLine: {
    position: 'absolute',
    top: 32,
    bottom: -16,
    width: 2,
    backgroundColor: '#E9ECEF',
    zIndex: 1,
  },
  vaultCard: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 16,
    padding: 16,
    marginBottom: 20,
    marginLeft: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.02,
    shadowRadius: 4,
    elevation: 1,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  categoryBadge: {
    backgroundColor: '#F5ECFF',
    paddingVertical: 3,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  categoryBadgeText: {
    fontSize: 10,
    fontWeight: 'bold',
    color: '#7B2CBF',
  },
  nodeDateText: {
    fontSize: 11,
    color: '#ADB5BD',
    fontWeight: '600',
  },
  eventTitleText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#212529',
    marginBottom: 4,
  },
  venueLocationText: {
    fontSize: 12,
    color: '#6C757D',
    fontWeight: '500',
    marginBottom: 12,
  },
  cardFooterRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    borderTopColor: '#F8F9FA',
    paddingTop: 10,
  },
  tierNameLabel: {
    fontSize: 12,
    color: '#868E96',
  },
  tierNameValue: {
    fontWeight: '700',
    color: '#495057',
  },
  verifiedBadgeBox: {
    backgroundColor: '#E8F5E9',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  verifiedBadgeText: {
    color: '#2E7D32',
    fontSize: 11,
    fontWeight: 'bold',
  },
  unverifiedBadgeBox: {
    backgroundColor: '#FFF3E0',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
  },
  unverifiedBadgeText: {
    color: '#E65100',
    fontSize: 11,
    fontWeight: 'bold',
  },
});
