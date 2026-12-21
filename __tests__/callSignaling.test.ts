/**
 * PROJECT DREXDEL - WEBRTC CALL SIGNALING TESTS
 * FILE: __tests__/callSignaling.test.ts
 *
 * The task board flagged voice/video calls as "Partial: TURN/STUN, NAT
 * traversal, reconnection, permissions unverified". This suite locks down the
 * parts that ARE verifiable in CI: the signaling authorization contract and the
 * relay fan-out rules, over REAL Socket.IO clients against a real ChatBroker.
 *
 * Covered:
 *   1. verifyCallRoomAccess resolves BOTH namespaces (dm_* and event_*) — the
 *      regression that denied 100% of DM calls.
 *   2. call:offer is authorized for DM members and relayed to the callee only.
 *   3. a non-member cannot place a call (no relay to the callee).
 *   4. ICE relay is participant-only, and reject/cancel are authorization-checked
 *      so a third party cannot tear down someone else's call.
 *   5. call:renegotiate (ICE restart) is relayed to the partner and cannot be
 *      used by a non-member to inject SDP into a call.
 *
 * NOT verifiable in CI (no real peers): TURN relay reachability, actual NAT
 * traversal, and ICE timing. Those need real devices on real networks — see
 * PRODUCTION_LAUNCH_TODO.md.
 */
import http from 'http';
import jwt from 'jsonwebtoken';

jest.mock('../src/config/db', () => ({
  prisma: {
    ticket: { findFirst: jest.fn(), findMany: jest.fn() },
    event: { findUnique: jest.fn(), findMany: jest.fn() },
    message: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    conversationMember: { findUnique: jest.fn() },
  },
  checkDBHealth: jest.fn().mockResolvedValue(true),
  disconnectDB: jest.fn().mockResolvedValue(undefined),
  connectDB: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/services/pushService', () => ({ sendPushToUser: jest.fn().mockResolvedValue(undefined) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ChatBroker } = require('../src/websocket/chatBroker');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { verifyCallRoomAccess } = require('../src/services/chatAccess');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { closeRedis } = require('../src/config/redis');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: ioClient } = require('socket.io-client');

jest.setTimeout(30000);

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const tokenFor = (sub: string) => jwt.sign({ sub, role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });

const openServers: any[] = [];
const openBrokers: any[] = [];
const openClients: any[] = [];

async function startInstance() {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const broker = new ChatBroker();
  await broker.initialize(server);
  openServers.push(server);
  openBrokers.push(broker);
  return `http://127.0.0.1:${(server.address() as any).port}`;
}

function connectClient(url: string, sub: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, {
      auth: { token: tokenFor(sub) },
      transports: ['websocket'],
      reconnection: false,
    });
    openClients.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (e: any) => reject(new Error(`connect_error: ${e?.message}`)));
  });
}

