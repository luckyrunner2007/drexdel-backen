/**
 * PROJECT DREXDEL - MapRadarScreen tests
 * Validates the real-GPS presence radar: live events from the API, haversine
 * distance filtering against the device anchor, privacy toggles, and check-in.
 */
import React from 'react';
import { render, waitFor, fireEvent } from '@testing-library/react-native';
import { MapRadarScreen } from '../src/screens/Discovery/MapRadarScreen';
import { presenceApi, LiveEvent } from '../src/services/api/presenceApi';
import { locationService } from '../src/services/native/locationService';

jest.mock('../src/services/api/presenceApi');
jest.mock('../src/services/native/locationService');

// Consent decision store backing the mocked SecureStore.
const mockConsentStore = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k: string) => mockConsentStore.get(k) ?? null),
  setItemAsync: jest.fn(async (k: string, v: string) => { mockConsentStore.set(k, v); }),
}));

const mockedPresenceApi = presenceApi as jest.Mocked<typeof presenceApi>;
const mockedLocationService = locationService as jest.Mocked<typeof locationService>;

// Device anchor near Kigali Convention Centre.
const ANCHOR = { latitude: -1.9441, longitude: 30.0619, timestamp: '2026-08-10T00:00:00.000Z' };

const closeEvent: LiveEvent = {
  id: 'ev_close',
  title: 'Global AI Summit 2026',
  location: 'Kigali Convention Centre',
  date: '2026-08-20T00:00:00.000Z',
  latitude: -1.9546,
  longitude: 30.0926,
  members: [
    { id: 'f1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false, lat: -1.953, lng: 30.0905 },
  ],
};

// Singapore: ~8,000+ km from the device anchor, must be filtered out.
const farEvent: LiveEvent = {
  id: 'ev_far',
  title: 'Singapore FinTech Expo',
  location: 'Marina Bay Sands',
  date: '2026-09-10T00:00:00.000Z',
  latitude: 1.2834,
  longitude: 103.8607,
  members: [
    { id: 'f2', name: 'Dee', username: 'dee', avatarUrl: null, isVerified: false, lat: 1.2834, lng: 103.8607 },
  ],
};

const apiOk = (data: any) => ({ success: true, status: 200, message: '', data } as any);

beforeEach(() => {
  jest.clearAllMocks();
  // Existing tests exercise the radar AFTER an explicit consent grant.
  mockConsentStore.set('drexdel_presence_consent', 'granted');
  mockedLocationService.getCurrentLocation.mockResolvedValue(ANCHOR);
  mockedPresenceApi.fetchLiveEvents.mockResolvedValue(apiOk({ events: [closeEvent, farEvent] }));
  mockedPresenceApi.getVisibility.mockResolvedValue(apiOk({ visibility: 'FRIENDS_ONLY' }));
  mockedPresenceApi.updateVisibility.mockResolvedValue(apiOk({ visibility: 'FRIENDS_ONLY' }));
  mockedPresenceApi.heartbeat.mockResolvedValue(apiOk({ inside: true, shared: true, visibility: 'FRIENDS_ONLY' }));
  mockedPresenceApi.stopSharing.mockResolvedValue(apiOk({ success: true, stopped: 2 }));
});

describe('MapRadarScreen', () => {
  it('renders the real GPS anchor coordinates', async () => {
    const { getByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText(/-1\.9441/)).toBeTruthy());
  });

  it('renders friends who are inside the radius and hides out-of-range events', async () => {
    const { getByText, queryByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText('Friends nearby (1)')).toBeTruthy());
    expect(getByText('Global AI Summit 2026')).toBeTruthy();
    expect(getByText(/Sam is here now/)).toBeTruthy();
    expect(queryByText('Singapore FinTech Expo')).toBeNull();
  });

  it('filters events when the radial radius shrinks', async () => {
    const { getByText, queryByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText('Global AI Summit 2026')).toBeTruthy());
    fireEvent.press(getByText('2')); // shrink radius to 2 km
    await waitFor(() => expect(queryByText('Global AI Summit 2026')).toBeNull());
    expect(getByText('No friends nearby right now.')).toBeTruthy();
  });

  it('updates presence privacy when a toggle is pressed', async () => {
    const { getByTestId } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByTestId('privacy-HIDDEN')).toBeTruthy());
    fireEvent.press(getByTestId('privacy-HIDDEN'));
    await waitFor(() => expect(mockedPresenceApi.updateVisibility).toHaveBeenCalledWith('HIDDEN'));
  });

  it('checks in at an event with the real GPS coordinates', async () => {
    const { getByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText('Check in here')).toBeTruthy());
    fireEvent.press(getByText('Check in here'));
    await waitFor(() => expect(mockedPresenceApi.heartbeat).toHaveBeenCalledWith('ev_close', ANCHOR.latitude, ANCHOR.longitude));
    expect(getByText('✓ Checked in')).toBeTruthy();
  });

  it('shows the empty state when no friends are present', async () => {
    mockedPresenceApi.fetchLiveEvents.mockResolvedValue(apiOk({ events: [] }));
    const { getByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText(/No friends nearby right now/)).toBeTruthy());
  });
});

describe('location-sharing consent gate', () => {
  it('shows the consent screen and never reads GPS before a decision', async () => {
    mockConsentStore.delete('drexdel_presence_consent'); // first launch — no decision stored
    const { getByTestId, queryByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByTestId('consent-panel')).toBeTruthy());
    expect(mockedLocationService.getCurrentLocation).not.toHaveBeenCalled();
    expect(mockedPresenceApi.fetchLiveEvents).not.toHaveBeenCalled();
    expect(queryByText('Friends nearby')).toBeNull();
  });

  it('persists consent and activates the radar when granted', async () => {
    mockConsentStore.delete('drexdel_presence_consent');
    const { getByTestId, getByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByTestId('consent-panel')).toBeTruthy());
    fireEvent.press(getByTestId('consent-grant'));
    await waitFor(() => expect(getByText('Friends nearby (1)')).toBeTruthy());
    expect(mockConsentStore.get('drexdel_presence_consent')).toBe('granted');
    expect(mockedLocationService.getCurrentLocation).toHaveBeenCalled();
  });

  it('keeps the radar off when the user declines', async () => {
    mockConsentStore.delete('drexdel_presence_consent');
    const { getByTestId, queryByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByTestId('consent-panel')).toBeTruthy());
    fireEvent.press(getByTestId('consent-deny'));
    await waitFor(() => expect(mockConsentStore.get('drexdel_presence_consent')).toBe('denied'));
    expect(mockedLocationService.getCurrentLocation).not.toHaveBeenCalled();
  });

  it('stop sharing purges server presence and returns to the consent screen', async () => {
    const { getByTestId, getByText, queryByText } = await render(<MapRadarScreen />);
    await waitFor(() => expect(getByText('Friends nearby (1)')).toBeTruthy());
    fireEvent.press(getByTestId('stop-sharing'));
    await waitFor(() => expect(mockedPresenceApi.stopSharing).toHaveBeenCalled());
    await waitFor(() => expect(queryByText('Friends nearby')).toBeNull());
    expect(getByTestId('consent-panel')).toBeTruthy();
    expect(mockConsentStore.get('drexdel_presence_consent')).toBe('denied');
  });
});