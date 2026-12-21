/**
 * PROJECT DREXDEL - CONVERSATIONS / DMs INTEGRATION TESTS
 * FILE: __tests__/conversation.test.ts
 *
 * Exercises the real Express app + conversationController with Prisma/Redis
 * mocked out. Auth is real (JWT signed with the env JWT_SECRET), so the full
 * requireAuth -> controller -> response path is validated.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    userFollow: { findMany: jest.fn(), findFirst: jest.fn() },
    conversation: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    conversationMember: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), createMany: jest.fn(), delete: jest.fn(), deleteMany: jest.fn(), findFirst: jest.fn() },
    message: { findMany: jest.fn(), create: jest.fn(), createMany: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn() },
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
// Realtime fan-out is asserted (broadcastToRoom + push), never delivered:
// the broker and push service are mocked so no socket/Expo call escapes.
jest.mock('../src/websocket/chatBroker', () => ({
  chatBroker: {
    broadcastToRoom: jest.fn().mockResolvedValue(undefined),
    broadcastToRooms: jest.fn().mockResolvedValue(undefined),
    initialize: jest.fn().mockResolvedValue(undefined),
    initialized: true,
    adapterStatus: 'disabled',
  },
}));
jest.mock('../src/services/pushService', () => ({
  sendPushToUser: jest.fn().mockResolvedValue(undefined),
}));
// Media upload depends on Supabase; mock it so loading the real app does not
// throw when SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are absent in the env.
jest.mock('../src/config/supabase', () => ({
  supabaseAdmin: {
    storage: { from: jest.fn().mockReturnValue({ upload: jest.fn(), getPublicUrl: jest.fn() }) },
    from: jest.fn().mockReturnValue({ select: jest.fn() }),
  },
  getSupabaseBucket: jest.fn().mockReturnValue('drexdel-media'),
  buildStoragePath: jest.fn((u: string, p: string, f: string) => u + '/' + p + '.' + f.split('.').pop()),
  isImageMime: jest.fn((m: string) => m.startsWith('image/')),
  isVideoMime: jest.fn((m: string) => m.startsWith('video/')),
}));


// eslint-disable-next-line @typescript-eslint/no-var-requires
const { app } = require('../src/app');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { chatBroker } = require('../src/websocket/chatBroker');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendPushToUser } = require('../src/services/pushService');

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const token = jwt.sign({ sub: 'me', role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: `Bearer ${token}` };

const authUser = { role: 'CASUAL' };
const peer = { id: 'peer1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false };

/**
 * requireAuth (middleware) calls prisma.user.findUnique to look up the
 * authenticated user's role BEFORE the controller runs. To avoid queue-order
 * issues with mockResolvedValueOnce, we use mockImplementation keyed on the
 * queried user id:
 *   - id === 'me'  → always returns authUser (satisfies requireAuth)
 *   - any other id → returns null by default; tests override via
 *     prisma.user.findUnique.mockResolvedValueOnce for peer lookups
 *
 * mockResolvedValueOnce values are consumed in FIFO order across ALL calls
 * (including requireAuth's), so tests must queue their peer value as the
 * LAST Once before the request so it survives the auth lookup.
 */
beforeEach(() => {
  jest.clearAllMocks();
  prisma.user.findUnique.mockImplementation(async (args: any) => {
    if (args?.where?.id === 'me') return authUser;
    return null;
  });
  // Default: the caller is a member; peer fan-out defaults to nobody so
  // pre-existing POST tests don't need per-test peer wiring.
  prisma.conversationMember.findUnique.mockResolvedValue({ userId: 'me', conversationId: 'conv1' } as any);
  prisma.conversationMember.findMany.mockResolvedValue([]);
});