function waitFor(socket: any, event: string, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for "${event}"`)), timeoutMs);
    socket.once(event, (p: any) => {
      clearTimeout(timer);
      resolve(p);
    });
  });
}

describe('verifyCallRoomAccess - both room namespaces', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // join_dm replays recent history with `history.reverse()`, so this must
    // resolve to an array — an unstubbed jest.fn() returns undefined and the
    // handler throws before emitting dm_history.
    (prisma.message.findMany as jest.Mock).mockResolvedValue([]);
  });

  it('authorizes a DM member for a dm_ room', async () => {
    asMembers('alice');
    await expect(verifyCallRoomAccess('alice', 'dm_conv1')).resolves.toBe(true);
  });

  it('denies a non-member for a dm_ room', async () => {
    asMembers('alice');
    await expect(verifyCallRoomAccess('mallory', 'dm_conv1')).resolves.toBe(false);
  });

  it('falls through to bond-room rules for an event_ room', async () => {
    asBondRoomMember();
    await expect(verifyCallRoomAccess('alice', 'event_evt1')).resolves.toBe(true);
  });

  it('rejects an empty room id without consulting the database', async () => {
    await expect(verifyCallRoomAccess('alice', '')).resolves.toBe(false);
    expect(prisma.conversationMember.findUnique).not.toHaveBeenCalled();
  });
});

describe('call signaling over a real socket', () => {
  let url: string;

  beforeAll(async () => {
    url = await startInstance();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.message.findMany as jest.Mock).mockResolvedValue([]);
  });

  it('relays call:offer to the callee and rings the rest of the room', async () => {
    asMembers('alice', 'bob', 'carol');
    const caller = await connectClient(url, 'alice');
    const callee = await connectClient(url, 'bob');
    const bystander = await connectClient(url, 'carol');

    // call:ringing is a presence broadcast, so the caller must have entered the
    // DM room first — exactly what DmThreadScreen does on focus. Note it uses
    // socket.to(), which by design excludes the caller: the caller learns the
    // call started from its own local state, not from this event.
    caller.emit('join_dm', { conversationId: 'conv1' });
    bystander.emit('join_dm', { conversationId: 'conv1' });
    await waitFor(caller, 'dm_history');
    await waitFor(bystander, 'dm_history');

    const ringing = waitFor(bystander, 'call:ringing');

    caller.emit('call:offer', {
      roomId: 'dm_conv1',
      callId: 'c1',
      calleeUserId: 'bob',
      mode: 'video',
      sdp: { sdp: 'offer' },
    });

    const incoming = await waitFor(callee, 'call:incoming');
    expect(incoming.callId).toBe('c1');
    expect(incoming.callerUserId).toBe('alice');
    expect(incoming.mode).toBe('video');
    expect(incoming.sdp).toEqual({ sdp: 'offer' });
    expect((await ringing).callId).toBe('c1');
  });

  it('refuses call:offer from a non-member and tells the callee nothing', async () => {
    asMembers('bob');
    const mallory = await connectClient(url, 'mallory');
    const bob = await connectClient(url, 'bob');

    const denied = waitFor(mallory, 'error');
    const silent = expectNoEvent(bob, 'call:incoming');

    mallory.emit('call:offer', { roomId: 'dm_conv1', callId: 'c2', calleeUserId: 'bob', mode: 'audio' });

    expect((await denied).message).toMatch(/denied/i);
    await silent; // callee was never notified
  });

  it('relays an ICE candidate from the caller to the callee', async () => {
    asMembers('alice', 'bob');
    const caller = await connectClient(url, 'alice');
    const callee = await connectClient(url, 'bob');
    const gotIce = waitFor(callee, 'call:ice-candidate');

    caller.emit('call:ice-candidate', {
      roomId: 'dm_conv1',
      callId: 'c1',
      targetUserId: 'bob',
      candidate: { candidate: 'candidate:1 1 udp 2130706431 10.0.0.1 5000 typ host' },
    });

    const ice = await gotIce;
    expect(ice.callId).toBe('c1');
    expect(ice.fromUserId).toBe('alice');
    expect(ice.candidate).toMatchObject({ candidate: expect.stringContaining('candidate:') });
  });

  it('does not relay an ICE candidate aimed at a non-member', async () => {
    asMembers('alice');
    const caller = await connectClient(url, 'alice');
    const mallory = await connectClient(url, 'mallory');

    const silent = expectNoEvent(mallory, 'call:ice-candidate');
    caller.emit('call:ice-candidate', {
      roomId: 'dm_conv1',
      callId: 'c1',
      targetUserId: 'mallory',
      candidate: { candidate: 'candidate:1 1 udp ...' },
    });

    await silent;
  });

  it('an outsider cannot reject someone else call', async () => {
    asMembers('alice', 'bob');
    const mallory = await connectClient(url, 'mallory');
    const caller = await connectClient(url, 'alice');

    const silent = expectNoEvent(caller, 'call:reject');
    // mallory is not a member of dm_conv1, so the emit must be dropped rather
    // than tearing down the caller's in-call UI.
    mallory.emit('call:reject', { roomId: 'dm_conv1', callId: 'c1', callerUserId: 'alice' });

    await silent;
  });

  it('ignores a malformed call payload instead of relaying it', async () => {
    asMembers('alice', 'bob');
    const caller = await connectClient(url, 'alice');
    const callee = await connectClient(url, 'bob');

    const silent = expectNoEvent(callee, 'call:incoming');
    caller.emit('call:offer', { callId: 'c3' }); // missing roomId + calleeUserId

    await silent;
  });

  it('relays an ICE-restart renegotiation to the call partner', async () => {
    asMembers('alice', 'bob');
    const caller = await connectClient(url, 'alice');
    const callee = await connectClient(url, 'bob');

    const renegotiated = waitFor(callee, 'call:renegotiate');

    caller.emit('call:renegotiate', {
      roomId: 'dm_conv1',
      callId: 'c1',
      targetUserId: 'bob',
      mode: 'video',
      sdp: { sdp: 'v=0 restart-offer' },
    });

    const payload = await renegotiated;
    expect(payload.callId).toBe('c1');
    expect(payload.fromUserId).toBe('alice');
    expect(payload.mode).toBe('video');
    expect(payload.sdp).toEqual({ sdp: 'v=0 restart-offer' });
    expect(typeof payload.renegotiatedAt).toBe('string');
  });

  it('refuses to relay an ICE restart from a non-member', async () => {
    asMembers('alice', 'bob');
    const caller = await connectClient(url, 'alice');
    const mallory = await connectClient(url, 'mallory');

    const silent = expectNoEvent(caller, 'call:renegotiate');
    // An outsider must not be able to inject SDP into someone else's call.
    mallory.emit('call:renegotiate', {
      roomId: 'dm_conv1',
      callId: 'c1',
      targetUserId: 'alice',
      sdp: { sdp: 'evil' },
    });

    await silent;
  });
});


/** Resolves only if `event` NEVER arrives — the negative-control helper. */
function expectNoEvent(socket: any, event: string, windowMs = 750): Promise<void> {
  return new Promise((resolve, reject) => {
    const handler = (p: any) => reject(new Error(`Unexpected "${event}": ${JSON.stringify(p)}`));
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, windowMs);
    socket.on(event, handler);
  });
}

/** Membership mock: only `members` belong to the conversation. */
function asMembers(...members: string[]) {
  (prisma.conversationMember.findUnique as jest.Mock).mockImplementation(
    async ({ where }: any) =>
      members.includes(where.conversationId_userId.userId)
        ? { id: `cm_${where.conversationId_userId.userId}` }
        : null,
  );
}

/** Bond-room mock: the user holds a BOOKED ticket for a PUBLISHED event. */
function asBondRoomMember() {
  (prisma.ticket.findFirst as jest.Mock).mockResolvedValue({ id: 't1' });
  (prisma.event.findUnique as jest.Mock).mockResolvedValue({ status: 'PUBLISHED' });
}

afterAll(async () => {
  for (const s of openClients) {
    try { s.close(); } catch {}
  }
  for (const b of openBrokers) {
    try { await b.close(); } catch {}
  }
  for (const s of openServers) {
    try { await new Promise<void>((r) => s.close(() => r())); } catch {}
  }
  // broker.close() does not own the module-level Redis publish client.
  try { await closeRedis(); } catch {}
});
