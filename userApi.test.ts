/**
 * PROJECT DREXDEL - USER API SERVICE TESTS
 * FILE: __tests__/userApi.test.ts
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping.
 */

import { userApi } from '../src/services/api/userApi';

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

describe('userApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('searchUsers', () => {
    it('calls GET /v1/users/search with encoded query', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ users: [{ id: '1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false }] }));
      const res = await userApi.searchUsers('Sam');
      expect(res.success).toBe(true);
      expect(res.data?.users.length).toBe(1);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/search?query=Sam'), expect.anything());
    });
  });

  describe('blockUser', () => {
    it('calls POST /v1/users/:id/block', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ status: 'BLOCKED' }));
      const res = await userApi.blockUser('peer1');
      expect(res.success).toBe(true);
      expect(res.data?.status).toBe('BLOCKED');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/peer1/block'), expect.objectContaining({ method: 'POST' }));
    });
  });

  describe('unblockUser', () => {
    it('calls DELETE /v1/users/:id/block', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await userApi.unblockUser('peer1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/peer1/block'), expect.objectContaining({ method: 'DELETE' }));
    });
  });

  describe('reportUser', () => {
    it('calls POST /v1/users/:id/report with reason', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ id: 'rep1', reported: true }));
      const res = await userApi.reportUser('peer1', 'SPAM', 'Spamming');
      expect(res.success).toBe(true);
      expect(res.data?.reported).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/peer1/report'), expect.objectContaining({ method: 'POST' }));
    });
  });

  describe('getFollowers', () => {
    it('calls GET /v1/users/:id/followers', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ users: [], nextCursor: 'abc' }));
      const res = await userApi.getFollowers('peer1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/peer1/followers'), expect.anything());
    });
  });

  describe('getFollowing', () => {
    it('calls GET /v1/users/:id/following', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ users: [] }));
      const res = await userApi.getFollowing('peer1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/v1/users/peer1/following'), expect.anything());
    });
  });
});