describe('Direct messages endpoints', () => {
  it('rejects starting a DM with yourself (400)', async () => {
    const res = await request(app).post('/v1/conversations/dm').set(auth).send({ userId: 'me' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Cannot start a DM with yourself' });
  });

  it('returns 404 when the target user does not exist', async () => {
    // requireAuth hits findUnique for id='me' → gets authUser from impl.
    // Controller then calls findUnique for id='ghost' → impl returns null.
    const res = await request(app).post('/v1/conversations/dm').set(auth).send({ userId: 'ghost' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'User not found' });
  });

  it('returns 403 if a BLOCKED follow relationship exists', async () => {
    // Override impl to return peer for id='peer1'
    prisma.user.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.id === 'me') return authUser;
      if (args?.where?.id === 'peer1') return peer;
      return null;
    });
    prisma.userFollow.findFirst.mockResolvedValueOnce({ status: 'BLOCKED' });
    const res = await request(app).post('/v1/conversations/dm').set(auth).send({ userId: 'peer1' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Unable to message this user' });
  });

  it('creates a new DM conversation and returns the peer', async () => {
    prisma.user.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.id === 'me') return authUser;
      if (args?.where?.id === 'peer1') return peer;
      return null;
    });
    prisma.userFollow.findFirst.mockResolvedValueOnce(null);
    prisma.conversation.findUnique.mockResolvedValueOnce(null);
    prisma.conversation.create.mockResolvedValueOnce({
      id: 'conv1', type: 'DIRECT', pairKey: 'me:peer1', title: null,
      lastMessageAt: null, lastMessagePreview: null,
      members: [
        { userId: 'me', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
        { userId: 'peer1', user: peer },
      ],
    });
    const res = await request(app).post('/v1/conversations/dm').set(auth).send({ userId: 'peer1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.conversation.id).toBe('conv1');
    expect(res.body.conversation.peers[0]).toEqual(peer);
    expect(prisma.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'DIRECT', pairKey: 'me:peer1' }) }),
    );
  });


    it('is idempotent: a second start returns the SAME conversation (pairKey lookup)', async () => {
    prisma.user.findUnique.mockImplementation(async (args: any) => {
      if (args?.where?.id === 'me') return authUser;
      if (args?.where?.id === 'peer1') return peer;
      return null;
    });
    prisma.userFollow.findFirst.mockResolvedValueOnce(null);
    prisma.conversation.findUnique.mockResolvedValueOnce({
      id: 'conv1', type: 'DIRECT', pairKey: 'me:peer1', title: null,
      lastMessageAt: null, lastMessagePreview: null,
      members: [
        { userId: 'me', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
        { userId: 'peer1', user: peer },
      ],
    });
    const res = await request(app).post('/v1/conversations/dm').set(auth).send({ userId: 'peer1' });
    expect(res.status).toBe(200);
    expect(res.body.conversation.id).toBe('conv1');
    expect(prisma.conversation.create).not.toHaveBeenCalled();
  });
});

