/**
 * PROJECT DREXDEL - CHAT / BOND ROOMS INTEGRATION TESTS
 * FILE: __tests__/chat.test.ts
 *
 * Exercises the real Express app + chatController with Prisma/Redis
 * mocked out. Auth is real (JWT signed with the env JWT_SECRET), so the full
 * requireAuth -> controller -> response path is validated.
 *
 * Covered surface:
 *   - GET  /v1/chat/rooms                          (listRooms, ticket-gated)
 *   - GET  /v1/chat/rooms/:roomId/messages         (history + cursor paging)
 *   - POST /v1/chat/rooms/:roomId/send             (send with attachments)
 *   - POST /v1/chat/rooms/:roomId/messages/:messageId/reactions
 *   - POST /v1/chat/rooms/:roomId/messages/:messageId/polls/:pollId/vote
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    ticket: { findFirst: jest.fn(), findMany: jest.fn() },
    event: { findMany: jest.fn(), findUnique: jest.fn() },
    message: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/config/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  getRedisClient: jest.fn(),
  getRedisConnection: jest.fn().mockReturnValue({ on: jest.fn(), once: jest.fn() }),
}));
jest.mock('bullmq', () => ({
  Queue: jest.fn(() => ({ add: jest.fn().mockResolvedValue(undefined), close: jest.fn() })),
  Worker: jest.fn(() => ({ close: jest.fn(), on: jest.fn() })),
}));
// Media upload depends on Supabase; mock it so loading the real app does not
// throw when SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are absent in the env.
jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: {
    storage: { from: jest.fn().mockReturnValue({ upload: jest.fn(), getPublicUrl: jest.fn(), createSignedUploadUrl: jest.fn() }) },
    from: jest.fn().mockReturnValue({ select: jest.fn() }),
  },
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
  // Shared media allowlists used by createMediaUploadSession (normally from
  // config/supabase.ts, stubbed here to keep this suite hermetic).
  IMAGE_MIME_TYPES: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'],
  VIDEO_MIME_TYPES: ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'],
  MAX_IMAGE_BYTES: 15 * 1024 * 1024,
  MAX_VIDEO_BYTES: 100 * 1024 * 1024,
  buildStoragePath: jest.fn((u: string, p: string, f: string) => u + '/' + p + '.' + f.split('.').pop()),
  isImageMime: jest.fn((m: string) => m.startsWith('image/')),
  isVideoMime: jest.fn((m: string) => m.startsWith('video/')),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const token = jwt.sign({ sub: 'me', role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: `Bearer ${token}` };

const authUser = { id: 'me', role: 'CASUAL' };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.user.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.id === 'me') return authUser;
    return null;
  });
});

// Helper: grant the authenticated user a BOOKED ticket for an event AND make
// that event live-eligible. Bond-room access requires both (the shared
// services/chatAccess gate checks ticket + PUBLISHED/COMPLETED status).
const grantTicket = (eventId: string, status: string = 'PUBLISHED') => {
  prisma.ticket.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.userId === 'me' && args?.where?.eventId === eventId) {
      return { id: 'ticket1', userId: 'me', eventId, status: 'BOOKED' };
    }
    return null;
  });
  prisma.event.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.id === eventId) {
      return { id: eventId, status };
    }
    return null;
  });
  prisma.ticket.findMany.mockImplementation(async (args: any) => {
    if (args?.where?.userId === 'me') {
      return [{ eventId }];
    }
    return [];
  });
};
describe('GET /v1/chat/rooms (listRooms)', () => {
  it('returns an empty room list when the user has no BOOKED tickets', async () => {
    prisma.ticket.findMany.mockResolvedValue([]);
    const res = await request(app).get('/v1/chat/rooms').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, rooms: [] });
  });

  it('returns ticket-gated bond rooms with event_ prefixed ids', async () => {
    prisma.ticket.findMany.mockResolvedValue([{ eventId: 'evt1' }, { eventId: 'evt2' }]);
    prisma.event.findMany.mockResolvedValue([
      {
        id: 'evt1',
        title: 'Global AI Summit 2026',
        description: 'AI conference',
        coverImageUrl: 'https://cdn.example.com/ai.jpg',
        date: new Date('2026-08-20T10:00:00Z'),
        location: 'Kigali Arena',
        category: 'AI CONFERENCE',
      },
    ]);
    const res = await request(app).get('/v1/chat/rooms').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.rooms).toHaveLength(1);
    expect(res.body.rooms[0].id).toBe('event_evt1');
    expect(res.body.rooms[0].name).toBe('Global AI Summit 2026');
    expect(res.body.rooms[0].eventId).toBe('evt1');
    expect(prisma.ticket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: 'me', status: 'BOOKED' }) }),
    );
  });
});

describe('GET /v1/chat/rooms/:roomId/messages (getRoomMessages)', () => {
  it('returns 403 when the user has no BOOKED ticket for the event', async () => {
    prisma.ticket.findFirst.mockResolvedValue(null);
    const res = await request(app).get('/v1/chat/rooms/event_evt1/messages').set(auth);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
  });

  it('returns 403 for a malformed roomId that is not event_ prefixed', async () => {
    const res = await request(app).get('/v1/chat/rooms/plain-room/messages').set(auth);
    expect(res.status).toBe(403);
  });

  it('returns recent history oldest->newest with a nextCursor', async () => {
    grantTicket('evt1');
    const now = new Date('2026-08-09T10:00:00Z');
    // Prisma orderBy createdAt: 'desc' returns newest first; the controller
    // reverses to oldest->newest for the client feed.
    prisma.message.findMany.mockResolvedValue([
      { id: 'm2', roomId: 'event_evt1', senderId: 'me', content: 'newer', messageType: 'TEXT', createdAt: new Date(now.getTime() - 1000), reactions: {} },
      { id: 'm1', roomId: 'event_evt1', senderId: 'user2', content: 'older', messageType: 'TEXT', createdAt: new Date(now.getTime() - 2000), reactions: {} },
    ]);
    const res = await request(app).get('/v1/chat/rooms/event_evt1/messages').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Reversed so oldest appears first in client feed
    expect(res.body.messages[0].id).toBe('m1');
    expect(res.body.messages[1].id).toBe('m2');
    expect(res.body.nextCursor).toBe(res.body.messages[0].createdAt);
  });

  it('passes the `before` cursor as an exclusive createdAt filter', async () => {
    grantTicket('evt1');
    prisma.message.findMany.mockResolvedValue([]);
    await request(app).get('/v1/chat/rooms/event_evt1/messages?before=2026-08-01T00%3A00%3A00Z').set(auth);
    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          roomId: 'event_evt1',
          createdAt: { lt: new Date('2026-08-01T00:00:00Z') },
        }),
      }),
    );
  });
});
describe('POST /v1/chat/rooms/:roomId/send (sendMessage)', () => {
  it('returns 403 when the user has no BOOKED ticket', async () => {
    prisma.ticket.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/send')
      .set(auth)
      .send({ content: 'hello' });
    expect(res.status).toBe(403);
  });

  it('rejects an invalid body (400) with empty content', async () => {
    grantTicket('evt1');
    const res = await request(app).post('/v1/chat/rooms/event_evt1/send').set(auth).send({ content: '' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Validation failed', details: expect.anything() });
  });

  it('rejects an attachment with a non-url url (400)', async () => {
    grantTicket('evt1');
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/send')
      .set(auth)
      .send({ content: 'pic', messageType: 'IMAGE', attachments: [{ type: 'image', url: 'not-a-url' }] });
    expect(res.status).toBe(400);
  });

  it('creates a TEXT message with empty reactions and no attachments', async () => {
    grantTicket('evt1');
    prisma.message.create.mockResolvedValue({
      id: 'm1', roomId: 'event_evt1', senderId: 'me', content: 'hello', messageType: 'TEXT',
      reactions: {}, createdAt: new Date('2026-08-09T10:00:00Z'),
      sender: { id: 'me', name: 'Me', username: 'me', avatarUrl: null },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/send')
      .set(auth)
      .send({ content: 'hello' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          roomId: 'event_evt1',
          senderId: 'me',
          content: 'hello',
          messageType: 'TEXT',
          reactions: {},
        }),
      }),
    );
  });

  it('persists media attachments when sending an IMAGE message', async () => {
    grantTicket('evt1');
    prisma.message.create.mockResolvedValue({
      id: 'm2', roomId: 'event_evt1', senderId: 'me', content: 'check this out', messageType: 'IMAGE',
      reactions: {},
      attachments: [
        { type: 'image', url: 'https://cdn.example.com/pic.jpg', thumbnailUrl: 'https://cdn.example.com/pic_thumb.jpg', width: 1200, height: 900 },
      ],
      createdAt: new Date('2026-08-09T10:00:00Z'),
      sender: { id: 'me', name: 'Me', username: 'me', avatarUrl: null },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/send')
      .set(auth)
      .send({
        content: 'check this out',
        messageType: 'IMAGE',
        attachments: [
          { type: 'image', url: 'https://cdn.example.com/pic.jpg', thumbnailUrl: 'https://cdn.example.com/pic_thumb.jpg', width: 1200, height: 900 },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body.message.attachments[0].type).toBe('image');
    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          attachments: expect.arrayContaining([expect.objectContaining({ url: 'https://cdn.example.com/pic.jpg' })]),
        }),
      }),
    );
  });
});
describe('POST /v1/chat/rooms/:roomId/messages/:messageId/reactions (toggleReaction)', () => {
  beforeEach(() => grantTicket('evt1'));

  it('returns 404 when the message does not exist in the room', async () => {
    prisma.message.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🎉', action: 'add' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message not found' });
  });

  it('rejects an unknown action (400)', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', reactions: {} });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🎉', action: 'spin' });
    expect(res.status).toBe(400);
  });

  it('adds the current user to the emoji list on action=add', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', reactions: {} });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', reactions: { '🎉': ['me'] },
      sender: { id: 'me', name: 'Me' },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🎉', action: 'add' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.reactions).toEqual({ '🎉': ['me'] });
    expect(prisma.message.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reactions: { '🎉': ['me'] } }) }),
    );
  });

  it('removes the current user and deletes the emoji key when the last user leaves', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', reactions: { '🔥': ['me', 'user2'] } });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', reactions: { '🔥': ['user2'] },
      sender: { id: 'me', name: 'Me' },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🔥', action: 'remove' });
    expect(res.status).toBe(200);
    expect(res.body.reactions['🔥']).toEqual(['user2']);

    // Last user removes -> key deleted entirely
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', reactions: { '🔥': ['me'] } });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', reactions: {},
      sender: { id: 'me', name: 'Me' },
    });
    const res2 = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🔥', action: 'remove' });
    expect(res2.status).toBe(200);
    expect(res2.body.reactions).toEqual({});
  });

  it('is idempotent: re-adding an already-reacted emoji does not duplicate', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', reactions: { '🎉': ['me'] } });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', reactions: { '🎉': ['me'] },
      sender: { id: 'me', name: 'Me' },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/reactions')
      .set(auth)
      .send({ emoji: '🎉', action: 'add' });
    expect(res.status).toBe(200);
    expect(res.body.reactions).toEqual({ '🎉': ['me'] });
  });
});
describe('POST /v1/chat/rooms/:roomId/messages/:messageId/polls/:pollId/vote (castPollVote)', () => {
  beforeEach(() => grantTicket('evt1'));

  const pollData = {
    id: 'poll1',
    question: 'Which event?',
    options: [
      { eventId: 'evt1', eventTitle: 'AI Summit', votesCount: 2, votedUserIds: ['user2', 'user3'] },
      { eventId: 'evt2', eventTitle: 'Cosplay Meetup', votesCount: 0, votedUserIds: [] },
    ],
    expiresAt: '2026-08-10T00:00:00Z',
  };

  it('returns 404 when the message has no poll data', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', pollData: null });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/polls/poll1/vote')
      .set(auth)
      .send({ selectedEventId: 'evt1' });
    expect(res.status).toBe(404);
  });

  it('casts a vote and increments the target option count', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', pollData });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', pollData: {
        ...pollData,
        options: [
          { ...pollData.options[0], votesCount: 3, votedUserIds: ['user2', 'user3', 'me'] },
          pollData.options[1],
        ],
      },
      sender: { id: 'me', name: 'Me' },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/polls/poll1/vote')
      .set(auth)
      .send({ selectedEventId: 'evt1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.updatedPoll.options[0].votesCount).toBe(3);
    expect(res.body.updatedPoll.options[0].votedUserIds).toContain('me');
  });

  it('switches a previous vote (single-choice semantics) when re-voting', async () => {
    const alreadyVotedPoll = {
      ...pollData,
      options: [
        { ...pollData.options[0], votesCount: 3, votedUserIds: ['user2', 'user3', 'me'] },
        pollData.options[1],
      ],
    };
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', pollData: alreadyVotedPoll });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', pollData: {
        ...alreadyVotedPoll,
        options: [
          { ...alreadyVotedPoll.options[0], votesCount: 2, votedUserIds: ['user2', 'user3'] },
          { ...alreadyVotedPoll.options[1], votesCount: 1, votedUserIds: ['me'] },
        ],
      },
      sender: { id: 'me', name: 'Me' },
    });
    const res = await request(app)
      .post('/v1/chat/rooms/event_evt1/messages/msg1/polls/poll1/vote')
      .set(auth)
      .send({ selectedEventId: 'evt2' });
    expect(res.status).toBe(200);
    // Previous option loses the user's vote...
    expect(res.body.updatedPoll.options[0].votedUserIds).not.toContain('me');
    // ...and the newly selected option gains it.
    expect(res.body.updatedPoll.options[1].votedUserIds).toContain('me');
    expect(res.body.updatedPoll.options[1].votesCount).toBe(1);
  });
});
describe('PATCH /v1/chat/rooms/:roomId/messages/:messageId (editMessage)', () => {
  beforeEach(() => grantTicket('evt1'));

  it('returns 403 when a non-owner tries to edit', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', senderId: 'someone-else' });
    const res = await request(app)
      .patch('/v1/chat/rooms/event_evt1/messages/msg1')
      .set(auth)
      .send({ content: 'hacked' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'You can only edit your own messages' });
  });

  it('returns 404 when the message does not exist', async () => {
    prisma.message.findFirst.mockResolvedValue(null);
    const res = await request(app)
      .patch('/v1/chat/rooms/event_evt1/messages/msg1')
      .set(auth)
      .send({ content: 'hello again' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message not found' });
  });

  it('rejects empty content (400)', async () => {
    const res = await request(app)
      .patch('/v1/chat/rooms/event_evt1/messages/msg1')
      .set(auth)
      .send({ content: '' });
    expect(res.status).toBe(400);
  });

  it('updates content and stamps isEdited/editedAt for the owner', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', senderId: 'me' });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', content: 'edited text', messageType: 'TEXT',
      isEdited: true, editedAt: new Date('2026-08-09T11:00:00Z'),
      sender: { id: 'me', name: 'Me', username: 'me', avatarUrl: null },
    });
    const res = await request(app)
      .patch('/v1/chat/rooms/event_evt1/messages/msg1')
      .set(auth)
      .send({ content: 'edited text' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message.content).toBe('edited text');
    expect(res.body.message.isEdited).toBe(true);
    expect(prisma.message.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ content: 'edited text', isEdited: true, editedAt: expect.any(Date) }),
      }),
    );
  });
});

describe('DELETE /v1/chat/rooms/:roomId/messages/:messageId (deleteMessage)', () => {
  beforeEach(() => grantTicket('evt1'));

  it('returns 403 when a non-owner tries to delete', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', senderId: 'someone-else' });
    const res = await request(app).delete('/v1/chat/rooms/event_evt1/messages/msg1').set(auth);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'You can only delete your own messages' });
  });

  it('returns 404 when the message does not exist', async () => {
    prisma.message.findFirst.mockResolvedValue(null);
    const res = await request(app).delete('/v1/chat/rooms/event_evt1/messages/msg1').set(auth);
    expect(res.status).toBe(404);
  });

  it('soft-deletes the owner\'s message with audit fields', async () => {
    prisma.message.findFirst.mockResolvedValue({ id: 'msg1', roomId: 'event_evt1', senderId: 'me' });
    prisma.message.update.mockResolvedValue({
      id: 'msg1', roomId: 'event_evt1', senderId: 'me', isSoftDeleted: true,
      deletedAt: new Date('2026-08-09T11:00:00Z'), deletedBy: 'me',
    });
    const res = await request(app).delete('/v1/chat/rooms/event_evt1/messages/msg1').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.messageId).toBe('msg1');
    expect(prisma.message.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isSoftDeleted: true, deletedBy: 'me', deletedAt: expect.any(Date) }),
      }),
    );
  });
});

describe('POST /v1/chat/media/upload-session (createMediaUploadSession)', () => {
  it('rejects an invalid mime type (400)', async () => {
    const res = await request(app)
      .post('/v1/chat/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'x.exe', mimeType: 'application/x-msdownload', fileSize: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid file type/);
  });

  it('rejects an oversized file (400)', async () => {
    const res = await request(app)
      .post('/v1/chat/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'big.jpg', mimeType: 'image/jpeg', fileSize: 100 * 1024 * 1024 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/File too large/);
  });

  it('returns a signed upload URL AND the path-scoped token for a valid request', async () => {
    const { supabaseAdmin } = require('../src/config/supabase');
    const fromMock = supabaseAdmin.storage.from();
    fromMock.createSignedUploadUrl.mockResolvedValue({
      data: {
        signedUrl: 'https://supabase.example.com/chat/me/abc.jpg?token=xyz',
        token: 'jwt-upload-token',
        path: 'chat/me/abc.jpg',
      },
      error: null,
    });
    const res = await request(app)
      .post('/v1/chat/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'pic.jpg', mimeType: 'image/jpeg', fileSize: 1024 });
    expect(res.status).toBe(200);
    expect(res.body.uploadUrl).toContain('supabase.example.com');
    expect(res.body.bucket).toBe('drexdel-media');
    // The token is part of the contract: the client must send it as
    // `Authorization: Bearer <token>` or Storage rejects the PUT.
    expect(res.body.token).toBe('jwt-upload-token');
  });

  it('still succeeds when Supabase omits the optional token', async () => {
    const { supabaseAdmin } = require('../src/config/supabase');
    const fromMock = supabaseAdmin.storage.from();
    fromMock.createSignedUploadUrl.mockResolvedValue({
      data: { signedUrl: 'https://supabase.example.com/chat/me/abc.jpg', path: 'chat/me/abc.jpg' },
      error: null,
    });
    const res = await request(app)
      .post('/v1/chat/media/upload-session')
      .set(auth)
      .send({ mediaType: 'IMAGE', filename: 'pic.jpg', mimeType: 'image/jpeg', fileSize: 1024 });
    expect(res.status).toBe(200);
    expect(res.body.uploadUrl).toBeDefined();
    expect(res.body.token).toBeUndefined();
  });
});