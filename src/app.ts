import express from 'express';
import http from 'http';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { RedisRateLimitStore } from './middleware/redisRateLimitStore';
import { z } from 'zod';
import { ALLOWED_ORIGINS, BACKEND_PORT, BACKEND_HOST, validateRuntimeEnv } from './config/env';
import { authController, loginSchema, otpRequestSchema, signupSchema, verifyOtpSchema, resetPasswordSchema, changePasswordSchema, verifyEmailSchema, verifyPhoneSchema, refreshTokenSchema } from './controllers/authController';
import { paymentController, checkoutSchema, paypalCreateOrderSchema, paypalCaptureSchema, refundSchema } from './controllers/paymentController';
import { ticketController, validateTicketSchema, scanValidateSchema } from './controllers/ticketController';
import { organizerController, createStaffCodeSchema, verifyStaffCodeSchema } from './controllers/organizerController';
import { historyController } from './controllers/historyController';
import { chatController, sendMessageSchema, votePollSchema, reactionSchema, editMessageSchema, chatMediaUploadSchema } from './controllers/chatController';
import { socialController, updateMeSchema, searchUsersSchema, reportUserSchema, registerPushTokenSchema } from './controllers/socialController';
import { presenceController, heartbeatSchema, presenceVisibilitySchema } from './controllers/presenceController';
import { errorReportController, reportErrorSchema, listErrorReportsSchema } from './controllers/errorReportController';
import { deleteMyAccount, deleteAccountSchema } from './controllers/userController';
import { conversationController, startDmSchema, sendDmSchema, createGroupSchema, updateGroupSchema, addMembersSchema } from './controllers/conversationController';
import { postController, uploadMediaSchema, createPostSchema, createCommentSchema, shareSchema, editPostSchema, reportPostSchema } from './controllers/postController';
import { adminController, moderatePostSchema, banUserSchema } from './controllers/adminController';
import { getAllEvents, createEvent, getEventById, updateEvent, reserveEventTier,
  releaseEventTier, publishEvent, moderateEvent, unpublishEvent, getMyEvents, adminListEvents, createEventSchema, listEventsSchema, updateEventSchema, submitForReviewSchema, moderationDecisionSchema, reserveSeatsSchema, releaseSeatsSchema } from './controllers/eventController';
import { requireAuth, requireRole } from './middleware/auth';
import { validateBody, validateQuery } from './middleware/validate';
import { errorHandler } from './middleware/errorHandler';
import { isMailConfigured, verifyMailTransport } from './services/emailService';
import { isSmsConfigured, verifySmsTransport } from './services/smsService';
import { chatBroker } from './websocket/chatBroker';
import { checkDBHealth, disconnectDB } from './config/db';
import { closeRedis, checkRedisHealth } from './config/redis';
import { supabaseAdmin } from './config/supabase';
import { logger } from './config/logger';
import { initMonitoring, captureError, recordRequest, getMetrics, getPrometheusMetrics } from './config/monitoring';
import { randomUUID } from 'crypto';

validateRuntimeEnv();
initMonitoring();

const app = express();
const server = http.createServer(app);

// Behind a reverse proxy / load balancer, req.ip must come from
// X-Forwarded-For — otherwise every client shares the proxy's IP and
// per-IP rate limiting collapses into one global bucket.
app.set('trust proxy', 1);

// Security
app.use(helmet({
  contentSecurityPolicy: false, // Let frontend handle CSP
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  frameguard: { action: 'deny' },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  noSniff: true,
  xssFilter: true,
}));

app.use(compression());

