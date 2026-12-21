import { drexdelApiClient } from '../src/services/api/client';

const fetchMock = global.fetch as jest.Mock;

function jsonResponse(body: unknown, status = 200) {
  return { status, text: jest.fn().mockResolvedValue(JSON.stringify(body)) };
}

beforeEach(() => {
  fetchMock.mockReset();
  drexdelApiClient.clearSession();
});

describe('DrexdelApiClient endpoint envelopes', () => {
  it('unwraps the user envelope returned by GET /users/me', async () => {
    const user = {
      id: 'u1',
      email: 'user@example.test',
      name: 'Test User',
      username: 'testuser',
      role: 'CASUAL',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, user }));

    const response = await drexdelApiClient.getMe();

    expect(response.success).toBe(true);
    expect(response.data).toEqual(user);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/users/me'),
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('preserves the profile envelope returned by PATCH /users/me', async () => {
    const profile = {
      id: 'u1',
      name: 'Test User',
      username: 'testuser',
      avatarUrl: null,
      bio: 'Hello',
      role: 'CASUAL',
      isVerified: false,
      emailVerified: false,
      phoneVerified: false,
      followerCount: 0,
      followingCount: 0,
      relationship: { isSelf: true, status: null, isFollowing: false },
      mutualEvents: 0,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, profile }));

    const response = await drexdelApiClient.updateMe({ bio: 'Hello' });

    expect(response.success).toBe(true);
    expect(response.data).toEqual({ success: true, profile });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/users/me'),
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ bio: 'Hello' }) }),
    );
  });

  it('calls the server-side all-session revocation endpoint', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }));

    const response = await drexdelApiClient.logoutAll();

    expect(response.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/auth/logout-all'),
      expect.objectContaining({ method: 'POST' }),
    );
  });
});