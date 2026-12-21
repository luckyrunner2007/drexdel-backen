/**
 * PROJECT DREXDEL - PRESENCE API SERVICE TESTS
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping
 * for the live presence heartbeat, friend-arrival feed, and privacy controls.
 */

import { presenceApi } from '../src/services/api/presenceApi';

const okJson = (body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status: 200,
    ok: true,
    headers: new Map(),
  } as any);

const errJson = (status: number, body: any) =>
  Promise.resolve({
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    status,
    ok: status >= 200 && status < 300,
    headers: new Map(),
  } as any);

describe('presenceApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('heartbeat', () => {
    it('calls POST /presence/heartbeat with coordinates', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, inside: true, shared: true, visibility: 'FRIENDS_ONLY' }),
      );
      const res = await presenceApi.heartbeat('ev1', -1.9546, 30.0926);
      expect(res.success).toBe(true);
      expect(res.data?.inside).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/heartbeat'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ eventId: 'ev1', lat: -1.9546, lng: 30.0926 }) }),
      );
    });

    it('surfaces the shared flag when the user is HIDDEN', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({ success: true, inside: true, shared: false, visibility: 'HIDDEN' }),
      );
      const res = await presenceApi.heartbeat('ev1', -1.9546, 30.0926);
      expect(res.success).toBe(true);
      expect(res.data?.shared).toBe(false);
      expect(res.data?.visibility).toBe('HIDDEN');
    });
  });

  describe('fetchLiveEvents', () => {
    it('calls GET /presence/events and returns the events list', async () => {
      const event = {
        id: 'ev1',
        title: 'Global AI Summit 2026',
        location: 'Kigali Convention Centre',
        date: '2026-08-20',
        latitude: -1.9546,
        longitude: 30.0926,
        members: [{ id: 'f1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false, lat: -1.953, lng: 30.0905 }],
      };
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, events: [event] }));
      const res = await presenceApi.fetchLiveEvents();
      expect(res.success).toBe(true);
      expect(res.data?.events).toHaveLength(1);
      expect(res.data?.events[0].members[0].lat).toBe(-1.953);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/events'),
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('reports failure on a server error (retried, then normalized)', async () => {
      // 5xx responses are retried with backoff by executeWithRetry, then
      // normalized by handleNetworkFailure into { success:false, message }.
      (global.fetch as jest.Mock).mockResolvedValue(errJson(500, { error: 'boom' }));
      const res = await presenceApi.fetchLiveEvents();
      expect(res.success).toBe(false);
      expect(res.data).toBeNull();
      expect(res.message).toBeTruthy();
    }, 15000);
  });

  describe('fetchFriendArrivals', () => {
    it('calls GET /presence/notifications and returns enriched arrivals', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        okJson({
          success: true,
          arrivals: [
            {
              friendId: 'f1',
              eventId: 'ev1',
              eventTitle: 'Global AI Summit 2026',
              at: 1723000000000,
              friend: { id: 'f1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false },
            },
          ],
        }),
      );
      const res = await presenceApi.fetchFriendArrivals();
      expect(res.success).toBe(true);
      expect(res.data?.arrivals).toHaveLength(1);
      expect(res.data?.arrivals[0].friend?.name).toBe('Sam');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/notifications'),
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('clearArrivals', () => {
    it('calls DELETE /presence/notifications', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await presenceApi.clearArrivals();
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/notifications'),
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  describe('getVisibility', () => {
    it('calls GET /presence/visibility', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, visibility: 'FRIENDS_ONLY' }));
      const res = await presenceApi.getVisibility();
      expect(res.success).toBe(true);
      expect(res.data?.visibility).toBe('FRIENDS_ONLY');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/visibility'),
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('updateVisibility', () => {
    it('calls PATCH /presence/visibility with the new value', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, visibility: 'HIDDEN' }));
      const res = await presenceApi.updateVisibility('HIDDEN');
      expect(res.success).toBe(true);
      expect(res.data?.visibility).toBe('HIDDEN');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/presence/visibility'),
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ visibility: 'HIDDEN' }) }),
      );
    });
  });
});