// O3: HTTPS redirect in production — redirect any plain-HTTP request
// before it reaches route handlers. Behind a terminating proxy (Heroku,
// AWS ALB, Cloudflare) the client-facing connection is already HTTPS,
// but the hop to us may be HTTP; X-Forwarded-Proto reflects the client's
// original scheme.
if (process.env.NODE_ENV === 'production' && process.env.ENFORCE_HTTPS !== 'false') {
  app.use((req, res, next) => {
    // Railway's healthcheck probes over plain HTTP with no X-Forwarded-Proto;
    // redirecting it (301) makes the deploy fail.
    if (req.path === '/health') {
      next();
      return;
    }
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    if (proto === 'http') {
      const host = req.headers.host;
      const url = 'https://' + host + req.originalUrl;
      res.redirect(301, url);
      return;
    }
    // Mark the response as coming from a secure origin so browsers
    // enforce HTTPS on subsequent requests to this host.
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
}

const trustedOrigins = new Set(ALLOWED_ORIGINS.filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const isOptions = req.method === 'OPTIONS';
  if (!origin) {
    next();
    return;
  }

  const allowed = trustedOrigins.has(origin);
  if (!allowed) {
    logger.warn({ origin, path: req.path, method: req.method }, 'Rejected request from untrusted origin');
    if (process.env.NODE_ENV === 'production') {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }
    next();
    return;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  // Must list every header the FIRST-PARTY web client sends, or the browser's
  // preflight fails and the request is blocked before it ever reaches a handler.
  // `X-Drexdel-Client-Time` (sent on every API call by the mobile/web client)
  // was missing here, so from a browser EVERY call failed with a misleading
  // "Network error: API unreachable" while the same code worked natively —
  // native apps are not subject to CORS, which is why no test caught it.
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Drexdel-Client-Time, X-Webhook-Signature, X-Requested-With'
  );
  res.setHeader('Vary', 'Origin');

  if (isOptions) {
    res.sendStatus(204);
    return;
  }

  next();
});

// Metrics: count every request + its response status for the /metrics endpoint.
// O9: attach a request id and emit one structured access log per request
// (pino redaction applies, so no secrets leak through here).
app.use((req, res, next) => {
  const requestId = String(req.headers['x-request-id'] || randomUUID());
  res.setHeader('X-Request-Id', requestId);
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    recordRequest(res.statusCode);
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const logPayload = {
      requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Math.round(durationMs * 10) / 10,
    };
    if (res.statusCode >= 500) {
      logger.error(logPayload, 'HTTP request');
    } else if (res.statusCode >= 400) {
      logger.warn(logPayload, 'HTTP request');
    } else {
      logger.info(logPayload, 'HTTP request');
    }
  });
  next();
});

// Rate limiting — Redis-backed so limits hold across ALL instances (H1).
// The strict limiter is FAIL-CLOSED (H2): if Redis is down, abuse-sensitive
// endpoints (auth, payments) reject rather than silently allowing.
const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  store: new RedisRateLimitStore({ windowMs: 15 * 60 * 1000, prefix: 'rl-std' }),
  message: { error: 'Too many requests' }
});

const redisConfigAvailable = !!(process.env.REDIS_URL || process.env.REDIS_HOST || process.env.REDIS_PORT);
const strictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
    max: 20,
  standardHeaders: true,
  store: new RedisRateLimitStore({
    windowMs: 15 * 60 * 1000,
    failClosed: process.env.NODE_ENV === 'production' && redisConfigAvailable,
    prefix: 'rl-strict',
  }),
  message: { error: 'Too many attempts' }
});

// Stripe requires the untouched request body for webhook signature verification.
// Body size is bounded (H11) so unauthenticated webhook endpoints cannot be
// used for memory-exhaustion DoS.
app.post('/v1/payments/stripe-webhook', express.raw({ type: 'application/json', limit: '256kb' }), paymentController.handleStripeWebhook.bind(paymentController));

app.use(express.json({ limit: '10kb' }));

// PayPal: buyer approval + server-side capture (ticket issued ONLY on capture).
app.post('/v1/payments/paypal/create-order', strictLimiter, requireAuth, validateBody(paypalCreateOrderSchema), paymentController.paypalCreateOrder.bind(paymentController));
app.post('/v1/payments/paypal/capture', strictLimiter, requireAuth, validateBody(paypalCaptureSchema), paymentController.paypalCaptureOrder.bind(paymentController));