describe('Conversation inbox + messages', () => {
  it('returns the user inbox (GET /v1/conversations)', async () => {
    prisma.conversationMember.findMany.mockResolvedValueOnce([
      {
        userId: 'me', lastReadAt: null, muted: false,
        conversation: {
          id: 'conv1', type: 'DIRECT', title: null,
          lastMessageAt: new Date('2026-01-01T00:00:00Z'), lastMessagePreview: 'hi',
          members: [
            { userId: 'me', user: { id: 'me', name: 'Me', username: null, avatarUrl: null, isVerified: false } },
            { userId: 'peer1', user: peer },
          ],
        },
      },
    ]);
    const res = await request(app).get('/v1/conversations').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.conversations[0].id).toBe('conv1');
    expect(res.body.conversations[0].peers[0].id).toBe('peer1');
    expect(res.body.conversations[0].unreadHint).toBe(1);
  });

  it('denies messages for a conversation the user is not a member of (403)', async () => {
    prisma.conversationMember.findUnique.mockResolvedValueOnce(null);
    const res = await request(app).get('/v1/conversations/ghost/messages').set(auth);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Access denied' });
  });

  it('returns history when the user is a member', async () => {
    prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'conv1', lastReadAt: null, muted: false, joinedAt: new Date() });
    prisma.message.findMany.mockResolvedValueOnce([
      { id: 'm1', conversationId: 'conv1', senderId: 'peer1', content: 'hello', messageType: 'TEXT', createdAt: new Date('2026-01-01T00:00:00Z'), sender: { id: 'peer1', name: 'Sam', username: 'sam', avatarUrl: null } },
    ]);
    const res = await request(app).get('/v1/conversations/conv1/messages').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.messages.length).toBe(1);
    expect(res.body.messages[0].content).toBe('hello');
  });

  it('creates a DM message and updates the conversation (POST)', async () => {
    prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'conv1', lastReadAt: null, muted: false, joinedAt: new Date() });
    prisma.message.create.mockResolvedValueOnce({
      id: 'm2', conversationId: 'conv1', senderId: 'me', content: 'hey', messageType: 'TEXT',
      createdAt: new Date(), deliveredAt: new Date(), sender: { id: 'me', name: 'Me' },
    });
    prisma.conversation.update.mockResolvedValue({});
    prisma.conversationMember.update.mockResolvedValue({});
    const res = await request(app).post('/v1/conversations/conv1/messages').set(auth).send({ content: 'hey' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.message.content).toBe('hey');
    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ conversationId: 'conv1', senderId: 'me', content: 'hey' }) }),
    );
  });

  it('REST send fans out new_dm + per-peer inbox update + push (device flow)', async () => {
      prisma.message.create.mockResolvedValueOnce({
        id: 'm3', conversationId: 'conv1', senderId: 'me', content: 'hello device', messageType: 'TEXT',
        createdAt: new Date('2026-01-02T10:01:00Z'),
        sender: { id: 'me', name: 'Me', username: 'me', avatarUrl: null },
      });
      prisma.conversationMember.findMany.mockResolvedValueOnce([{ userId: 'peer1' }]);
      chatBroker.broadcastToRoom.mockClear();
      (sendPushToUser as jest.Mock).mockClear();
      const res = await request(app).post('/v1/conversations/conv1/messages').set(auth).send({ content: 'hello device' });
      expect(res.status).toBe(201);
      // Thread room for open-thread sockets ...
      expect(chatBroker.broadcastToRoom).toHaveBeenCalledWith('dm_conv1', 'new_dm', expect.objectContaining({ id: 'm3' }));
      // ... plus the inbox channel the recipient's device listens on even
      // with no thread open (socket auto-joins user_<id> on connect).
      expect(chatBroker.broadcastToRoom).toHaveBeenCalledWith(
        'user_peer1',
        'dm_inbox_update',
        expect.objectContaining({ conversationId: 'conv1', lastMessagePreview: 'hello device' }),
      );
      // ... plus a push so a backgrounded/killed app still hears the message.
      expect(sendPushToUser).toHaveBeenCalledWith(
        'peer1',
        expect.objectContaining({ data: expect.objectContaining({ type: 'new_dm', conversationId: 'conv1', messageId: 'm3' }) }),
      );
    });

    it('markRead persists read state and fans out a read_receipt', async () => {
      chatBroker.broadcastToRoom.mockClear();
      const res = await request(app).post('/v1/conversations/conv1/read').set(auth).send({});
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(prisma.conversationMember.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { conversationId_userId: { conversationId: 'conv1', userId: 'me' } } }),
      );
      expect(prisma.message.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ conversationId: 'conv1' }) }),
      );
      expect(chatBroker.broadcastToRoom).toHaveBeenCalledWith(
        'dm_conv1',
        'read_receipt',
        expect.objectContaining({ conversationId: 'conv1', userId: 'me' }),
      );
  });
});


