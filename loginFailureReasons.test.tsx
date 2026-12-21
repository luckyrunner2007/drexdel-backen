/**
 * LOGIN FAILURE REASON TESTS
 *
 * `loginUser` used to return `Promise<boolean>`, which forced LoginScreen to
 * print "Invalid credentials" for every failure — including backend outages, a
 * misconfigured API base URL (404), and throws that happened AFTER the server
 * had already accepted the credentials. These tests pin the new contract:
 *  - the HTTP-status → reason mapping,
 *  - each reason as produced by the real provider,
 *  - that a post-authentication failure wipes the half-built session instead of
 *    leaving a token behind (and is never reported as a bad password).
 */

import React from 'react';
import { render, waitFor, act } from '@testing-library/react-native';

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
const { UserProvider, useUser, classifyLoginFailure } = require('../src/state/UserContext');

let mockCtx: any = null;
const Probe: React.FC = () => {
  mockCtx = useUser();
  return null;
};

const authPayload = (userOverrides: Record<string, any> = {}) => ({
  token: 'jwt-access',
  refreshToken: 'jwt-refresh',
  user: {
    id: 'u-9',
    email: 'nina@x.drexdel',
    name: 'Nina',
    username: 'nina',
    role: 'CASUAL',
    ...userOverrides,
  },
});

/** Drives the provider's loginUser and returns its result. */
const attempt = async (identity = 'nina@x.drexdel', password = 'Str0ng!pass') => {
  let result: any;
  await act(async () => {
    result = await mockCtx.loginUser(identity, password);
  });
  return result;
};

const mount = async () => {
  render(
    <UserProvider>
      <Probe />
    </UserProvider>
  );
  // RNTL 14 defers rendering until the act scope drains — the tree (and with it
  // the context probe) does NOT exist synchronously after render() returns, so
  // touching the probe before a flush reads null. Wait for the mount, then for
  // the cold-start bootstrap to finish, before driving login.
  await waitFor(() => expect(mockCtx).not.toBeNull());
  await waitFor(() => expect(mockCtx.isLoadingSession).toBe(false));
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockStore.clear();
  jest.clearAllMocks();
  mockCtx = null;
});

describe('classifyLoginFailure', () => {
  it('treats only 400/401 as rejected credentials', () => {
    expect(classifyLoginFailure(400)).toBe('invalid');
    expect(classifyLoginFailure(401)).toBe('invalid');
  });

  it('treats 429/503 as server busy', () => {
    expect(classifyLoginFailure(429)).toBe('busy');
    expect(classifyLoginFailure(503)).toBe('busy');
  });

  it('never blames the user for 404/403/5xx/no-response', () => {
    // A 404 nearly always means the configured base URL has no login route;
    // reporting that as a bad password sends users hunting a non-existent typo.
    expect(classifyLoginFailure(404)).toBe('unreachable');
    expect(classifyLoginFailure(403)).toBe('unreachable');
    expect(classifyLoginFailure(500)).toBe('unreachable');
    expect(classifyLoginFailure(502)).toBe('unreachable');
    expect(classifyLoginFailure(0)).toBe('unreachable');
  });
});

describe('loginUser failure reasons', () => {
  it('succeeds and persists the full session', async () => {
    mockDrexdelApiClient.login.mockResolvedValue({
      success: true,
      status: 200,
      message: 'ok',
      data: authPayload(),
    });

    await mount();
    const result = await attempt();

    expect(result).toEqual({ ok: true });
    expect(mockStore.get('drexdel_token')).toBe('jwt-access');
    expect(mockStore.get('drexdel_refresh')).toBe('jwt-refresh');
    expect(mockStore.get('drexdel_uid')).toBe('u-9');
    expect(mockCtx.user.id).toBe('u-9');
    expect(mockCtx.isAuthenticated).toBe(true);
  });

  it('reports a 401 as invalid credentials', async () => {
    mockDrexdelApiClient.login.mockResolvedValue({
      success: false,
      status: 401,
      message: 'Invalid credentials',
      data: null,
    });

    await mount();
    const result = await attempt();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid');
    expect(result.detail).toBe('Invalid credentials');
    expect(mockStore.size).toBe(0);
  });

  it('reports an unreachable API as unreachable, not as bad credentials', async () => {
    // This is the exact shape the client returns when fetch() itself throws
    // (status is kept at 500 for compatibility with older screens).
    mockDrexdelApiClient.login.mockResolvedValue({
      success: false,
      status: 500,
      message: 'Network error: Drexal API unreachable at http://localhost:5050/v1/auth/login',
      data: null,
    });

    await mount();
    const result = await attempt();

    expect(result.reason).toBe('unreachable');
  });

  it('reports a 404 (wrong base URL) as unreachable', async () => {
    mockDrexdelApiClient.login.mockResolvedValue({
      success: false,
      status: 404,
      message: 'Cannot POST /v1/auth/login',
      data: null,
    });

    await mount();
    const result = await attempt();

    expect(result.reason).toBe('unreachable');
  });

  it('reports a rate-limited server as busy', async () => {
    mockDrexdelApiClient.login.mockResolvedValue({
      success: false,
      status: 429,
      message: 'Too many requests',
      data: null,
    });

    await mount();
    const result = await attempt();

    expect(result.reason).toBe('busy');
  });

  it('reports a thrown network escalation as unreachable and keeps stored state', async () => {
    mockDrexdelApiClient.login.mockRejectedValue(new Error('Server congested with code: 503'));

    await mount();
    const result = await attempt();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unreachable');
    expect(result.detail).toContain('Server congested');
    // Nothing was authenticated, so there is no session to wipe.
    expect(mockDrexdelApiClient.clearSession).not.toHaveBeenCalled();
  });

  it('reports a post-authentication failure as session and wipes the half-session', async () => {
    // Credentials are accepted, then building the local profile throws (the
    // server sent a user without a role). Pre-fix this returned `false`, so the
    // screen told a successfully-authenticated user their password was wrong.
    mockDrexdelApiClient.login.mockResolvedValue({
      success: true,
      status: 200,
      message: 'ok',
      data: authPayload({ role: null }),
    });

    await mount();
    const result = await attempt();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('session');
    // The token issued for the abandoned attempt must not survive.
    expect(mockDrexdelApiClient.clearSession).toHaveBeenCalled();
    expect(mockStore.has('drexdel_token')).toBe(false);
    expect(mockStore.has('drexdel_refresh')).toBe(false);
    expect(mockStore.has('drexdel_uid')).toBe(false);
    expect(mockCtx.user).toBeNull();
    expect(mockCtx.isAuthenticated).toBe(false);
  });
});