// Health checks
app.get('/health', async (req, res) => {
  const dbHealthy = await checkDBHealth();
  logger.info({ path: req.path, dbHealthy }, 'Health check requested');
  res.status(dbHealthy ? 200 : 503).json({
    status: dbHealthy ? 'ok' : 'degraded',
    // O4: expose realtime broker readiness so a failed WebSocket init is
    // observable by monitoring instead of silently swallowed.
    websocket: chatBroker.initialized ? 'ok' : 'failed',
    // Multi-instance scaling state ('disabled' | 'enabled' | 'failed').
    // 'failed' means the Redis adapter was requested but could not start, so
    // rooms are per-process and cross-instance events are silently dropped.
    realtime_scaling: chatBroker.realtimeScaling.status,
    // Media storage configuration: 'not_configured' means every signed-upload
    // endpoint returns 503 (missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).
    // Report-only — it does NOT gate readiness, because it is uniform across
    // instances (a config error, not an instance health problem).
    storage: supabaseAdmin ? 'ok' : 'not_configured',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    pid: process.pid,
    version: process.env.npm_package_version || '1.0.0'
  });
});

app.get('/ready', async (req, res) => {
  // Kubernetes-style readiness probe. Ready only when the critical backends are
  // reachable: Postgres (data), Redis (rate limiting / queues / sessions /
  // presence) and the realtime broker. If any is down, orchestrators must not
  // route traffic / must restart the instance. Redis is NOT part of readiness
  // in test (no backing instance), so the gate is conditional on Redis being
  // configured for this environment.
  const dbHealthy = await checkDBHealth();
  let redis = { healthy: true };
  const redisConfigured = !!(process.env.REDIS_URL || process.env.REDIS_HOST || process.env.REDIS_PORT);
  if (redisConfigured && process.env.NODE_ENV !== 'test') {
    redis = await checkRedisHealth();
  }
  const realtimeOk = process.env.NODE_ENV === 'production' ? chatBroker.initialized : true;
  // Multi-instance gate: if the Redis adapter was requested (USE_REDIS_ADAPTER)
  // and failed to start, this instance cannot exchange realtime events with
  // siblings. It would keep serving HTTP while dropping every cross-instance
  // message, so it must be pulled out of rotation instead of reporting ready.
  const scaling = chatBroker.realtimeScaling;
  const scalingOk = scaling.status !== 'failed';
  const ready = dbHealthy && redis.healthy && realtimeOk && scalingOk;
  res.status(ready ? 200 : 503).json({
    ready,
    database: dbHealthy ? 'ok' : 'degraded',
    redis: redis.healthy ? 'ok' : 'down',
    realtime: realtimeOk ? 'ok' : 'down',
    realtime_scaling: scaling.status,
    // Report-only media storage config status (see /health for rationale).
    storage: supabaseAdmin ? 'ok' : 'not_configured',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// Metrics endpoint for monitoring/alerts. Returns Prometheus text-exposition
// (O10) which standard scrapers can ingest; the JSON shape remains available
// via `Accept: application/json`.
app.get('/metrics', (req, res) => {
  if (req.headers.accept?.includes('application/json')) {
    res.status(200).json(getMetrics());
    return;
  }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.status(200).send(getPrometheusMetrics());
});

// Routes
app.post('/v1/auth/login', strictLimiter, validateBody(loginSchema), authController.processLogin);
// Refresh-token rotation: exchanges a valid refresh token for a new access
// token + rotated refresh token. Strictly rate-limited (credential endpoint).
// No requireAuth — the access token may already be expired; the refresh token
// is the credential here.
app.post('/v1/auth/refresh', strictLimiter, validateBody(refreshTokenSchema), authController.refreshToken.bind(authController));
app.post('/v1/auth/signup', strictLimiter, validateBody(signupSchema), authController.signup);
app.post('/v1/auth/forgot-password', strictLimiter, validateBody(otpRequestSchema), authController.requestAccountRescueOtp);
app.post('/v1/auth/verify-otp', strictLimiter, validateBody(verifyOtpSchema), authController.verifyOtp.bind(authController));
app.post('/v1/auth/reset-password', strictLimiter, validateBody(resetPasswordSchema), authController.resetPassword.bind(authController));
app.post('/v1/auth/change-password', standardLimiter, requireAuth, validateBody(changePasswordSchema), authController.changePassword.bind(authController));
app.post('/v1/auth/logout', standardLimiter, requireAuth, authController.logout.bind(authController));
app.post('/v1/auth/logout-all', standardLimiter, requireAuth, authController.logoutAll.bind(authController));
app.post('/v1/auth/send-verification', standardLimiter, requireAuth, authController.sendEmailVerificationCode.bind(authController));
app.post('/v1/auth/verify-email', standardLimiter, requireAuth, validateBody(verifyEmailSchema), authController.verifyEmailCode.bind(authController));
app.post('/v1/auth/send-phone-verification', standardLimiter, requireAuth, authController.sendPhoneVerificationCode.bind(authController));
app.post('/v1/auth/verify-phone', standardLimiter, requireAuth, validateBody(verifyPhoneSchema), authController.verifyPhoneCode.bind(authController));

app.get('/v1/events', standardLimiter, validateQuery(listEventsSchema), getAllEvents);
// NOTE: specific /v1/events/<literal> routes MUST be registered BEFORE
// /v1/events/:id or they are shadowed by the id param route.
app.get('/v1/events/mine', standardLimiter, requireAuth, getMyEvents);
app.get('/v1/events/:id', standardLimiter, getEventById);
app.post('/v1/events', standardLimiter, requireAuth, requireRole('ORGANISER', 'ADMIN'), validateBody(createEventSchema), createEvent);
// Frontend-compatible alias: user-generated events (house parties, karaoke) — any authenticated user.
app.post('/v1/events/create', standardLimiter, requireAuth, validateBody(createEventSchema), createEvent);

// --- Publication / moderation workflow (M9) ---
// Organiser lifecycle: edit while unpublished, submit for review, unpublish.
app.patch('/v1/events/:id', standardLimiter, requireAuth, validateBody(updateEventSchema), updateEvent);
app.post('/v1/events/:id/submit', standardLimiter, requireAuth, validateBody(submitForReviewSchema), publishEvent);
// Admin fast-path: ?force=true publishes without review (admins only).
app.post('/v1/events/:id/publish', standardLimiter, requireAuth, publishEvent);
app.post('/v1/events/:id/unpublish', standardLimiter, requireAuth, unpublishEvent);
// Admin moderation: approve/reject a PENDING_REVIEW event (reason required to reject).
app.post('/v1/events/:id/moderate', standardLimiter, requireAuth, requireRole('ADMIN'), validateBody(moderationDecisionSchema), moderateEvent);
// Admin moderation queue + event directory (defaults to PENDING_REVIEW, FIFO by submission).
app.get('/v1/admin/events', standardLimiter, requireAuth, requireRole('ADMIN'), adminListEvents);

// Pre-check / short-lived hold of ticket availability before checkout.
app.post('/v1/events/:id/reserve', standardLimiter, requireAuth, validateBody(reserveSeatsSchema), reserveEventTier);
// Abandon a checkout and immediately free the caller's own held seats.
app.post('/v1/events/:id/release', standardLimiter, requireAuth, validateBody(releaseSeatsSchema), releaseEventTier);

app.post('/v1/payments/checkout', standardLimiter, requireAuth, validateBody(checkoutSchema), paymentController.handleCheckout);
app.get('/v1/payments/status/:transactionId', standardLimiter, requireAuth, paymentController.getPaymentStatus);
app.post('/v1/payments/telecom-webhook', express.raw({ type: 'application/json', limit: '64kb' }), paymentController.handleTelecomCallback);
// Refund + dispute resolution (STAFF/ADMIN). Stripe refunds execute via the
// API; PayPal/MTN require the operator to reverse the capture first, then pass
// providerRefunded: true so Drexdel records the REFUNDED state.
app.post('/v1/payments/:transactionId/refund', strictLimiter, requireAuth, requireRole('STAFF', 'ADMIN'), validateBody(refundSchema), paymentController.refundPayment.bind(paymentController));

// Tickets / Wallet - public ticket CRUD for the mobile wallet + gate scan flow
app.get('/v1/tickets/me', standardLimiter, requireAuth, ticketController.listMyTickets.bind(ticketController));
app.get('/v1/tickets/:id', standardLimiter, requireAuth, ticketController.getTicket.bind(ticketController));
app.get('/v1/tickets/:id/qr', standardLimiter, requireAuth, ticketController.getQr.bind(ticketController));
app.post('/v1/tickets/:id/validate', strictLimiter, requireAuth, requireRole('STAFF', 'ADMIN'), validateBody(validateTicketSchema), ticketController.validateTicket.bind(ticketController));

// History Vault: the attendee's real attendance timeline (tickets -> events).
app.get('/v1/me/history', standardLimiter, requireAuth, historyController.getMyHistory.bind(historyController));

// Organiser Hub: real analytics + gate staff code management (OWNER only).
app.get('/v1/organizer/analytics', standardLimiter, requireAuth, requireRole('ORGANISER', 'ADMIN'), organizerController.getAnalytics.bind(organizerController));
app.post('/v1/organizer/staff-codes', strictLimiter, requireAuth, requireRole('ORGANISER', 'ADMIN'), validateBody(createStaffCodeSchema), organizerController.createStaffCode.bind(organizerController));
app.get('/v1/organizer/staff-codes', standardLimiter, requireAuth, requireRole('ORGANISER', 'ADMIN'), organizerController.listStaffCodes.bind(organizerController));
app.post('/v1/organizer/staff-codes/:id/revoke', strictLimiter, requireAuth, requireRole('ORGANISER', 'ADMIN'), organizerController.revokeStaffCode.bind(organizerController));

// Gate staff: verify a gate code (any authed user) + walk-up QR scan
// authorised by role OR a valid event-scoped gate code.
app.post('/v1/staff/verify-code', strictLimiter, requireAuth, validateBody(verifyStaffCodeSchema), organizerController.verifyStaffCode.bind(organizerController));
app.post('/v1/tickets/scan-validate', strictLimiter, requireAuth, validateBody(scanValidateSchema), ticketController.scanValidate.bind(ticketController));

// Chat / Bond Rooms (REST surface; realtime push is handled by chatBroker over Socket.IO)
app.get('/v1/chat/rooms', standardLimiter, requireAuth, chatController.listRooms.bind(chatController));
app.get('/v1/chat/rooms/:roomId/messages', standardLimiter, requireAuth, chatController.getRoomMessages.bind(chatController));
app.post('/v1/chat/rooms/:roomId/send', standardLimiter, requireAuth, validateBody(sendMessageSchema), chatController.sendMessage.bind(chatController));
app.patch('/v1/chat/rooms/:roomId/messages/:messageId', standardLimiter, requireAuth, validateBody(editMessageSchema), chatController.editMessage.bind(chatController));
app.delete('/v1/chat/rooms/:roomId/messages/:messageId', standardLimiter, requireAuth, chatController.deleteMessage.bind(chatController));
app.post('/v1/chat/rooms/:roomId/messages/:messageId/reactions', standardLimiter, requireAuth, validateBody(reactionSchema), chatController.toggleReaction.bind(chatController));
app.post('/v1/chat/rooms/:roomId/messages/:messageId/polls/:pollId/vote', standardLimiter, requireAuth, validateBody(votePollSchema), chatController.castPollVote.bind(chatController));
app.post('/v1/chat/media/upload-session', standardLimiter, requireAuth, validateBody(chatMediaUploadSchema), chatController.createMediaUploadSession.bind(chatController));

// Social graph (Event-Backed): profiles, follows, relationships, suggestions
// NOTE: specific routes MUST come before /v1/users/:identifier to avoid shadowing.
app.get('/v1/users/search', standardLimiter, requireAuth, validateQuery(searchUsersSchema), socialController.searchUsers.bind(socialController));
app.get('/v1/users/me/suggestions', standardLimiter, requireAuth, socialController.getSuggestions.bind(socialController));
// Own-profile endpoint (private fields incl. email + verification state).
// MUST stay above /v1/users/:identifier to avoid being shadowed by it.
app.get('/v1/users/me', standardLimiter, requireAuth, socialController.getMe.bind(socialController));
app.get('/v1/users/me/relationship/:id', standardLimiter, requireAuth, socialController.getRelationship.bind(socialController));
app.post('/v1/users/:id/follow', standardLimiter, requireAuth, socialController.followUser.bind(socialController));
app.delete('/v1/users/:id/follow', standardLimiter, requireAuth, socialController.unfollowUser.bind(socialController));
app.post('/v1/users/:id/block', standardLimiter, requireAuth, socialController.blockUser.bind(socialController));
app.delete('/v1/users/:id/block', standardLimiter, requireAuth, socialController.unblockUser.bind(socialController));
app.post('/v1/users/:id/report', standardLimiter, requireAuth, validateBody(reportUserSchema), socialController.reportUser.bind(socialController));
app.get('/v1/users/:id/followers', standardLimiter, requireAuth, socialController.getFollowers.bind(socialController));
app.get('/v1/users/:id/following', standardLimiter, requireAuth, socialController.getFollowing.bind(socialController));
app.get('/v1/users/:identifier', standardLimiter, requireAuth, socialController.getPublicProfile.bind(socialController));
app.patch('/v1/users/me', standardLimiter, requireAuth, validateBody(updateMeSchema), socialController.updateMe.bind(socialController));
app.post('/v1/me/push-token', standardLimiter, requireAuth, validateBody(registerPushTokenSchema), socialController.registerPushToken.bind(socialController));
// GDPR Article 17 — Right to Erasure (account deletion)
app.post('/v1/me/delete', standardLimiter, requireAuth, validateBody(deleteAccountSchema), deleteMyAccount);

// Presence ("Who's here now") - ticket-verified + geofenced, friends-only
app.post('/v1/presence/heartbeat', standardLimiter, requireAuth, validateBody(heartbeatSchema), presenceController.heartbeat.bind(presenceController));
app.get('/v1/presence/events', standardLimiter, requireAuth, presenceController.getEventsWithFriendsPresent.bind(presenceController));
app.get('/v1/presence/notifications', standardLimiter, requireAuth, presenceController.getFriendArrivals.bind(presenceController));
app.delete('/v1/presence/notifications', standardLimiter, requireAuth, presenceController.clearFriendArrivals.bind(presenceController));
app.get('/v1/presence/visibility', standardLimiter, requireAuth, presenceController.getPresenceVisibility.bind(presenceController));
app.patch('/v1/presence/visibility', standardLimiter, requireAuth, validateBody(presenceVisibilitySchema), presenceController.setPresenceVisibility.bind(presenceController));
// Privacy operation: immediately stop sharing presence at every event
// (purges the user's presence keys + arrival feed — not just future heartbeats).
app.delete('/v1/presence', standardLimiter, requireAuth, presenceController.stopSharingPresence.bind(presenceController));

// Client-side crash reporting (React Native ErrorBoundary -> dev triage)
app.post('/v1/errors/report', standardLimiter, requireAuth, validateBody(reportErrorSchema), errorReportController.report.bind(errorReportController));
app.get('/v1/errors/reports', standardLimiter, requireAuth, requireRole('ADMIN'), validateQuery(listErrorReportsSchema), errorReportController.listReports.bind(errorReportController));

// Direct messages / conversations
app.get('/v1/conversations', standardLimiter, requireAuth, conversationController.listInbox.bind(conversationController));
app.post('/v1/conversations/dm', standardLimiter, requireAuth, validateBody(startDmSchema), conversationController.startOrGetDm.bind(conversationController));
app.get('/v1/conversations/:id/messages', standardLimiter, requireAuth, conversationController.getMessages.bind(conversationController));
app.post('/v1/conversations/:id/messages', standardLimiter, requireAuth, validateBody(sendDmSchema), conversationController.sendMessage.bind(conversationController));
app.post('/v1/conversations/:id/read', standardLimiter, requireAuth, conversationController.markRead.bind(conversationController));

// Group conversations
app.post('/v1/conversations/group', standardLimiter, requireAuth, validateBody(createGroupSchema), conversationController.createGroup.bind(conversationController));
app.patch('/v1/conversations/:id', standardLimiter, requireAuth, validateBody(updateGroupSchema), conversationController.updateGroup.bind(conversationController));
app.post('/v1/conversations/:id/members', standardLimiter, requireAuth, validateBody(addMembersSchema), conversationController.addMembers.bind(conversationController));
app.delete('/v1/conversations/:id/members/:userId', standardLimiter, requireAuth, conversationController.removeMember.bind(conversationController));
app.post('/v1/conversations/:id/leave', standardLimiter, requireAuth, conversationController.leaveGroup.bind(conversationController));
app.post('/v1/conversations/:id/members/:userId/admin', standardLimiter, requireAuth, conversationController.transferAdmin.bind(conversationController));
app.delete('/v1/conversations/:id', standardLimiter, requireAuth, conversationController.dissolveGroup.bind(conversationController));

// Media Posts / Upload Feature
app.post('/v1/media/upload-session', standardLimiter, requireAuth, validateBody(uploadMediaSchema), postController.createUploadSession.bind(postController));
app.post('/v1/posts', standardLimiter, requireAuth, validateBody(createPostSchema), postController.createPost.bind(postController));
app.get('/v1/posts/feed', standardLimiter, requireAuth, validateQuery(z.object({ page: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().default(1)), limit: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().max(100).default(20)), eventId: z.string().optional(), mediaType: z.enum(['IMAGE', 'VIDEO']).optional() })), postController.listFeed.bind(postController));
app.get('/v1/posts/saved', standardLimiter, requireAuth, validateQuery(z.object({ page: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().default(1)), limit: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().max(100).default(20)) })), postController.listSavedPosts.bind(postController));
app.get('/v1/posts/:id', standardLimiter, requireAuth, postController.getPost.bind(postController));
app.delete('/v1/posts/:id', standardLimiter, requireAuth, postController.deletePost.bind(postController));

