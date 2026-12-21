import React from 'react';
import { render, waitFor } from '@testing-library/react-native';

/**
 * COLD-START SESSION RESTORATION TESTS
 * Proves SecureStore persistence restores the user completely:
 *  - cached profile → instant `isAuthenticated` (zero-latency entry)
 *  - server validation via GET /users/me refreshes + re-persists the profile
 *  - dead session → full wipe + login redirect
 *  - no session → login redirect
 *  - corrupt cache → server fetch rebuilds the profile
 */

// In-memory SecureStore (name must start with `mock` for jest.mock factories).
const mockStore = new Map<string, string>();

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k: string) => mockStore.get(k) ?? null),
  setItemAsync: jest.fn(async (k: string, v: string) => {
    mockStore.set(k, v);
  }),
  deleteItemAsync: jest.fn(async (k: string) => {
    mockStore.delete(k);
  }),
}));

// Capture the redirect target rendered by the entry point.
let mockLastRedirect: string | null = null;

jest.mock('expo-router', () => ({
  Redirect: jest.fn(({ href }: { href: string }) => {
    mockLastRedirect = href;
    return null;
  }),
  useRootNavigationState: jest.fn(() => ({ key: 'root' })),
}));

const mockDrexdelApiClient = {
  setAuthToken: jest.fn(),
  setSessionContext: jest.fn(),
  registerSessionHandlers: jest.fn(),
  clearSession: jest.fn(),
  getMe: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
};

jest.mock('../src/services/api/client', () => ({
  drexdelApiClient: mockDrexdelApiClient,
}));

