import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Dimensions, FlatList, ActivityIndicator, Platform } from 'react-native';
import MapView, { Marker } from 'react-native-maps';
import { locationService, GpsCoordinates } from '../../services/native/locationService';
import { calculateDistanceKm } from '../../utils/locationMath';
import { presenceApi, LiveEvent, PresenceVisibility } from '../../services/api/presenceApi';
import * as SecureStore from '../../services/storage/safeStorage';

/**
 * SecureStore key holding the EXPLICIT location-sharing consent decision
 * ('granted' | 'denied'). No GPS read, radar fetch, or heartbeat happens
 * until the user has made this choice — app-store location-consent
 * requirement + privacy by default.
 */
const PRESENCE_CONSENT_KEY = 'drexdel_presence_consent';

const { width } = Dimensions.get('window');

const RADIUS_STEPS = [2, 5, 10, 15, 25, 50];
const PRIVACY_OPTIONS: { key: PresenceVisibility; label: string }[] = [
  { key: 'PUBLIC', label: 'Public' },
  { key: 'FRIENDS_ONLY', label: 'Friends' },
  { key: 'HIDDEN', label: 'Hidden' },
];

export interface RadarEvent extends LiveEvent {
  distanceKm: number | null;
}

/**
 * Compute the real haversine distance (km) from the device GPS anchor to an
 * event. Prefers the venue's own coordinates, falling back to the first
 * friend who is sharing live GPS at that event. Returns null when neither is
 * available so the card can be hidden rather than mislabelled.
 */
function computeEventDistance(ev: LiveEvent, anchor: GpsCoordinates | null): number | null {
  if (!anchor) return null;
  const lat = ev.latitude ?? ev.members[0]?.lat ?? null;
  const lng = ev.longitude ?? ev.members[0]?.lng ?? null;
  if (lat == null || lng == null) return null;
  return calculateDistanceKm(anchor.latitude, anchor.longitude, lat, lng);
}

