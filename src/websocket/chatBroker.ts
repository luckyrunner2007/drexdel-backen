import { Server as SocketServer, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import { getRedisClient } from '../config/redis';
import type { RedisClientType } from 'redis';
import { ALLOWED_ORIGINS } from '../config/env';
import { logger } from '../config/logger';
import { prisma } from '../config/db';
import { sendPushToUser } from '../services/pushService';
import { verifyRoomAccess as verifyChatRoomAccess, verifyCallRoomAccess as authorizeCallRoom } from '../services/chatAccess';

interface ActiveSession {
  socketId: string;
  userId: string;
  roomId: string;
  joinedAt: Date;
}

/** Sliding-window per-socket rate limiter (H5): max `limit` events per windowMs. */
class SocketRateLimiter {
  private hits: Map<string, number[]> = new Map();
  constructor(private limit: number, private windowMs: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    const window = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (window.length >= this.limit) {
      this.hits.set(key, window);
      return false;
    }
    window.push(now);
    this.hits.set(key, window);
    return true;
  }
  forget(key: string): void {
    this.hits.delete(key);
  }
}

/**
 * Scaling state of the Socket.IO adapter. This is deliberately explicit
 * (rather than a boolean) because "the adapter silently fell back to
 * in-memory" is indistinguishable from "the adapter was never requested"
 * once the process is running — and a multi-instance deployment running on
 * in-memory rooms loses every cross-instance message without erroring.
 */
export type AdapterStatus = 'disabled' | 'enabled' | 'failed';

export class ChatBroker {
  private io: SocketServer | null = null;
  private sessions: Map<string, ActiveSession> = new Map();
  private redisAdapterEnabled = false;
  private adapterStatus: AdapterStatus = 'disabled';
  private adapterFailure: string | null = null;
  /** The duplicated client the Redis adapter subscribes on (owned by us). */
  private subClient: RedisClientType | null = null;
  /** O4: reflects whether realtime finished initializing (surfaced in /health). */
  public initialized = false;
  // H5: 30 messages per minute per socket across room + DM sends.
  private messageLimiter = new SocketRateLimiter(30, 60_000);

  /**
   * Observable scaling state for /health + /ready. `subscriber` surfaces
   * whether the adapter's dedicated subscription connection is actually
   * open, so a leaked/never-closed client cannot hide behind `enabled`.
   */
  get realtimeScaling(): {
    status: AdapterStatus;
    error: string | null;
    subscriber: 'open' | 'closed' | 'none';
  } {
    return {
      status: this.adapterStatus,
      error: this.adapterFailure,
      subscriber: this.subClient ? (this.subClient.isOpen ? 'open' : 'closed') : 'none',
    };
  }

  /**
   * True when this process can exchange realtime events with sibling
   * instances. Required for any horizontal scaling; false means rooms are
   * per-process and cross-instance delivery is lost.
   */
  get isMultiInstanceReady(): boolean {
    return this.redisAdapterEnabled;
  }

  async initialize(httpServer: HttpServer): Promise<void> {
    // Idempotency guard: a second call would leak a Socket.IO server plus a
    // duplicated Redis subscription connection on every invocation.
    if (this.io || this.initialized) {
      logger.warn('chatBroker.initialize called more than once; ignoring duplicate call');
      return;
    }
    this.io = new SocketServer(httpServer, {
      cors: {
        origin: (origin, callback) => {
          const allowed = ALLOWED_ORIGINS;
          if (!origin || allowed.includes(origin)) {
            callback(null, true);
          } else {
            callback(new Error('Not allowed by CORS'));
          }
        },
        methods: ['GET', 'POST'],
        credentials: true,
      },
      pingTimeout: 10000,
      pingInterval: 5000,
      transports: ['websocket', 'polling'], // polling fallback for mobile
    });

    // Scale: Redis adapter — toggle via env. H7: production multi-instance
    // deployments MUST enable it or rooms/sessions silently split per process.
    if (process.env.NODE_ENV === 'production' && process.env.USE_REDIS_ADAPTER !== 'true') {
      logger.warn(
        'USE_REDIS_ADAPTER is not enabled in production: realtime rooms/sessions will be per-instance only. Set USE_REDIS_ADAPTER=true for multi-instance deployments.'
      );
    }
    if (process.env.USE_REDIS_ADAPTER === 'true') {
      try {
        const pubClient = await getRedisClient();
        if (!pubClient) throw new Error('Redis unavailable for socket adapter');
        const subClient = pubClient.duplicate();
        await subClient.connect();
        const { createAdapter } = require('@socket.io/redis-adapter');
        this.io.adapter(createAdapter(pubClient, subClient));
        // Own the duplicated connection so it can be closed on shutdown.
        this.subClient = subClient;
        this.redisAdapterEnabled = true;
        this.adapterStatus = 'enabled';
        this.adapterFailure = null;
        logger.info('Redis adapter enabled for socket scaling');
      } catch (err: any) {
        // Record the failure instead of silently degrading: with the adapter
        // requested but unavailable, rooms are per-process and every
        // cross-instance emit is dropped. /ready reads `adapterStatus` so an
        // orchestrator takes this instance out of rotation rather than
        // routing traffic to a node that cannot deliver realtime events.
        this.redisAdapterEnabled = false;
        this.adapterStatus = 'failed';
        this.adapterFailure = err?.message || String(err);
        logger.error(
          { err },
          'Redis adapter failed: realtime is per-instance only, cross-instance delivery is disabled'
        );
      }
    }

    this.io.use(async (socket: Socket, next) => {
      // JWT auth for sockets
      const token = socket.handshake.auth.token || socket.handshake.query.token;
      if (!token) {
        return next(new Error('Authentication required'));
      }
      
      try {
        const jwt = require('jsonwebtoken');
        // Explicit algorithm allowlist (H4): prevents algorithm-confusion
        // attacks (e.g. alg:none or key-type mixing) at the socket layer.
        const payload = jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
        (socket as any).userId = payload.sub;
        next();
      } catch {
        next(new Error('Invalid token'));
      }
    });

    this.io.on('connection', (socket: Socket) => {
      const userId = (socket as any).userId;
            logger.info({ socketId: socket.id, userId }, 'Socket connected');


      // Personal channel for inbox-level notifications (new DM previews, etc).
      socket.join(`user_${userId}`);

      socket.on('join_room', async (data: { roomId: string }) => {
        const { roomId } = data;
        
        // Verify user is part of this event/ticket
        const hasAccess = await this.verifyRoomAccess(userId, roomId);
        if (!hasAccess) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }

        socket.join(roomId);
        this.sessions.set(socket.id, {
          socketId: socket.id,
          userId,
          roomId,
          joinedAt: new Date(),
        });

        // Send recent history
        const history = await prisma.message.findMany({
          where: { roomId, isSoftDeleted: false },
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: {
            sender: { select: { id: true, name: true } }
          }
        });

        socket.emit('room_history', history.reverse());

        // Notify room
        socket.to(roomId).emit('user_joined', { userId, timestamp: new Date().toISOString() });
      });

      socket.on('send_message', async (data: { roomId: string; content: string; messageType?: string; attachments?: any[]; pollData?: any }) => {
        const session = this.sessions.get(socket.id);
        if (!session || session.roomId !== data.roomId) {
          socket.emit('error', { message: 'Not joined to room' });
          return;
        }
        // H5: per-socket flood control before any DB write.
        if (!this.messageLimiter.allow(socket.id)) {
          socket.emit('error', { message: 'Sending too fast — slow down' });
          return;
        }

        const messageType = typeof data.messageType === 'string' ? data.messageType : 'TEXT';

        // Persist
        const message = await prisma.message.create({
          data: {
            roomId: data.roomId,
            senderId: userId,
            content: data.content,
            messageType: messageType as any,
            reactions: {},
            ...(data.attachments ? { attachments: data.attachments } : {}),
            ...(data.pollData ? { pollData: data.pollData } : {}),
          },
          include: {
            sender: { select: { id: true, name: true } }
          }
        });

        socket.emit('message_ack', { messageId: message.id });

        // Broadcast
        socket.to(data.roomId).emit('new_message', message);
      });

      // ---- Typing indicator for event bond rooms ----
      socket.on('typing_room', async (data: { roomId: string; isTyping: boolean }) => {
        const session = this.sessions.get(socket.id);
        if (!session || session.roomId !== data?.roomId) return;
        socket.to(data.roomId).emit('typing_room', {
          roomId: data.roomId,
          userId,
          isTyping: !!data.isTyping,
        });
      });

      // ---- Real-time editing / deletion (REST persists; socket fans out) ----
      socket.on('edit_message', async (data: { roomId: string; messageId: string }) => {
        const session = this.sessions.get(socket.id);
        if (!session || session.roomId !== data.roomId) return;
        socket.to(data.roomId).emit('message_editing', { roomId: data.roomId, messageId: data.messageId, userId });
      });

      // ---- Voice / Video call signaling (WebRTC handshake over the socket) ----
      // The media plane is peer-to-peer (WebRTC); these events only shuttle
      // signaling + presence so calls are O(1) per media stream and scale with
      // the existing socket.io + Redis-adapter fan-out.

      socket.on('call:offer', async (data: {
        roomId: string; callId: string; calleeUserId: string; mode: 'audio' | 'video'; sdp?: any;
      }) => {
        if (!data?.roomId || !data?.calleeUserId || !data?.callId) return;
        // Calls are placed from DM threads (`dm_*`) as well as bond rooms
        // (`event_*`). verifyRoomAccess only understands `event_*`, so using it
        // here denied 100% of DM calls with "Access denied".
        const hasAccess = await this.verifyCallRoomAccess(userId, data.roomId);
        const calleeAccess = await this.verifyCallRoomAccess(data.calleeUserId, data.roomId);
        if (!hasAccess || !calleeAccess) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }
        // Wake the callee (their personal channel) with the incoming-call payload.
        this.io?.to(`user_${data.calleeUserId}`).emit('call:incoming', {
          roomId: data.roomId, callId: data.callId, callerUserId: userId, calleeUserId: data.calleeUserId,
          mode: data.mode, sdp: data.sdp, startedAt: new Date().toISOString(),
        });
        // Room-wide presence: "someone is calling".
        socket.to(data.roomId).emit('call:ringing', {
          roomId: data.roomId, callId: data.callId, callerUserId: userId, calleeUserId: data.calleeUserId, mode: data.mode,
        });
      });

      socket.on('call:answer', async (data: { roomId: string; callId: string; callerUserId: string; sdp?: any }) => {
        if (!data?.roomId || !data?.callId || !data?.callerUserId) return;
        const hasAccess = await this.verifyCallRoomAccess(userId, data.roomId);
        const callerAccess = await this.verifyCallRoomAccess(data.callerUserId, data.roomId);
        if (!hasAccess || !callerAccess) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }
        // Deliver the answer SDP back to the caller's personal channel.
        this.io?.to(`user_${data.callerUserId}`).emit('call:answer', {
          roomId: data.roomId, callId: data.callId, calleeUserId: userId, sdp: data.sdp, answeredAt: new Date().toISOString(),
        });
        socket.to(data.roomId).emit('call:accepted', {
          roomId: data.roomId, callId: data.callId, callerUserId: data.callerUserId, calleeUserId: userId,
        });
      });

      socket.on('call:ice-candidate', async (data: { roomId: string; callId: string; targetUserId: string; candidate: any }) => {
        if (!data?.roomId || !data?.callId || !data?.targetUserId) return;
        const hasAccess = await this.verifyCallRoomAccess(userId, data.roomId);
        const targetAccess = await this.verifyCallRoomAccess(data.targetUserId, data.roomId);
        if (!hasAccess || !targetAccess) return;
        this.io?.to(`user_${data.targetUserId}`).emit('call:ice-candidate', {
          roomId: data.roomId, callId: data.callId, fromUserId: userId, candidate: data.candidate,
        });
      });

      // ICE restart / mid-call renegotiation. The offerer re-offers with
      // { iceRestart: true } after a network change (Wi-Fi -> cellular) or a
      // late-failing candidate pair; without this relay the renegotiation SDP
      // has nowhere to go and the call can never recover.
      socket.on('call:renegotiate', async (data: { roomId: string; callId: string; targetUserId: string; mode?: string; sdp?: any }) => {
        if (!data?.roomId || !data?.callId || !data?.targetUserId) return;
        const hasAccess = await this.verifyCallRoomAccess(userId, data.roomId);
        const targetAccess = await this.verifyCallRoomAccess(data.targetUserId, data.roomId);
        if (!hasAccess || !targetAccess) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }
        this.io?.to(`user_${data.targetUserId}`).emit('call:renegotiate', {
          roomId: data.roomId, callId: data.callId, fromUserId: userId,
          mode: data.mode ?? 'audio', sdp: data.sdp, renegotiatedAt: new Date().toISOString(),
        });
      });

      socket.on('call:reject', async (data: { roomId: string; callId: string; callerUserId: string }) => {
        if (!data?.roomId || !data?.callId || !data?.callerUserId) return;
        // Call teardown events are just as authorization-sensitive as the SDP
        // handshake: without a check, any authenticated socket could emit
        // call:end for a call it is not part of and rip down someone else's
        // in-call UI. Same rule as offer/answer/ice.
        const hasAccess = await this.verifyCallRoomAccess(userId, data.roomId);
        const callerAccess = await this.verifyCallRoomAccess(data.callerUserId, data.roomId);
        if (!hasAccess || !callerAccess) return;
        this.io?.to(`user_${data.callerUserId}`).emit('call:reject', {
          roomId: data.roomId, callId: data.callId, userId, rejectedAt: new Date().toISOString(),
        });
        socket.to(data.roomId).emit('call:reject', {
          roomId: data.roomId, callId: data.callId, userId,
        });
      });

      socket.on('call:cancel', async (data: { roomId: string; callId: string }) => {
        if (!data?.roomId || !data?.callId) return;
        if (!(await this.verifyCallRoomAccess(userId, data.roomId))) return;
        socket.to(data.roomId).emit('call:cancel', { roomId: data.roomId, callId: data.callId, userId });
      });

      socket.on('call:end', async (data: { roomId: string; callId: string }) => {
        if (!data?.roomId || !data?.callId) return;
        if (!(await this.verifyCallRoomAccess(userId, data.roomId))) return;
        socket.to(data.roomId).emit('call:end', { roomId: data.roomId, callId: data.callId, userId });
      });


      // ---- Direct messages ----
      socket.on('join_dm', async (data: { conversationId: string }) => {
        const conversationId = data?.conversationId;
        if (!conversationId) {
          socket.emit('error', { message: 'conversationId required' });
          return;
        }
        const member = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!member) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }
        const roomId = `dm_${conversationId}`;
        socket.join(roomId);
        this.sessions.set(socket.id, {
          socketId: socket.id,
          userId,
          roomId,
          joinedAt: new Date(),
        });

        const history = await prisma.message.findMany({
          where: { conversationId, isSoftDeleted: false },
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: {
            sender: { select: { id: true, name: true, username: true, avatarUrl: true } },
          },
        });
        socket.emit('dm_history', history.reverse());
      });

      socket.on('send_dm', async (data: { conversationId: string; content: string; messageType?: string }) => {
        const conversationId = data?.conversationId;
        const content = typeof data?.content === 'string' ? data.content.trim() : '';
        if (!conversationId || !content) {
          socket.emit('error', { message: 'conversationId and content required' });
          return;
        }
        // H5: per-socket flood control before any DB write.
        if (!this.messageLimiter.allow(socket.id)) {
          socket.emit('error', { message: 'Sending too fast — slow down' });
          return;
        }
        if (content.length > 5000) {
          socket.emit('error', { message: 'Message too long' });
          return;
        }

        const member = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!member) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }

        const messageType = typeof data.messageType === 'string' ? data.messageType : 'TEXT';
        const now = new Date();
        const preview = content.length > 140 ? `${content.slice(0, 137)}...` : content;

        const message = await prisma.$transaction(async (tx) => {
          const created = await tx.message.create({
            data: {
              conversationId,
              senderId: userId,
              content,
              messageType: messageType as any,
              deliveredAt: now,
            },
            include: {
              sender: { select: { id: true, name: true, username: true, avatarUrl: true } },
            },
          });
          await tx.conversation.update({
            where: { id: conversationId },
            data: { lastMessageAt: now, lastMessagePreview: preview },
          });
          await tx.conversationMember.update({
            where: { conversationId_userId: { conversationId, userId } },
            data: { lastReadAt: now },
          });
          return created;
        });

        const roomId = `dm_${conversationId}`;
        socket.emit('dm_ack', { messageId: message.id });
        socket.to(roomId).emit('new_dm', message);

        const peers = await prisma.conversationMember.findMany({
          where: { conversationId, userId: { not: userId } },
          select: { userId: true },
        });
        for (const peer of peers) {
          this.io?.to(`user_${peer.userId}`).emit('dm_inbox_update', {
            conversationId,
            lastMessageAt: now.toISOString(),
            lastMessagePreview: preview,
            from: message.sender,
          });
          // Push notification so offline peers still hear the message.
          void sendPushToUser(peer.userId, {
            title: `💬 ${message.sender?.name || 'New message'}`,
            body: preview || 'You have a new message',
            data: { type: 'new_dm', conversationId, messageId: message.id },
          });
        }
      });

      socket.on('typing_dm', async (data: { conversationId: string; isTyping: boolean }) => {
        const conversationId = data?.conversationId;
        if (!conversationId) return;
        const member = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!member) return;
        socket.to(`dm_${conversationId}`).emit('typing_dm', {
          conversationId,
          userId,
          isTyping: !!data.isTyping,
        });
      });

      // ---- Group conversations ----
      socket.on('join_group', async (data: { conversationId: string }) => {
        const conversationId = data?.conversationId;
        if (!conversationId) {
          socket.emit('error', { message: 'conversationId required' });
          return;
        }
        const member = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!member) {
          socket.emit('error', { message: 'Access denied' });
          return;
        }
        const roomId = `dm_${conversationId}`;
        socket.join(roomId);
        this.sessions.set(socket.id, {
          socketId: socket.id,
          userId,
          roomId,
          joinedAt: new Date(),
        });

        const history = await prisma.message.findMany({
          where: { conversationId, isSoftDeleted: false },
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: {
            sender: { select: { id: true, name: true, username: true, avatarUrl: true } },
          },
        });
        socket.emit('dm_history', history.reverse());
      });

      socket.on('disconnect', () => {
        this.messageLimiter.forget(socket.id);
        const session = this.sessions.get(socket.id);
        if (session) {
          this.sessions.delete(socket.id);
          socket.to(session.roomId).emit('user_left', { userId: session.userId });
        }
      });
    });

    // O4: mark realtime as ready once the server + auth middleware are wired.
    this.initialized = true;
  }

  /**
   * O3: close the Socket.IO server during graceful shutdown, releasing the
   * adapter's subscription connection (a duplicated Redis client that we own —
   * Socket.IO does not close it) so the process can actually exit.
   */
  async close(): Promise<void> {
    if (this.io) {
      this.io.close();
      this.io = null;
    }
    if (this.subClient) {
      try {
        if (this.subClient.isOpen) await this.subClient.quit();
        else this.subClient.disconnect();
      } catch {
        /* already closed */
      }
      this.subClient = null;
    }
    this.sessions.clear();
    this.redisAdapterEnabled = false;
    this.adapterStatus = 'disabled';
    this.adapterFailure = null;
    this.initialized = false;
  }

  /**
   * Bond-room authorization is resolved by the shared `services/chatAccess`
   * module so the socket and REST paths enforce the identical rule (BOOKED
   * ticket AND a live-eligible event). Keeping a per-path copy here is what
   * previously let a CANCELLED event stay readable/writable over REST.
   */
  private async verifyRoomAccess(userId: string, roomId: string): Promise<boolean> {
    return verifyChatRoomAccess(userId, roomId);
  }

  /**
   * Call signaling authorization. Deliberately separate from verifyRoomAccess:
   * calls happen in DM threads (`dm_*`) and bond rooms (`event_*`), and the
   * bond-room rule would reject every DM call.
   */
  private async verifyCallRoomAccess(userId: string, roomId: string): Promise<boolean> {
    return authorizeCallRoom(userId, roomId);
  }

  // Scale: broadcast across instances via Redis
  async broadcastToRoom(roomId: string, event: string, data: any): Promise<void> {
    this.io?.to(roomId).emit(event, data);
  }

  /**
   * Emit `event` to a UNION of rooms in a single broadcast: a socket present
   * in several of the listed rooms receives it exactly once (Socket.IO
   * dedupes within one emit; separate per-room emits would not). Used by
   * group lifecycle fan-out, where a member with an open thread sits in BOTH
   * `dm_<id>` and their auto-joined `user_<id>` personal channel.
   */
  async broadcastToRooms(rooms: string[], event: string, data: any): Promise<void> {
    if (!rooms || rooms.length === 0) return;
    this.io?.to(rooms).emit(event, data);
  }
}

export const chatBroker = new ChatBroker();