/**
 * PROJECT DREXDEL - CHAT / BOND ROOMS API SERVICE TESTS
 * Mocks global.fetch and validates endpoint URLs/methods + response wrapping.
 */
import { chatApi } from '../src/services/api/chatApi';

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

describe('chatApi', () => {
  beforeEach(() => {
    (global.fetch as jest.Mock)?.mockReset();
  });

  describe('listRooms', () => {
    it('returns rooms on 200', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, rooms: [{ id: 'event_evt1', name: 'AI Summit' }] }));
      const res = await chatApi.listRooms();
      expect(res.success).toBe(true);
      expect(res.data?.rooms[0].id).toBe('event_evt1');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/chat/rooms'), expect.objectContaining({ method: 'GET' }));
    });
  });

  describe('fetchRoomMessages', () => {
    it('fetches messages with no cursor when before is omitted', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, messages: [], nextCursor: null }));
      const res = await chatApi.fetchRoomMessages('event_evt1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/chat/rooms/event_evt1/messages'), expect.objectContaining({ method: 'GET' }));
    });

    it('appends ?before= when provided', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, messages: [], nextCursor: null }));
      await chatApi.fetchRoomMessages('event_evt1', '2026-08-01T00:00:00Z');
      expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/chat/rooms/event_evt1/messages?before='), expect.any(Object));
    });
  });

  describe('submitMessage', () => {
    it('POSTs content + messageType TEXT', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, message: { id: 'm1' } }));
      const res = await chatApi.submitMessage('event_evt1', { content: 'hello', messageType: 'TEXT' });
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/rooms/event_evt1/send'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ content: 'hello', messageType: 'TEXT' }) }),
      );
    });

    it('POSTs media attachments for IMAGE messages', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, message: { id: 'm2' } }));
      await chatApi.submitMessage('event_evt1', {
        content: 'pic',
        messageType: 'IMAGE',
        attachments: [{ type: 'image', url: 'https://cdn.example.com/pic.jpg' }],
      });
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/rooms/event_evt1/send'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            content: 'pic',
            messageType: 'IMAGE',
            attachments: [{ type: 'image', url: 'https://cdn.example.com/pic.jpg' }],
          }),
        }),
      );
    });
  });

  describe('toggleReaction', () => {
    it('POSTs emoji + action add', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, reactions: { '🎉': ['me'] } }));
      const res = await chatApi.toggleReaction('event_evt1', 'msg1', '🎉', 'add');
      expect(res.success).toBe(true);
      expect(res.data?.reactions['🎉']).toEqual(['me']);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/rooms/event_evt1/messages/msg1/reactions'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ emoji: '🎉', action: 'add' }) }),
      );
    });

    it('POSTs action remove', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, reactions: {} }));
      await chatApi.toggleReaction('event_evt1', 'msg1', '🔥', 'remove');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/rooms/event_evt1/messages/msg1/reactions'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ emoji: '🔥', action: 'remove' }) }),
      );
    });
  });

  describe('castPollVote', () => {
    it('POSTs selectedEventId to the poll route', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(okJson({ success: true, updatedPoll: { id: 'poll1' } }));
      const res = await chatApi.castPollVote('event_evt1', 'msg1', 'poll1', 'evt1');
      expect(res.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/chat/rooms/event_evt1/messages/msg1/polls/poll1/vote'),
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ selectedEventId: 'evt1' }) }),
      );
    });
  });
});