export const MapRadarScreen: React.FC = () => {
  const [radialRadius, setRadialRadius] = useState<number>(15);
  const [anchor, setAnchor] = useState<GpsCoordinates | null>(null);
  const [liveEvents, setLiveEvents] = useState<RadarEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [visibility, setVisibility] = useState<PresenceVisibility>('FRIENDS_ONLY');
  const [checkInStates, setCheckInStates] = useState<Record<string, boolean>>({});
  // null = still reading the stored decision; true = consented; false = declined/stopped.
  const [consent, setConsent] = useState<boolean | null>(null);

  // Read the stored consent decision FIRST — nothing location-related runs
  // until an explicit choice exists.
  useEffect(() => {
    SecureStore.getItemAsync(PRESENCE_CONSENT_KEY)
      .then((stored) => setConsent(stored === 'granted'))
      .catch(() => setConsent(false));
  }, []);

  // Load the real GPS anchor + live events where friends are present.
  // Load the real GPS anchor + live events where friends are present.
  // The radar re-reads GPS and refreshes every 30 s while open — server
  // presence entries expire after 120 s, so a one-shot fetch goes stale.
  useEffect(() => {
    if (consent !== true) return undefined; // privacy gate: no GPS read / fetch / heartbeat before consent
    let cancelled = false;
    const loadRadar = async () => {
      let coords: GpsCoordinates | null = null;
      try {
        coords = await locationService.getCurrentLocation();
        if (!cancelled) setAnchor(coords);
      } catch {
        coords = null;
      }
      try {
        const res = await presenceApi.fetchLiveEvents();
        if (!cancelled && res.success && res.data) {
          setLiveEvents(res.data.events.map((ev) => ({ ...ev, distanceKm: computeEventDistance(ev, coords) })));
        }
      } catch {
        // network failure -> keep the previous radar contents
      }
      if (!cancelled) setLoading(false);
    };
    loadRadar();
    const refreshTimer = setInterval(loadRadar, 30_000);
    return () => {
      cancelled = true;
      clearInterval(refreshTimer);
    };
  }, [consent]);

  // Load the caller's presence privacy setting (only once consented).
  useEffect(() => {
    if (consent !== true) return;
    presenceApi
      .getVisibility()
      .then((res) => { if (res.success && res.data) setVisibility(res.data.visibility); })
      .catch(() => {});
  }, [consent]);

  const filteredEvents = liveEvents.filter((ev) => ev.distanceKm != null && ev.distanceKm <= radialRadius);

  const handleVisibilityChange = useCallback(async (v: PresenceVisibility) => {
    setVisibility(v); // optimistic update
    const res = await presenceApi.updateVisibility(v);
    if (res.success && res.data) setVisibility(res.data.visibility);
  }, []);

  const handleCheckIn = useCallback(
    async (eventId: string) => {
      if (!anchor) return;
      const res = await presenceApi.heartbeat(eventId, anchor.latitude, anchor.longitude);
      // Only a confirmed in-geofence heartbeat counts as checked in — the
      // server answers 200 with inside:false when the user is too far away.
      setCheckInStates((prev) => ({ ...prev, [eventId]: !!res.success && !!res.data?.inside }));
    },
    [anchor],
  );

  // Consent handlers: explicit, persisted, revocable at any time.
  const grantConsent = useCallback(async () => {
    try { await SecureStore.setItemAsync(PRESENCE_CONSENT_KEY, 'granted'); } catch { /* non-fatal */ }
    setConsent(true);
  }, []);

  const denyConsent = useCallback(async () => {
    try { await SecureStore.setItemAsync(PRESENCE_CONSENT_KEY, 'denied'); } catch { /* non-fatal */ }
    setConsent(false);
  }, []);

  // Privacy operation: purge server presence NOW (all events + arrival
  // feed), clear local radar state, and return to the consent screen.
  const stopSharing = useCallback(async () => {
    await presenceApi.stopSharing().catch(() => {});
    setCheckInStates({});
    setLiveEvents([]);
    try { await SecureStore.setItemAsync(PRESENCE_CONSENT_KEY, 'denied'); } catch { /* non-fatal */ }
    setConsent(false);
  }, []);
const renderRadarListItem = ({ item }: { item: RadarEvent }) => {
    const friendNames = item.members.map((m) => m.name).join(', ');
    return (
      <TouchableOpacity style={styles.radarCardNode} activeOpacity={0.8}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.cardCategoryText}>📍 {item.location}</Text>
          <Text style={styles.cardDistanceValue}>
            {item.distanceKm != null ? `${item.distanceKm.toFixed(1)} km` : 'GPS pending'}
          </Text>
        </View>
        <Text style={styles.cardTitleText} numberOfLines={1}>{item.title}</Text>
        <Text style={styles.cardVenueText} numberOfLines={1}>
          {friendNames ? `${friendNames} ${item.members.length === 1 ? 'is' : 'are'} here now` : 'At ' + item.location}
        </Text>
        {item.members.length > 0 && (
          <View style={styles.friendChipsRow}>
            {item.members.map((m) => (
              <View key={m.id} style={styles.friendChip}>
                <Text style={styles.friendChipText}>{m.name}</Text>
              </View>
            ))}
          </View>
        )}
        <TouchableOpacity
          style={[styles.checkInButton, checkInStates[item.id] && styles.checkInButtonDone]}
          onPress={() => handleCheckIn(item.id)}
          activeOpacity={0.7}
        >
          <Text style={styles.checkInButtonText}>
            {checkInStates[item.id] ? '✓ Checked in' : 'Check in here'}
          </Text>
        </TouchableOpacity>
      </TouchableOpacity>
    );
  };

  // Consent UX: explicit opt-in BEFORE any location activity (app-store
  // requirement). Null = still restoring the stored decision.
  if (consent === null) {
    return (
      <View style={styles.masterRadarContainer}>
        <View style={styles.emptyRadarCard}>
          <ActivityIndicator size="large" color="#7B2CBF" />
        </View>
      </View>
    );
  }

  if (consent === false) {
    return (
      <View style={styles.masterRadarContainer}>
        <View style={styles.consentPanel} testID="consent-panel">
          <Text style={styles.panelTitleText}>Share your location on the radar?</Text>
          <Text style={styles.consentBodyText}>
            When you check in at an event you hold a ticket for, Drexdel can show that you are
            there — plus your live map position — to friends who follow you.
          </Text>
          <Text style={styles.consentBodyText}>
            Presence disappears automatically 2 minutes after your last check-in, your coordinates
            are never shared with anyone but your accepted friends, and you can stop sharing at any
            time.
          </Text>
          <TouchableOpacity
            style={styles.consentPrimaryButton}
            onPress={grantConsent}
            testID="consent-grant"
            activeOpacity={0.8}
          >
            <Text style={styles.consentPrimaryText}>Enable location sharing</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.consentSecondaryButton}
            onPress={denyConsent}
            testID="consent-deny"
            activeOpacity={0.8}
          >
            <Text style={styles.consentSecondaryText}>Not now</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.masterRadarContainer}>
      {/* GPS anchor status */}
      <View style={styles.anchorRow}>
        <Text style={styles.anchorLabel}>My GPS anchor</Text>
        <Text style={styles.anchorValue} numberOfLines={1}>
          {anchor ? `${anchor.latitude.toFixed(4)}, ${anchor.longitude.toFixed(4)}` : 'Locating...'}
        </Text>
      </View>

      {/* Radar distance sweep controller */}
      <View style={styles.radialSliderControlPanel}>
        <View style={styles.sliderLabelRow}>
          <Text style={styles.panelTitleText}>Radar Distance Sweep</Text>
          <Text style={styles.panelDistanceReadout}>{radialRadius} km radius</Text>
        </View>
        <View style={styles.sliderTrackLineWrapper}>
          {RADIUS_STEPS.map((kmValue) => {
            const isSelected = radialRadius === kmValue;
            return (
              <TouchableOpacity
                key={kmValue}
                style={[styles.sliderStepNode, isSelected && styles.sliderStepNodeActive]}
                onPress={() => setRadialRadius(kmValue)}
                activeOpacity={0.8}
              >
                <Text style={[styles.sliderStepNodeLabel, isSelected && styles.sliderStepNodeLabelActive]}>
                  {kmValue}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
      {/* Live map tiles — react-native-maps is native-only; web keeps the card radar */}
      {Platform.OS !== 'web' && anchor && (
        <View style={styles.mapWrapper}>
          <MapView
            style={styles.mapCanvas}
            region={{
              latitude: anchor.latitude,
              longitude: anchor.longitude,
              latitudeDelta: Math.max(0.02, radialRadius / 45),
              longitudeDelta: Math.max(0.02, radialRadius / 45),
            }}
            showsUserLocation
            showsMyLocationButton={false}
            toolbarEnabled={false}
          >
            {/* You are here */}
            <Marker
              coordinate={{ latitude: anchor.latitude, longitude: anchor.longitude }}
              title="You"
              pinColor="#7B2CBF"
            />
            {/* Live events inside the current radius */}
            {filteredEvents.map((ev) =>
              ev.latitude != null && ev.longitude != null ? (
                <Marker
                  key={ev.id}
                  coordinate={{ latitude: ev.latitude, longitude: ev.longitude }}
                  title={ev.title}
                  description={ev.location}
                  pinColor="#2A9D8F"
                />
              ) : null
            )}
          </MapView>
        </View>
      )}

      {/* Presence privacy control */}
      <View style={styles.privacyPanel}>
        <Text style={styles.panelTitleText}>Who can see where I am</Text>
        <View style={styles.privacyOptionsRow}>
          {PRIVACY_OPTIONS.map((opt) => {
            const isActive = visibility === opt.key;
            return (
              <TouchableOpacity
                key={opt.key}
                testID={`privacy-${opt.key}`}
                style={[styles.privacyOption, isActive && styles.privacyOptionActive]}
                onPress={() => handleVisibilityChange(opt.key)}
                activeOpacity={0.8}
              >
                <Text style={[styles.privacyOptionText, isActive && styles.privacyOptionTextActive]}>
                  {opt.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <TouchableOpacity
          style={styles.stopSharingButton}
          onPress={stopSharing}
          testID="stop-sharing"
          activeOpacity={0.8}
        >
          <Text style={styles.stopSharingText}>Stop sharing my location now</Text>
        </TouchableOpacity>
      </View>

      {/* Live friend radar feed */}
      <Text style={styles.resultsHeaderLabel}>
        Friends nearby ({filteredEvents.length})
      </Text>
      <FlatList
        data={filteredEvents}
        keyExtractor={(item) => item.id}
        renderItem={renderRadarListItem}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.horizontalListPaddingContent}
        ListEmptyComponent={
          loading ? (
            <View style={styles.emptyRadarCard}>
              <ActivityIndicator size="large" color="#7B2CBF" />
              <Text style={styles.emptyCardText}>Scanning the area...</Text>
            </View>
          ) : (
            <View style={styles.emptyRadarCard}>
              <Text style={styles.emptyCardText}>No friends nearby right now.</Text>
              <Text style={styles.emptyCardSubText}>
                When a friend checks in inside your radius they will appear here.
              </Text>
            </View>
          )
        }
      />
    </View>
  );
};
const styles = StyleSheet.create({
  masterRadarContainer: {
    flex: 1,
    backgroundColor: '#FAFAFE',
    paddingTop: 12,
  },
  anchorRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 10,
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: '#E9ECEF',
  },
  anchorLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#868E96',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  anchorValue: {
    fontSize: 12,
    fontWeight: '700',
    color: '#7B2CBF',
    flexShrink: 1,
    marginLeft: 8,
  },
  radialSliderControlPanel: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    marginHorizontal: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E9ECEF',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.02,
    shadowRadius: 6,
    elevation: 2,
  },
  sliderLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  panelTitleText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#121214',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  panelDistanceReadout: {
    fontSize: 15,
    fontWeight: 'bold',
    color: '#7B2CBF',
  },
  sliderTrackLineWrapper: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  sliderStepNode: {
    width: 44,
    height: 32,
    backgroundColor: '#F1F3F5',
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E9ECEF',
  },
  sliderStepNodeActive: {
    backgroundColor: '#7B2CBF',
    borderColor: '#7B2CBF',
  },
  sliderStepNodeLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#495057',
  },
  sliderStepNodeLabelActive: {
    color: '#FFFFFF',
  },
  mapWrapper: {
    marginHorizontal: 16,
    marginBottom: 12,
    borderRadius: 20,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#E9ECEF',
  },
  mapCanvas: {
    width: '100%',
    height: 220,
  },
  privacyPanel: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    marginHorizontal: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E9ECEF',
  },
  privacyOptionsRow: {
    flexDirection: 'row',
    marginTop: 12,
    gap: 8,
  },
  privacyOption: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#F1F3F5',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    alignItems: 'center',
  },
  privacyOptionActive: {
    backgroundColor: '#7B2CBF',
    borderColor: '#7B2CBF',
  },
  privacyOptionText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#495057',
  },
  privacyOptionTextActive: {
    color: '#FFFFFF',
  },
  stopSharingButton: {
    marginTop: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E03131',
    alignItems: 'center',
  },
  stopSharingText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#E03131',
  },
  consentPanel: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    marginHorizontal: 16,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#E9ECEF',
  },
  consentBodyText: {
    fontSize: 13,
    color: '#495057',
    lineHeight: 19,
    marginTop: 10,
  },
  consentPrimaryButton: {
    marginTop: 16,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#7B2CBF',
    alignItems: 'center',
  },
  consentPrimaryText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  consentSecondaryButton: {
    marginTop: 8,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#F1F3F5',
    alignItems: 'center',
  },
  consentSecondaryText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#495057',
  },
  resultsHeaderLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#868E96',
    paddingHorizontal: 16,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 12,
  },
  horizontalListPaddingContent: {
    paddingHorizontal: 12,
    paddingBottom: 16,
  },
  radarCardNode: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E9ECEF',
    borderRadius: 14,
    width: width * 0.75,
    padding: 14,
    marginHorizontal: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.01,
    shadowRadius: 4,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  cardCategoryText: {
    fontSize: 10,
    fontWeight: 'bold',
    color: '#7B2CBF',
    flexShrink: 1,
  },
  cardDistanceValue: {
    fontSize: 11,
    fontWeight: '700',
    color: '#2A9D8F',
  },
  cardTitleText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#212529',
    marginBottom: 4,
  },
  cardVenueText: {
    fontSize: 12,
    color: '#6C757D',
    fontWeight: '500',
    marginBottom: 8,
  },
  friendChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 8,
  },
  friendChip: {
    backgroundColor: '#F1E7FA',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  friendChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#7B2CBF',
  },
  checkInButton: {
    backgroundColor: '#7B2CBF',
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: 'center',
  },
  checkInButtonDone: {
    backgroundColor: '#2A9D8F',
  },
  checkInButtonText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  emptyRadarCard: {
    paddingVertical: 20,
    paddingHorizontal: 16,
    alignItems: 'center',
    width: width - 32,
  },
  emptyCardText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#495057',
    textAlign: 'center',
  },
  emptyCardSubText: {
    fontSize: 11,
    color: '#868E96',
    marginTop: 4,
    textAlign: 'center',
  },
});
