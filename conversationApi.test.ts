/**
 * PROJECT DREXDEL - CONVERSATION API SERVICE TESTS
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping.
 */

import { conversationApi } from '../src/services/api/conversationApi';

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

describe('conversationApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('listInbox', () => {
    it('returns conversations on 200', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, conversations: [] }));
      const res = await conversationApi.listInbox();
      expect(res.success).toBe(true);
      expect(res.data?.conversations).toEqual([]);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations'), expect.objectContaining({ method: 'GET' }));
    });

    it('returns failure on non-2xx', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(errJson(500, { error: 'boom' }));
      const res = await conversationApi.listInbox();
      expect(res.success).toBe(false);
      expect(res.status).toBe(500);
    });
  });

  describe('startOrGetDm', () => {
    it('POSTs to /conversations/dm with the userId', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, conversation: { id: 'c1', type: 'DIRECT', peers: [] } }));
      const res = await conversationApi.startOrGetDm('peer1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/dm'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ userId: 'peer1' }) }));
    });
  });

  describe('fetchMessages', () => {
    it('appends ?before= when provided', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, messages: [], nextCursor: null }));
      await conversationApi.fetchMessages('conv1', '2026-01-01T00:00:00Z');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/conv1/messages?before='), expect.any(Object));
    });
  });

  describe('sendMessage', () => {
    it('POSTs content + messageType TEXT', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, message: { id: 'm1' } }));
      const res = await conversationApi.sendMessage('conv1', 'hello');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/conv1/messages'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ content: 'hello', messageType: 'TEXT' }) }));
    });
  });

  describe('markRead', () => {
    it('POSTs to /read', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, readAt: '2026-01-01T00:00:00Z' }));
      const res = await conversationApi.markRead('conv1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/conv1/read'), expect.objectContaining({ method: 'POST', body: JSON.stringify({}) }));
    });
  });

  describe('group endpoints', () => {
    it('createGroup returns conversation with members', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, conversation: { id: 'g1', type: 'GROUP', title: 'Crew', members: [] } }));
      const res = await conversationApi.createGroup({ title: 'Crew', memberIds: [] });
      expect(res.success).toBe(true);
      expect((res.data as any)?.conversation?.type).toBe('GROUP');
    });

    it('updateGroup PATCHes the conversation', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, conversation: { id: 'g1', title: 'Renamed' } }));
      const res = await conversationApi.updateGroup('g1', { title: 'Renamed' });
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1'), expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ title: 'Renamed' }) }));
    });

    it('addMembers POSTs userIds', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, members: [] }));
      const res = await conversationApi.addMembers('g1', ['u1']);
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1/members'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ userIds: ['u1'] }) }));
    });

    it('removeMember DELETEs /members/:userId', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await conversationApi.removeMember('g1', 'u1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1/members/u1'), expect.objectContaining({ method: 'DELETE' }));
    });

    it('leaveGroup POSTs to /leave', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await conversationApi.leaveGroup('g1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1/leave'), expect.objectContaining({ method: 'POST', body: JSON.stringify({}) }));
    });

    it('transferAdmin POSTs to /members/:userId/admin', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await conversationApi.transferAdmin('g1', 'u1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1/members/u1/admin'), expect.objectContaining({ method: 'POST', body: JSON.stringify({}) }));
    });

    it('dissolveGroup DELETEs the conversation', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true }));
      const res = await conversationApi.dissolveGroup('g1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations/g1'), expect.objectContaining({ method: 'DELETE' }));
    });
  });
});