app.get('/v1/posts/:id/comments', standardLimiter, requireAuth, validateQuery(z.object({ page: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().default(1)), limit: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().max(100).default(20)), parentCommentId: z.string().optional() })), postController.listComments.bind(postController));
app.post('/v1/posts/:id/comments', standardLimiter, requireAuth, validateBody(createCommentSchema), postController.createComment.bind(postController));
app.delete('/v1/posts/:id/comments/:commentId', standardLimiter, requireAuth, postController.deleteComment.bind(postController));

app.post('/v1/posts/:id/like', standardLimiter, requireAuth, postController.toggleLike.bind(postController));
app.get('/v1/posts/:id/likes', standardLimiter, requireAuth, validateQuery(z.object({ page: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().default(1)), limit: z.preprocess((v) => typeof v === 'string' ? Number(v) : v, z.number().int().positive().max(100).default(20)) })), postController.listLikes.bind(postController));

app.post('/v1/posts/:id/share', standardLimiter, requireAuth, validateBody(shareSchema), postController.sharePost.bind(postController));

app.patch('/v1/posts/:id', standardLimiter, requireAuth, validateBody(editPostSchema), postController.editPost.bind(postController));
app.post('/v1/posts/:id/report', standardLimiter, requireAuth, validateBody(reportPostSchema), postController.reportPost.bind(postController));
app.post('/v1/posts/:id/save', standardLimiter, requireAuth, postController.savePost.bind(postController));
app.get('/v1/posts/:id/saves', standardLimiter, requireAuth, postController.listSaves.bind(postController));