﻿
describe('Group conversation endpoints', () => {
  const member1 = { id: 'member1', name: 'Sam', username: 'sam', avatarUrl: null, isVerified: false };
  const member2 = { id: 'member2', name: 'Rex', username: 'rex', avatarUrl: null, isVerified: false };

  describe('POST /v1/conversations/group', () => {
    it('creates a group with ADMIN + MEMBER roles (201)', async () => {
      prisma.user.findMany.mockResolvedValueOnce([member1]);
      prisma.userFollow.findFirst.mockResolvedValueOnce(null);
      prisma.conversation.create.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Crew', description: 'A crew', avatarUrl: null, isPublic: false, createdBy: 'me', lastMessageAt: null, lastMessagePreview: null,
        members: [
          { userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
          { userId: 'member1', role: 'MEMBER', user: member1 },
        ],
      });
      prisma.message.create.mockResolvedValueOnce({ id: 'sys1', conversationId: 'group1', senderId: 'me', content: 'Group created', messageType: 'SYSTEM', createdAt: new Date() });

      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: 'Crew', description: 'A crew', memberIds: ['member1'], isPublic: false });
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.conversation.type).toBe('GROUP');
      expect(res.body.conversation.title).toBe('Crew');
      const roles = res.body.conversation.members.map((m: any) => ({ userId: m.userId, role: m.role }));
      expect(roles).toContainEqual({ userId: 'me', role: 'ADMIN' });
      expect(roles).toContainEqual({ userId: 'member1', role: 'MEMBER' });
    });

    it('returns 404 if a member id does not exist', async () => {
      prisma.user.findMany.mockResolvedValueOnce([]);
      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: 'Crew', memberIds: ['ghost'] });
      expect(res.status).toBe(404);
      expect(res.body.error).toMatch(/not found/);
    });

    it('returns 403 if the creator is BLOCKED with an invitee', async () => {
      prisma.user.findMany.mockResolvedValueOnce([member1]);
      prisma.userFollow.findFirst.mockResolvedValueOnce({ id: 'blk', status: 'BLOCKED', followerId: 'me', followeeId: 'member1' });
      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: 'Crew', memberIds: ['member1'] });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/blocked/);
    });

    it('rejects an empty title (400)', async () => {
      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: '' });
      expect(res.status).toBe(400);
    });

    it('rejects an over-long title (400)', async () => {
      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: 'x'.repeat(121) });
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /v1/conversations/:id', () => {
    it('returns 403 for a non-admin member', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER' });
      const res = await request(app).patch('/v1/conversations/group1').set(auth).send({ title: 'Renamed' });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/admin/);
    });

    it('updates the title for an admin (200)', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversation.update.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Renamed', description: null, avatarUrl: null, isPublic: false, createdBy: 'me', lastMessageAt: null, lastMessagePreview: null,
        members: [{ userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } }],
      });
      const res = await request(app).patch('/v1/conversations/group1').set(auth).send({ title: 'Renamed' });
      expect(res.status).toBe(200);
      expect(res.body.conversation.title).toBe('Renamed');
      expect(prisma.conversation.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'group1' }, data: expect.objectContaining({ title: 'Renamed' }) }));
    });

    it('returns 403 for a non-member', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce(null);
      const res = await request(app).patch('/v1/conversations/group1').set(auth).send({ title: 'Renamed' });
      expect(res.status).toBe(403);
    });
  });

  describe('POST /v1/conversations/:id/members', () => {
    it('returns 403 for a non-admin', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER' });
      const res = await request(app).post('/v1/conversations/group1/members').set(auth).send({ userIds: ['member2'] });
      expect(res.status).toBe(403);
    });

    it('returns 400 if all target users are already members', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversationMember.findMany.mockResolvedValueOnce([{ userId: 'member2' }]);
      const res = await request(app).post('/v1/conversations/group1/members').set(auth).send({ userIds: ['member2'] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/already members/);
    });

    it('returns 404 if a target user id does not exist', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversationMember.findMany.mockResolvedValueOnce([]);
      prisma.user.findMany.mockResolvedValueOnce([]);
      const res = await request(app).post('/v1/conversations/group1/members').set(auth).send({ userIds: ['ghost'] });
      expect(res.status).toBe(404);
    });

    it('adds new members (200)', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversationMember.findMany.mockResolvedValueOnce([]);
      prisma.user.findMany.mockResolvedValueOnce([member2]);
      prisma.userFollow.findFirst.mockResolvedValueOnce(null);
      prisma.conversationMember.createMany.mockResolvedValueOnce({ count: 1 });
      prisma.message.createMany.mockResolvedValueOnce({ count: 1 });
      prisma.conversation.findUnique.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP',
        members: [
          { userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
          { userId: 'member2', role: 'MEMBER', user: member2 },
        ],
      });
      const res = await request(app).post('/v1/conversations/group1/members').set(auth).send({ userIds: ['member2'] });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.members.map((m: any) => m.userId)).toContain('member2');
    });
  });

  describe('DELETE /v1/conversations/:id/members/:userId', () => {
    it('returns 400 if trying to remove yourself (must leave)', async () => {
      const res = await request(app).delete('/v1/conversations/group1/members/me').set(auth);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/leave group/);
    });

    it('returns 403 for a non-admin', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER' })
        .mockResolvedValueOnce({ userId: 'target1', conversationId: 'group1', user: { id: 'target1', name: 'Target', username: 'target', avatarUrl: null, isVerified: false } });
      const res = await request(app).delete('/v1/conversations/group1/members/target1').set(auth);
      expect(res.status).toBe(403);
    });

    it('returns 404 for a non-existent member', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce(null);
      const res = await request(app).delete('/v1/conversations/group1/members/missing').set(auth);
      expect(res.status).toBe(404);
    });

    it('removes a member for an admin (200)', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce({ userId: 'target1', conversationId: 'group1', user: { id: 'target1', name: 'Target', username: 'target', avatarUrl: null, isVerified: false } });
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 'sys2', conversationId: 'group1', senderId: 'me', content: 'Target was removed from the group', messageType: 'SYSTEM', createdAt: new Date() });
      const res = await request(app).delete('/v1/conversations/group1/members/target1').set(auth);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(prisma.conversationMember.delete).toHaveBeenCalledWith({ where: { conversationId_userId: { conversationId: 'group1', userId: 'target1' } } });
    });
  });

  describe('POST /v1/conversations/:id/leave', () => {
    it('returns 403 for a non-member', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce(null);
      const res = await request(app).post('/v1/conversations/group1/leave').set(auth);
      expect(res.status).toBe(403);
    });

    it('allows a member to leave (200)', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER', user: { id: 'me', name: 'Me' } });
      prisma.conversation.findUnique.mockResolvedValueOnce({ id: 'group1', type: 'GROUP', members: [{ userId: 'other', role: 'ADMIN' }] });
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 'm-left', conversationId: 'group1', senderId: 'me', content: 'Me left the group', messageType: 'SYSTEM', createdAt: new Date() });
      const res = await request(app).post('/v1/conversations/group1/leave').set(auth);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(prisma.conversationMember.delete).toHaveBeenCalledWith({ where: { conversationId_userId: { conversationId: 'group1', userId: 'me' } } });
    });

    it('promotes a new admin when the last admin leaves (system message emitted)', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN', user: { id: 'me', name: 'Me' } });
      prisma.conversation.findUnique.mockResolvedValueOnce({ id: 'group1', type: 'GROUP', members: [{ userId: 'me', role: 'ADMIN' }] });
      // transaction body (tx === prisma), in call order:
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create
        .mockResolvedValueOnce({ id: 's1', conversationId: 'group1', senderId: 'me', content: 'Group dissolved (last admin left)', messageType: 'SYSTEM', createdAt: new Date() })
        .mockResolvedValueOnce({ id: 's2', conversationId: 'group1', senderId: 'me', content: 'Sam is now a group admin', messageType: 'SYSTEM', createdAt: new Date() });
      prisma.conversationMember.findFirst.mockResolvedValueOnce({ id: 'cm2', userId: 'member2', role: 'MEMBER', user: member1 });
      prisma.conversationMember.update.mockResolvedValueOnce({});
      const res = await request(app).post('/v1/conversations/group1/leave').set(auth);
      expect(res.status).toBe(200);
      expect(prisma.conversationMember.findFirst).toHaveBeenCalled();
      expect(prisma.conversationMember.update).toHaveBeenCalledWith(expect.objectContaining({ data: { role: 'ADMIN' } }));
      expect(prisma.message.create).toHaveBeenCalledTimes(2);
    });
  });

  describe('POST /v1/conversations/:id/members/:userId/admin', () => {
    it('returns 400 for self-transfer', async () => {
      const res = await request(app).post('/v1/conversations/group1/members/me/admin').set(auth);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/yourself/);
    });

    it('returns 403 for a non-admin', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER' });
      const res = await request(app).post('/v1/conversations/group1/members/target1/admin').set(auth);
      expect(res.status).toBe(403);
    });

    it('returns 404 when the target user is not a member', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce(null);
      const res = await request(app).post('/v1/conversations/group1/members/ghost/admin').set(auth);
      expect(res.status).toBe(404);
    });

    it('transfers admin to a member (200)', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce({ userId: 'target1', conversationId: 'group1', role: 'MEMBER', user: { id: 'target1', name: 'Target', username: 'target', avatarUrl: null, isVerified: false } });
      prisma.conversationMember.update.mockResolvedValueOnce({}).mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 's3', conversationId: 'group1', senderId: 'me', content: 'Target is now a group admin', messageType: 'SYSTEM', createdAt: new Date() });
      const res = await request(app).post('/v1/conversations/group1/members/target1/admin').set(auth);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(prisma.conversationMember.update).toHaveBeenCalledWith(expect.objectContaining({ where: { conversationId_userId: { conversationId: 'group1', userId: 'target1' } }, data: { role: 'ADMIN' } }));
    });
  });

  describe('DELETE /v1/conversations/:id', () => {
    it('returns 403 for a non-admin', async () => {
      prisma.conversation.findUnique.mockResolvedValueOnce({ id: 'group1', type: 'GROUP', members: [{ userId: 'me', role: 'MEMBER' }] });
      const res = await request(app).delete('/v1/conversations/group1').set(auth);
      expect(res.status).toBe(403);
    });

    it('returns 404 for a non-existent group', async () => {
      prisma.conversation.findUnique.mockResolvedValueOnce(null);
      const res = await request(app).delete('/v1/conversations/nonexistent').set(auth);
      expect(res.status).toBe(404);
    });

    it('returns 404 when dissolving a DIRECT conversation', async () => {
      prisma.conversation.findUnique.mockResolvedValueOnce({ id: 'conv1', type: 'DIRECT', members: [{ userId: 'me', role: 'ADMIN' }] });
      const res = await request(app).delete('/v1/conversations/conv1').set(auth);
      expect(res.status).toBe(404);
    });

    it('dissolves a group for an admin (200)', async () => {
      prisma.conversation.findUnique.mockResolvedValueOnce({ id: 'group1', type: 'GROUP', members: [{ userId: 'me', role: 'ADMIN' }] });
      // transaction body (tx === prisma)
      prisma.message.deleteMany.mockResolvedValueOnce({ count: 5 });
      prisma.conversationMember.deleteMany.mockResolvedValueOnce({ count: 3 });
      prisma.conversation.delete.mockResolvedValueOnce({});
      const res = await request(app).delete('/v1/conversations/group1').set(auth);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(prisma.conversation.delete).toHaveBeenCalledWith({ where: { id: 'group1' } });
    });
  });

  describe('Group realtime + notification fan-out', () => {
    // Each group lifecycle op must reach members who are NOT sitting in the
    // `dm_<id>` thread room: the event is emitted once to a UNION of the room
    // and every member's auto-joined `user_<id>` channel (broadcastToRooms
    // dedupes sockets present in both), and high-value changes also push.
    beforeEach(() => {
      chatBroker.broadcastToRooms.mockClear();
      (sendPushToUser as jest.Mock).mockClear();
    });

    it('createGroup: fans out to every member channel (the room is empty!) and pushes invitees, not the creator', async () => {
      prisma.user.findMany.mockResolvedValueOnce([member1]);
      prisma.userFollow.findFirst.mockResolvedValueOnce(null);
      prisma.conversation.create.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Crew', description: null, avatarUrl: null, isPublic: false, createdBy: 'me', lastMessageAt: null, lastMessagePreview: null,
        members: [
          { userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
          { userId: 'member1', role: 'MEMBER', user: member1 },
        ],
      });
      prisma.message.create.mockResolvedValueOnce({ id: 'sys1', conversationId: 'group1', senderId: 'me', content: 'Group "Crew" created', messageType: 'SYSTEM', createdAt: new Date() });

      const res = await request(app).post('/v1/conversations/group').set(auth).send({ title: 'Crew', memberIds: ['member1'] });
      expect(res.status).toBe(201);
      // No socket can be in dm_group1 yet — the personal channels are the
      // only devices that can receive this event.
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_member1'],
        'group_created',
        expect.objectContaining({ conversationId: 'group1', title: 'Crew' }),
      );
      expect(sendPushToUser).toHaveBeenCalledTimes(1);
      expect(sendPushToUser).toHaveBeenCalledWith(
        'member1',
        expect.objectContaining({
          title: '👥 New group',
          data: expect.objectContaining({ type: 'group_created', conversationId: 'group1' }),
        }),
      );
      const pushedTo = (sendPushToUser as jest.Mock).mock.calls.map((c: any) => c[0]);
      expect(pushedTo).not.toContain('me');
    });

    it('updateGroup: fans out to member channels without waking devices (no push)', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversation.update.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Renamed', description: null, avatarUrl: null, isPublic: false, createdBy: 'me', lastMessageAt: null, lastMessagePreview: null,
        members: [
          { userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
          { userId: 'member1', role: 'MEMBER', user: member1 },
        ],
      });

      const res = await request(app).patch('/v1/conversations/group1').set(auth).send({ title: 'Renamed' });
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_member1'],
        'group_updated',
        expect.objectContaining({ conversationId: 'group1', title: 'Renamed' }),
      );
      // Cosmetic change: realtime yes, device wake no.
      expect(sendPushToUser).not.toHaveBeenCalled();
    });

    it('addMembers: reaches NEW members on their personal channel (they are not in the room) and pushes only them', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' });
      prisma.conversationMember.findMany.mockResolvedValueOnce([]);
      prisma.user.findMany.mockResolvedValueOnce([member2]);
      prisma.userFollow.findFirst.mockResolvedValueOnce(null);
      prisma.conversationMember.createMany.mockResolvedValueOnce({ count: 1 });
      prisma.message.createMany.mockResolvedValueOnce({ count: 1 });
      prisma.conversation.findUnique.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Crew',
        members: [
          { userId: 'me', role: 'ADMIN', user: { id: 'me', name: 'Me', username: 'me', avatarUrl: null, isVerified: false } },
          { userId: 'member2', role: 'MEMBER', user: member2 },
        ],
      });

      const res = await request(app).post('/v1/conversations/group1/members').set(auth).send({ userIds: ['member2'] });
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_member2'],
        'member_added',
        expect.objectContaining({ conversationId: 'group1' }),
      );
      expect(sendPushToUser).toHaveBeenCalledTimes(1);
      expect(sendPushToUser).toHaveBeenCalledWith(
        'member2',
        expect.objectContaining({
          body: 'You were added to "Crew"',
          data: expect.objectContaining({ type: 'member_added', conversationId: 'group1' }),
        }),
      );
      const pushedTo = (sendPushToUser as jest.Mock).mock.calls.map((c: any) => c[0]);
      expect(pushedTo).not.toContain('me');
    });

    it('removeMember: delivers member_removed to the removed user channel and pushes them the title-bearing notice', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce({
          userId: 'target1', conversationId: 'group1',
          user: { id: 'target1', name: 'Target', username: 'target', avatarUrl: null, isVerified: false },
          conversation: { title: 'Crew' },
        });
      // Roster snapshot taken BEFORE the delete includes the removed user.
      prisma.conversationMember.findMany.mockResolvedValueOnce([
        { userId: 'me' }, { userId: 'target1' }, { userId: 'member1' },
      ]);
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 'sys2', conversationId: 'group1', senderId: 'me', content: 'Target was removed from the group', messageType: 'SYSTEM', createdAt: new Date() });

      const res = await request(app).delete('/v1/conversations/group1/members/target1').set(auth);
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_target1', 'user_member1'],
        'member_removed',
        { conversationId: 'group1', userId: 'target1' },
      );
      expect(sendPushToUser).toHaveBeenCalledTimes(1);
      expect(sendPushToUser).toHaveBeenCalledWith(
        'target1',
        expect.objectContaining({
          body: 'You were removed from "Crew"',
          data: expect.objectContaining({ type: 'member_removed', conversationId: 'group1' }),
        }),
      );
    });

    it('leaveGroup: fans member_removed to the leaver AND remaining members, with no push', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER', user: { id: 'me', name: 'Me' } });
      prisma.conversation.findUnique.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP',
        members: [
          { userId: 'me', role: 'MEMBER' },
          { userId: 'other', role: 'ADMIN' },
        ],
      });
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 'm-left', conversationId: 'group1', senderId: 'me', content: 'Me left the group', messageType: 'SYSTEM', createdAt: new Date() });

      const res = await request(app).post('/v1/conversations/group1/leave').set(auth);
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_other'],
        'member_removed',
        { conversationId: 'group1', userId: 'me' },
      );
      // Roster change only — the actor initiated it, everyone else syncs via
      // their personal channel; no device wake.
      expect(sendPushToUser).not.toHaveBeenCalled();
    });

    it('leaveGroup: last admin with no successor emits group_dissolved (conversation deleted), not member_removed', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN', user: { id: 'me', name: 'Me' } });
      prisma.conversation.findUnique.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP',
        members: [
          { userId: 'me', role: 'ADMIN' },
          { userId: 'member1', role: 'MEMBER' },
        ],
      });
      prisma.conversationMember.delete.mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 's1', conversationId: 'group1', senderId: 'me', content: 'Group dissolved (last admin left)', messageType: 'SYSTEM', createdAt: new Date() });
      // findFirst (next-admin candidate) stays unset -> undefined -> deleted.
      prisma.conversation.delete.mockResolvedValueOnce({});

      const res = await request(app).post('/v1/conversations/group1/leave').set(auth);
      expect(res.status).toBe(200);
      expect(prisma.conversation.delete).toHaveBeenCalledWith({ where: { id: 'group1' } });
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_member1'],
        'group_dissolved',
        { conversationId: 'group1' },
      );
      expect(chatBroker.broadcastToRooms).not.toHaveBeenCalledWith(
        expect.anything(),
        'member_removed',
        expect.anything(),
      );
      expect(sendPushToUser).not.toHaveBeenCalled();
    });

    it('transferAdmin: fans admin_transferred to all members and pushes only the new admin', async () => {
      prisma.conversationMember.findUnique
        .mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'ADMIN' })
        .mockResolvedValueOnce({
          userId: 'target1', conversationId: 'group1', role: 'MEMBER',
          user: { id: 'target1', name: 'Target', username: 'target', avatarUrl: null, isVerified: false },
          conversation: { title: 'Crew' },
        });
      prisma.conversationMember.findMany.mockResolvedValueOnce([
        { userId: 'me' }, { userId: 'target1' }, { userId: 'member1' },
      ]);
      prisma.conversationMember.update.mockResolvedValueOnce({}).mockResolvedValueOnce({});
      prisma.message.create.mockResolvedValueOnce({ id: 's3', conversationId: 'group1', senderId: 'me', content: 'Target is now a group admin', messageType: 'SYSTEM', createdAt: new Date() });

      const res = await request(app).post('/v1/conversations/group1/members/target1/admin').set(auth);
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_target1', 'user_member1'],
        'admin_transferred',
        { conversationId: 'group1', newAdminId: 'target1' },
      );
      expect(sendPushToUser).toHaveBeenCalledTimes(1);
      expect(sendPushToUser).toHaveBeenCalledWith(
        'target1',
        expect.objectContaining({
          body: 'You are now an admin of "Crew"',
          data: expect.objectContaining({ type: 'admin_transferred', conversationId: 'group1' }),
        }),
      );
    });

    it('dissolveGroup: fans group_dissolved to every member channel and pushes all members except the actor', async () => {
      prisma.conversation.findUnique.mockResolvedValueOnce({
        id: 'group1', type: 'GROUP', title: 'Crew',
        members: [
          { userId: 'me', role: 'ADMIN' },
          { userId: 'member1', role: 'MEMBER' },
          { userId: 'member2', role: 'MEMBER' },
        ],
      });
      prisma.message.deleteMany.mockResolvedValueOnce({ count: 5 });
      prisma.conversationMember.deleteMany.mockResolvedValueOnce({ count: 3 });
      prisma.conversation.delete.mockResolvedValueOnce({});

      const res = await request(app).delete('/v1/conversations/group1').set(auth);
      expect(res.status).toBe(200);
      expect(chatBroker.broadcastToRooms).toHaveBeenCalledWith(
        ['dm_group1', 'user_me', 'user_member1', 'user_member2'],
        'group_dissolved',
        { conversationId: 'group1' },
      );
      expect(sendPushToUser).toHaveBeenCalledTimes(2);
      expect(sendPushToUser).toHaveBeenCalledWith(
        'member1',
        expect.objectContaining({
          title: '👥 Group dissolved',
          data: expect.objectContaining({ type: 'group_dissolved', conversationId: 'group1' }),
        }),
      );
      expect(sendPushToUser).toHaveBeenCalledWith('member2', expect.anything());
      const pushedTo = (sendPushToUser as jest.Mock).mock.calls.map((c: any) => c[0]);
      expect(pushedTo).not.toContain('me');
    });

    it('authorization failure emits nothing: no room broadcast, no personal fan-out, no push', async () => {
      prisma.conversationMember.findUnique.mockResolvedValueOnce({ userId: 'me', conversationId: 'group1', role: 'MEMBER' });
      const res = await request(app).patch('/v1/conversations/group1').set(auth).send({ title: 'Nope' });
      expect(res.status).toBe(403);
      expect(chatBroker.broadcastToRoom).not.toHaveBeenCalled();
      expect(chatBroker.broadcastToRooms).not.toHaveBeenCalled();
      expect(sendPushToUser).not.toHaveBeenCalled();
    });
  });
});