jest.mock('../src/services/native/pushService', () => ({
  pushService: { register: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { UserProvider, useUser } = require('../src/state/UserContext');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Index = require('../app/index').default;

/** Captures live context state on every render. */
let mockProbe: { isAuthenticated: boolean; isLoadingSession: boolean; user: any } | null = null;
const Probe: React.FC = () => {
  const ctx = useUser();
  mockProbe = {
    isAuthenticated: ctx.isAuthenticated,
    isLoadingSession: ctx.isLoadingSession,
    user: ctx.user,
  };
  return null;
};

const CACHED_PROFILE = {
  id: 'user-1',
  username: 'cachedname',
  email: 'restore@test.drexdel',
  phoneNumber: '',
  role: 'casual_user',
  subscribedOrganizerIds: [],
  attendedEventIds: [],
  backupRecoveryCodes: [],
  createdAt: '2026-09-01T00:00:00.000Z',
};

const SERVER_ME = {
  id: 'user-1',
  email: 'restore@test.drexdel',
  name: 'Restore Tester',
  username: 'servername',
  role: 'CASUAL',
  emailVerified: true,
  phoneVerified: false,
};

beforeEach(() => {
  mockStore.clear();
  mockLastRedirect = null;
  mockProbe = null;
  jest.clearAllMocks();
});

/** Renders the provider + entry point + context probe. */
function renderApp() {
  render(
    <UserProvider>
      <Index />
      <Probe />
    </UserProvider>
  );
}

describe('cold-start session restoration', () => {
  it('restores the user instantly from cache, then refreshes from the server', async () => {
    mockStore.set('drexdel_token', 'access-token');
    mockStore.set('drexdel_refresh', 'refresh-token');
    mockStore.set('drexdel_uid', 'user-1');
    mockStore.set('drexdel_user_cache', JSON.stringify(CACHED_PROFILE));

    // Defer the server response so we can observe the INSTANT cache restore.
    let resolveMe!: (v: any) => void;
    mockDrexdelApiClient.getMe.mockImplementation(
      () => new Promise((resolve) => { resolveMe = resolve; })
    );

    renderApp();

    // 1. Instant restoration — authenticated BEFORE any network round-trip,
    //    while the session validation is still in flight (loading state).
    await waitFor(() => expect(mockProbe?.isAuthenticated).toBe(true));
    expect(mockProbe?.user?.username).toBe('cachedname');
    expect(mockLastRedirect).toBeNull(); // still loading — no redirect yet
    expect(mockDrexdelApiClient.setAuthToken).toHaveBeenCalledWith('access-token');

    // 2. Server validation lands → profile refreshed (real username)…
    resolveMe({ data: SERVER_ME, status: 200, success: true, message: 'ok' });
    await waitFor(() => expect(mockProbe?.user?.username).toBe('servername'));
    expect(mockLastRedirect).toBe('/(tabs)');

    // …and the refreshed profile is re-persisted for the next cold start.
    expect(mockStore.get('drexdel_user_cache')).toContain('servername');
  });

  it('routes to login when no session exists', async () => {
    mockDrexdelApiClient.getMe.mockResolvedValue({
      data: null, status: 401, success: false, message: 'unauthorized',
    });

    renderApp();
    await waitFor(() => expect(mockProbe?.isLoadingSession).toBe(false));
    expect(mockProbe?.isAuthenticated).toBe(false);
    expect(mockLastRedirect).toBe('/(auth)/login');
  });

  it('wipes everything and routes to login when the session is dead', async () => {
    mockStore.set('drexdel_token', 'stale-token');
    mockStore.set('drexdel_refresh', 'dead-refresh');
    mockStore.set('drexdel_uid', 'user-1');
    mockStore.set('drexdel_user_cache', JSON.stringify(CACHED_PROFILE));

    // Simulate the real client: a 401 with a dead refresh token fires
    // onSessionExpired (registered just before the getMe call).
    mockDrexdelApiClient.getMe.mockImplementation(async () => {
      const reg = (mockDrexdelApiClient.registerSessionHandlers as jest.Mock).mock.calls;
      const handlers = reg[reg.length - 1]?.[0];
      await handlers?.onSessionExpired?.();
      return { data: null, status: 401, success: false, message: 'revoked' };
    });

    renderApp();
    await waitFor(() => expect(mockProbe?.isLoadingSession).toBe(false));

    // Full wipe: all four keys including the profile cache.
    expect(mockStore.has('drexdel_token')).toBe(false);
    expect(mockStore.has('drexdel_refresh')).toBe(false);
    expect(mockStore.has('drexdel_uid')).toBe(false);
    expect(mockStore.has('drexdel_user_cache')).toBe(false);
    expect(mockProbe?.isAuthenticated).toBe(false);
    expect(mockLastRedirect).toBe('/(auth)/login');
  });

  it('rebuilds the profile from the server when the cache is corrupt', async () => {
    mockStore.set('drexdel_token', 'access-token');
    mockStore.set('drexdel_refresh', 'refresh-token');
    mockStore.set('drexdel_uid', 'user-1');
    mockStore.set('drexdel_user_cache', '{corrupt-json');

    mockDrexdelApiClient.getMe.mockResolvedValue({
      data: SERVER_ME, status: 200, success: true, message: 'ok',
    });

    renderApp();
    await waitFor(() => expect(mockProbe?.isAuthenticated).toBe(true));
    // Corrupt cache ignored → server fetch rebuilt the session.
    expect(mockProbe?.user?.email).toBe('restore@test.drexdel');
    await waitFor(() => expect(mockLastRedirect).toBe('/(tabs)'));
  });

  it('keeps the cached profile on network failure (offline-friendly)', async () => {
    mockStore.set('drexdel_token', 'access-token');
    mockStore.set('drexdel_refresh', 'refresh-token');
    mockStore.set('drexdel_uid', 'user-1');
    mockStore.set('drexdel_user_cache', JSON.stringify(CACHED_PROFILE));

    // Network error: getMe throws (executeWithRetry escalates after retries).
    mockDrexdelApiClient.getMe.mockRejectedValue(new Error('Network error'));

    renderApp();
    await waitFor(() => expect(mockProbe?.isLoadingSession).toBe(false));
    // Tokens + cached profile survive; the user stays authenticated.
    expect(mockStore.has('drexdel_token')).toBe(true);
    expect(mockProbe?.isAuthenticated).toBe(true);
    await waitFor(() => expect(mockLastRedirect).toBe('/(tabs)'));
  });
});