// Admin moderation queue for reported posts. reportPost persists reports and
// flags the post, but with no read surface the flag is write-only. Mirrors
// GET /v1/admin/events.
app.get('/v1/admin/posts/reports', standardLimiter, requireAuth, requireRole('ADMIN'), postController.adminListPostReports.bind(postController));

// --- C3: Admin CS console ---
// Act on a reported post. remove = soft-delete (feed + GET already hide
// soft-deleted rows), bypassing the author-only deletePost route by design;
// dismiss = clear the flag. Either way every OPEN report resolves with
// who/what/when, so the queue never re-serves a decided item.
app.post('/v1/admin/posts/:postId/moderate', standardLimiter, requireAuth, requireRole('ADMIN'), validateBody(moderatePostSchema), adminController.moderatePost.bind(adminController));
// Payment lookup for CS — ?status=DISPUTED is the chargeback queue that feeds
// POST /v1/payments/:transactionId/refund (the refund primitive already
// existed; operators had no way to FIND the transaction to refund).
app.get('/v1/admin/payments', standardLimiter, requireAuth, requireRole('ADMIN'), adminController.listPayments.bind(adminController));
// User-report queue (writes have existed since POST /v1/users/:id/report —
// this is the read surface) + ban/unban. Literal /admin/users/reports is
// registered before any param route could shadow it (same rule as
// /events/mine vs /events/:id).
app.get('/v1/admin/users/reports', standardLimiter, requireAuth, requireRole('ADMIN'), adminController.listUserReports.bind(adminController));
app.post('/v1/admin/users/:userId/ban', standardLimiter, requireAuth, requireRole('ADMIN'), validateBody(banUserSchema), adminController.banUser.bind(adminController));
app.delete('/v1/admin/users/:userId/ban', standardLimiter, requireAuth, requireRole('ADMIN'), adminController.unbanUser.bind(adminController));

