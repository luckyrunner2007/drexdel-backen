/**
 * PROJECT DREXDEL - CHAT REALTIME MULTI-INSTANCE INTEGRATION TEST
 * FILE: __tests__/chatMultiInstance.test.ts
 *
 * The task board flagged chat rooms as "Partial: multi-instance behavior
 * unverified". This suite verifies it for real, not with mocks: two
 * independent ChatBroker instances (each owning its own http.Server, i.e. two
 * app replicas behind a load balancer) bridged by the Socket.IO Redis adapter,
 * with real socket.io-client peers.
 *
 * Verified here:
 *   1. cross-instance `new_message` fan-out (socket -> other replica)
 *   2. cross-instance typing indicator fan-out
 *   3. `broadcastToRoom` (the REST -> socket path used by message deletion)
 *      reaching a peer connected to a DIFFERENT replica
 *   4. negative control: with USE_REDIS_ADAPTER off, cross-instance delivery
 *      does NOT happen - proving the adapter is what makes 1-3 work and that
 *      the assertions are not vacuously passing on one process
 *   5. teardown releases the adapter's duplicated subscription connection
 *
 * Redis is real (REDIS_URL from .env); only Prisma is mocked. If Redis is not
 * reachable the suite logs a warning and skips, so machines without Redis get
 * an honest "not verified" instead of a false pass or a spurious failure.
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ChatBroker } = require('../src/websocket/chatBroker');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prisma } = require('../src/config/db');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getRedisClient, closeRedis } = require('../src/config/redis');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { io: ioClient } = require('socket.io-client');

jest.setTimeout(30000);

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-32-chars-long-xxxxxx';
const ROOM_ID = 'event_evt1';

const tokenFor = (sub: string) => jwt.sign({ sub, role: 'CASUAL' }, JWT_SECRET, { expiresIn: '1h' });

/** Real brokers/servers/sockets started by a test, torn down afterwards. */
const openServers: any[] = [];
const openBrokers: any[] = [];

/** Start one app replica: its own http.Server + ChatBroker + Redis adapter. */
async function startInstance(useAdapter = true) {
  const previous = process.env.USE_REDIS_ADAPTER;
  process.env.USE_REDIS_ADAPTER = useAdapter ? 'true' : 'false';

  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  const broker = new ChatBroker();
  await broker.initialize(server);

  process.env.USE_REDIS_ADAPTER = previous;

  openServers.push(server);
  openBrokers.push(broker);
  const address = server.address() as any;
  return { server, broker, url: `http://127.0.0.1:${address.port}` };
}

/** Connect a real socket.io client and resolve once the handshake completes. */
function connectClient(url: string, sub: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(url, {
      auth: { token: tokenFor(sub) },
      transports: ['websocket'],
      reconnection: false,
    });
    openClients.push(socket);
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err: any) => reject(new Error(`connect_error: ${err?.message}`)));
  });
}