// Initialize WebSocket
chatBroker.initialize(server).catch((err) => logger.error({ err }, 'WebSocket broker failed to initialize'));

/**
 * OTP provider delivery verification at boot.
 *
 * "Implemented but unverified" is how recovery channels silently break, so
 * the server PROVES its configured transports accept traffic right after
 * startup: SMTP via an authenticated connection check, Twilio via a live
 * account fetch. Neither sends a message. Results are logged definitively
 * so deployment checks and alerting can key off them. Non-blocking and
 * fully error-contained — a provider outage never prevents boot.
 */
void (async () => {
  try {
    const isProd = process.env.NODE_ENV === 'production';

    if (isMailConfigured()) {
      const mail = await verifyMailTransport(true);
      if (mail.ok) {
        logger.info('OTP email provider verified: SMTP connection + auth OK');
      } else {
        logger.error({ error: mail.error }, 'OTP email provider verification FAILED — password-reset/verification emails will not be delivered');
        if (isProd) captureError(new Error(`SMTP verification failed: ${mail.error}`), { channel: 'otp-email' });
      }
    } else if (isProd) {
      logger.error({}, 'OTP email delivery DISABLED: SMTP_HOST is not set; verification/reset codes are log-only');
    } else {
      logger.warn({}, 'OTP email delivery DISABLED: SMTP_HOST is not set; verification/reset codes are log-only');
    }

    if (isSmsConfigured()) {
      const sms = await verifySmsTransport(true);
      if (sms.ok) {
        logger.info('OTP SMS provider verified: Twilio credentials OK');
      } else {
        logger.error({ error: sms.error }, 'OTP SMS provider verification FAILED — password-reset/verification SMS will not be delivered');
        if (isProd) captureError(new Error(`Twilio verification failed: ${sms.error}`), { channel: 'otp-sms' });
      }
    } else if (isProd) {
      logger.error({}, 'OTP SMS delivery DISABLED: Twilio env vars are not set; verification/reset codes are log-only');
    } else {
      logger.warn({}, 'OTP SMS delivery DISABLED: Twilio env vars are not set; verification/reset codes are log-only');
    }
  } catch (err) {
    // Never let boot-time verification crash the process or tests.
    logger.error({ err }, 'OTP provider verification crashed (non-fatal)');
  }
})();

// Error handler (must be last)
app.use(errorHandler);

// Graceful shutdown
const gracefulShutdown = async (signal: string) => {
  logger.info({ signal }, 'Shutdown initiated');

  // O3: failsafe timer scheduled FIRST so a hung close still exits.
  const failsafe = setTimeout(() => {
    logger.error('Forced exit after grace period');
    process.exit(1);
  }, 30000);
  failsafe.unref();

  server.close(() => {
    logger.info('HTTP server closed');
  });

  try {
    // O3: drain realtime connections + Redis before exiting the process.
    await chatBroker.close();
    await closeRedis();
    await disconnectDB();
    logger.info('Drexdel services stopped');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during shutdown');
    process.exit(1);
  }
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Global error handlers
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  captureError(err);
  gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  const reasonErr = reason instanceof Error ? reason : new Error(String(reason));
  logger.fatal({ err: reasonErr }, 'Unhandled rejection');
  captureError(reasonErr);
});

// Export the Express app + underlying http server so integration tests and
// external harnesses can import them without binding to BACKEND_PORT.
export { app, server };

// Only bind to BACKEND_PORT when this module is executed directly (i.e. via
// `npm start` / `npm run dev`). When imported by tooling or tests, require.main
// is the importer, so we skip listening and leave the caller in control of the
// socket lifecycle.
if (require.main === module) {
  server.listen(BACKEND_PORT, BACKEND_HOST, () => {
    logger.info({ host: BACKEND_HOST, port: BACKEND_PORT }, 'Drexdel API started');
    logger.info({ adapter: process.env.USE_REDIS_ADAPTER || 'default' }, 'Redis adapter configured');
  });
}