/** Resolve with the first payload for `event`, or reject on timeout. */
function waitFor(socket: any, event: string, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for "${event}"`)), timeoutMs);
    socket.once(event, (payload: any) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

/** Resolve only if `event` NEVER arrives within the window (used as a negative control). */
function expectNoEvent(socket: any, event: string, windowMs = 750): Promise<void> {
  return new Promise((resolve, reject) => {
    const handler = (payload: any) =>
      reject(new Error(`Expected no "${event}" but received ${JSON.stringify(payload)}`));
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve();
    }, windowMs);
    socket.on(event, handler);
  });
}

/** join_room resolves via the room_history reply (or throws on 'error'). */
function joinRoom(socket: any, roomId: string = ROOM_ID): Promise<void> {
  // Both pending timers must be cleared once either outcome lands.
  // Promise.race() on two independent waitFor() promises would orphan the
  // loser's 8000 ms timer, which keeps the event loop alive after the suite
  // (and is what made Jest report "did not exit one second after the test
  // run has completed"). So this owns the listeners and timers directly.
  return new Promise((resolve, reject) => {
    const historyTimer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for "room_history"'));
    }, 8000);
    const errorTimer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for "error"'));
    }, 8000);

    const onHistory = () => {
      cleanup();
      resolve();
    };
    const onError = (payload: any) => {
      cleanup();
      reject(new Error(`join_room denied: ${JSON.stringify(payload)}`));
    };
    function cleanup() {
      clearTimeout(historyTimer);
      clearTimeout(errorTimer);
      socket.off('room_history', onHistory);
      socket.off('error', onError);
    }

    socket.on('room_history', onHistory);
    socket.on('error', onError);
    socket.emit('join_room', { roomId });
  });
}

/**
 * Join every peer to the same bond room, each through its OWN replica.
 *
 * Note this is not merely setup: `send_message` refuses to broadcast unless the
 * sending socket has a session recorded in that process's in-memory `sessions`
 * map ("Not joined to room"). So a passing cross-instance test also proves the
 * adapter bridges the per-process room membership, not just the emit.
 */
async function joinAcrossInstances(...sockets: any[]): Promise<void> {
  await Promise.all(sockets.map((socket) => joinRoom(socket, ROOM_ID)));
}

const openClients: any[] = [];

/**
 * Synchronous Redis reachability probe.
 *
 * Jest decides at collection time (before any hook runs) whether a test is
 * skipped, so a `beforeAll` probe could only ever turn "no Redis here" into a
 * vacuous pass. Spawning a short-lived child process to test the TCP port
 * keeps that decision synchronous, so a machine without Redis reports the
 * multi-instance tests as `skipped` (visible in the CI summary) rather than
 * falsely green.
 */
function probeRedisSync(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { execFileSync } = require('child_process');
  const script = `
    const net = require('net');
    const raw = process.env.REDIS_URL || '';
    let host = process.env.REDIS_HOST || 'localhost';
    let port = parseInt(process.env.REDIS_PORT || '6379', 10);
    if (raw.startsWith('redis://') || raw.startsWith('rediss://')) {
      try { const u = new URL(raw); host = u.hostname; port = parseInt(u.port || '6379', 10); } catch {}
    }
    const s = net.connect(port, host);
    s.on('connect', () => { s.end(); process.exit(0); });
    s.on('error', () => process.exit(1));
    setTimeout(() => process.exit(1), 2500);
  `;
  try {
    execFileSync(process.execPath, ['-e', script], { stdio: 'ignore', env: process.env, timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

const redisAvailable = probeRedisSync();

/** Multi-instance delivery needs a real broker; without one we skip, not pass. */
const itRedis = redisAvailable ? it : it.skip;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeAll(() => {
  if (!redisAvailable) {
    // eslint-disable-next-line no-console
    console.warn(
      '[chatMultiInstance] SKIPPED: Redis is unreachable (checked REDIS_URL / REDIS_HOST:REDIS_PORT). ' +
        'Cross-instance realtime delivery CANNOT be verified on this machine.'
    );
  }
});

beforeEach(() => {
  jest.clearAllMocks();
  // Any user may access the room: the authorization rule itself is covered by
  // chat.test.ts; here we only need access to succeed so the socket handlers
  // reach their broadcast logic.
  prisma.ticket.findFirst.mockResolvedValue({ id: 'ticket1' });
  prisma.event.findUnique.mockResolvedValue({ id: 'evt1', status: 'PUBLISHED' });
  prisma.message.findMany.mockResolvedValue([]);
  let seq = 0;
  prisma.message.create.mockImplementation(async (args: any) => ({
    id: `msg_${++seq}`,
    createdAt: new Date(),
    isSoftDeleted: false,
    reactions: {},
    ...args.data,
    sender: { id: args.data.senderId, name: 'Tester' },
  }));
});

afterAll(async () => {
  for (const socket of openClients) {
    try {
      socket.disconnect();
    } catch {
      /* already gone */
    }
  }
  for (const broker of openBrokers) {
    try {
      await broker.close();
    } catch {
      /* already closed */
    }
  }
  // Each broker.close() releases the adapter's DUPLICATED subscriber, but the
  // shared publish client is the module-level singleton in config/redis. Left
  // open it keeps a TCP handle (and its reconnect timer) alive, which makes
  // Jest hang after the run ("did not exit one second after the test run") and
  // would wedge CI. Release it explicitly.
  try {
    await closeRedis();
  } catch {
    /* already closed */
  }
  await Promise.all(
    openServers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  // A short settle window lets in-flight socket/engine teardown callbacks drain
  // so Jest sees no lingering handles when the run finishes.
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
});

describe('chat realtime across app replicas (Socket.IO + Redis adapter)', () => {
  itRedis('starts the adapter and owns its dedicated subscription connection', async () => {
    const a = await startInstance(true);

    expect(a.broker.realtimeScaling.status).toBe('enabled');
    expect(a.broker.realtimeScaling.subscriber).toBe('open');
    expect(a.broker.isMultiInstanceReady).toBe(true);
    expect(a.broker.initialized).toBe(true);
  });

  itRedis('delivers a message sent on replica A to a peer joined on replica B', async () => {
    const a = await startInstance(true);
    const b = await startInstance(true);
    const alice = await connectClient(a.url, 'alice');
    const bob = await connectClient(b.url, 'bob');

    await joinAcrossInstances(alice, bob);

    const received = waitFor(bob, 'new_message');
    const acked = waitFor(alice, 'message_ack');
    alice.emit('send_message', { roomId: ROOM_ID, content: 'hello from replica A' });

    const [message] = await Promise.all([received, acked]);
    expect(message).toMatchObject({
      roomId: ROOM_ID,
      content: 'hello from replica A',
      senderId: 'alice',
    });
  });

  itRedis('delivers typing indicators across replicas', async () => {
    const a = await startInstance(true);
    const b = await startInstance(true);
    const alice = await connectClient(a.url, 'alice');
    const bob = await connectClient(b.url, 'bob');

    await joinAcrossInstances(alice, bob);

    const typing = waitFor(bob, 'typing_room');
    alice.emit('typing_room', { roomId: ROOM_ID, isTyping: true });

    expect(await typing).toMatchObject({ roomId: ROOM_ID, userId: 'alice', isTyping: true });
  });

  itRedis('fans a REST broadcastToRoom event out to peers on another replica', async () => {
    const a = await startInstance(true);
    const b = await startInstance(true);
    const alice = await connectClient(a.url, 'alice');
    const bob = await connectClient(b.url, 'bob');

    await joinAcrossInstances(alice, bob);

    // Mirrors chatController.deleteMessage -> chatBroker.broadcastToRoom.
    const deleted = waitFor(bob, 'message_deleted');
    await a.broker.broadcastToRoom(ROOM_ID, 'message_deleted', { roomId: ROOM_ID, messageId: 'msg1' });

    expect(await deleted).toMatchObject({ roomId: ROOM_ID, messageId: 'msg1' });
  });

  /**
   * Negative control. Without this, tests 2-4 could pass while proving nothing
   * (e.g. if both sockets accidentally landed on the same instance). With the
   * adapter off the send still succeeds locally but must NOT reach the peer on
   * the other replica - which is exactly the silent failure mode a
   * multi-instance deployment hits when USE_REDIS_ADAPTER is not enabled.
   */
  itRedis('does NOT reach a peer on another replica when the adapter is off', async () => {
    const a = await startInstance(false);
    const b = await startInstance(false);

    expect(a.broker.isMultiInstanceReady).toBe(false);
    expect(a.broker.realtimeScaling.status).toBe('disabled');

    const alice = await connectClient(a.url, 'alice');
    const bob = await connectClient(b.url, 'bob');
    await joinAcrossInstances(alice, bob);

    const acked = waitFor(alice, 'message_ack');
    alice.emit('send_message', { roomId: ROOM_ID, content: 'local only' });
    // The send itself is accepted on replica A...
    await expect(acked).resolves.toBeTruthy();

    // ...but the message never crosses to replica B.
    await expectNoEvent(bob, 'new_message');
  });

  itRedis('releases the adapter subscription connection on close', async () => {
    const previous = process.env.USE_REDIS_ADAPTER;
    process.env.USE_REDIS_ADAPTER = 'true';

    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const broker = new ChatBroker();
    await broker.initialize(server);

    process.env.USE_REDIS_ADAPTER = previous;

    expect(broker.realtimeScaling.subscriber).toBe('open');

    await broker.close();

    // A leaked duplicate connection would keep the event loop alive and hold a
    // Redis subscription open past shutdown.
    expect(broker.realtimeScaling.status).toBe('disabled');
    expect(broker.realtimeScaling.subscriber).toBe('none');
    expect(broker.initialized).toBe(false);

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

