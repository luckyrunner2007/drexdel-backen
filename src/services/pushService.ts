/**
 * PROJECT DREXDEL - PUSH NOTIFICATION SERVICE
 * FILE: src/services/pushService.ts
 *
 * Sends device pushes through the Expo Push API (works with expo-notifications
 * tokens on Android/iOS dev-builds and standalone builds). Follows the same
 * graceful-degradation contract as emailService/smsService: when no token is
 * registered the delivery degrades to a structured log entry and never breaks
 * the calling flow.
 *
 * Delivery points wired:
 *   - Ticket delivery worker   -> "Your ticket is ready"
 *   - chatBroker new DM        -> "New message from X"
 *   - presence arrival         -> "X just arrived at Y"
 *   - group lifecycle (REST)   -> "added to / removed from / admin of / dissolved"
 */

import { logger } from '../config/logger';
import { prisma } from '../config/db';
import { getRedisClient } from '../config/redis';

/**
 * Expo Push Service endpoints.
 *
 * O6: the host is `exp.host` — Expo's own connectivity checks are `dig exp.host`
 * / `curl https://exp.host/`, and every published SDK posts to
 * `https://exp.host/--/api/v2/push/…`. The previous value
 * (`https://exp.expo.dev/v2/push/send`) is not the push API, so every push in
 * production failed with a non-OK status that was only logged as a warning.
 */
const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_ENDPOINT = 'https://exp.host/--/api/v2/push/getReceipts';

/** Expo rejects more than 100 messages per `/push/send` request. */
const EXPO_MAX_MESSAGES_PER_REQUEST = 100;
/** Expo documents up to 1000 ids per `/push/getReceipts`; chunk well below that. */
const EXPO_MAX_RECEIPT_IDS_PER_REQUEST = 300;
/** Only tokens that resolve to `ExpoPushToken[...]` are worth sending. */
const EXPO_TOKEN_PREFIX = 'ExpoPushToken';

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, any>;
}

/** A per-message result from `/push/send`. */
interface ExpoPushTicket {
  status?: 'ok' | 'error';
  /** Receipt id — present for `status: 'ok'`. NOT the token. */
  id?: string;
  message?: string;
  details?: { error?: string; [key: string]: unknown };
}

/** A per-message result from `/push/getReceipts`, keyed by receipt id. */
interface ExpoPushReceipt {
  status?: 'ok' | 'error';
  message?: string;
  details?: { error?: string; [key: string]: unknown };
}

/**
 * The canonical error code lives in `details.error` (per Expo's ticket/receipt
 * schemas and its own SDKs). `message` is human-readable prose and must never be
 * pattern-matched for codes — the previous implementation did exactly that, so
 * dead tokens were essentially never detected.
 */
function ticketErrorCode(entry: ExpoPushTicket | ExpoPushReceipt | undefined): string | null {
  const code = entry?.details?.error;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

/**
 * `DeviceNotRegistered` means the app was uninstalled or the token was revoked:
 * the token will never work again, so the user record should drop it.
 *
 * The other codes must NOT delete a token:
 *   - `MessageRateExceeded` / `MessageTooBig` are transient or message-specific —
 *     the device is perfectly reachable.
 *   - `InvalidCredentials` is an OPERATOR misconfiguration of FCM/APNs keys;
 *     treating it as a dead token would wipe every user's token because of one
 *     bad deploy. It is surfaced as an error log instead.
 */
const DEAD_TOKEN_ERROR_CODES = new Set(['DeviceNotRegistered']);
const OPERATOR_ERROR_CODES = new Set(['InvalidCredentials']);

/** Redis key holding `receiptId -> push token`, plus the set of pending ids. */
const RECEIPT_KEY_PREFIX = 'push:receipt:';
const PENDING_RECEIPTS_KEY = 'push:receipts:pending';
const RECEIPT_TTL_SECONDS = 24 * 60 * 60;

export interface PushDispatchResult {
  attempted: number;
  accepted: number;
  deadTokensRemoved: number;
}


/** Fire-and-forget push to one user's registered device. Never throws. */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { devicePushToken: true },
    });
    const token = user?.devicePushToken;
    if (!token) {
      logger.info({ userId, title: payload.title }, '[PUSH LOG] No device token registered');
      return;
    }
    await sendPushToTokens([token], payload);
  } catch (err) {
    logger.warn({ err, userId }, 'Push dispatch failed (non-fatal)');
  }
}

/** Redis handle type, so the receipt helpers stay typed without `any`. */
type ReceiptClient = NonNullable<Awaited<ReturnType<typeof getRedisClient>>>;

/**
 * Drop tokens Expo has permanently invalidated. One query per chunk instead of
 * one per token, so a chunk full of uninstalled apps is a single round-trip.
 */
async function removeDeadTokens(tokens: string[], errorCode: string): Promise<number> {
  const unique = Array.from(new Set(tokens.filter((t) => typeof t === 'string' && t.length > 0)));
  if (unique.length === 0) return 0;
  try {
    const { count } = await prisma.user.updateMany({
      where: { devicePushToken: { in: unique } },
      data: { devicePushToken: null },
    });
    logger.info(
      { errorCode, deadTokens: unique.length, usersUpdated: count },
      'Removed dead Expo push tokens'
    );
    return unique.length;
  } catch (err) {
    logger.warn({ err }, 'Failed to remove dead push tokens');
    return 0;
  }
}

/**
 * Remember `receiptId -> token` so the receipt pass can tell which device a
 * failure belongs to (the receipt payload carries no token). Degrades silently
 * when Redis is down: delivery still happened, we just cannot confirm it.
 */
async function rememberPendingReceipt(receiptId: string, token: string): Promise<void> {
  try {
    const client = await getRedisClient();
    if (!client) return;
    await client.setEx(`${RECEIPT_KEY_PREFIX}${receiptId}`, RECEIPT_TTL_SECONDS, token);
    await client.sAdd(PENDING_RECEIPTS_KEY, receiptId);
  } catch (err) {
    logger.warn({ err, receiptId }, 'Failed to record a pending push receipt');
  }
}

async function readReceiptToken(client: ReceiptClient, receiptId: string): Promise<string | null> {
  try {
    return (await client.get(`${RECEIPT_KEY_PREFIX}${receiptId}`)) || null;
  } catch {
    return null;
  }
}

async function forgetReceipts(client: ReceiptClient, receiptIds: string[]): Promise<void> {
  if (receiptIds.length === 0) return;
  try {
    await client.sRem(PENDING_RECEIPTS_KEY, receiptIds);
    await client.del(receiptIds.map((id) => `${RECEIPT_KEY_PREFIX}${id}`));
  } catch (err) {
    logger.warn({ err }, 'Failed to clear processed push receipts');
  }
}

/**
 * Batch send to explicit Expo push tokens.
 *
 * Contract (Expo Push Service):
 *  - at most 100 messages per request;
 *  - tickets are returned POSITIONALLY ALIGNED with the request messages and the
 *    response never contains the token, so index correlation is the only way to
 *    attribute an error to a device;
 *  - the error identity is `details.error`, never `message`;
 *  - `status: 'ok'` only means Expo queued it — real delivery is confirmed
 *    later through `/push/getReceipts` (see checkPushReceipts).
 *
 * Never throws: push is best-effort and must not break ticket/chat flows.
 */
export async function sendPushToTokens(tokens: string[], payload: PushPayload): Promise<PushDispatchResult> {
  const valid = tokens.filter((t) => typeof t === 'string' && t.startsWith(EXPO_TOKEN_PREFIX));
  const result: PushDispatchResult = { attempted: valid.length, accepted: 0, deadTokensRemoved: 0 };
  if (valid.length === 0) return result;

  for (let i = 0; i < valid.length; i += EXPO_MAX_MESSAGES_PER_REQUEST) {
    const chunk = valid.slice(i, i + EXPO_MAX_MESSAGES_PER_REQUEST);
    try {
      const response = await fetch(EXPO_PUSH_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(
          chunk.map((to) => ({ to, title: payload.title, body: payload.body, data: payload.data ?? {}, sound: 'default' }))
        ),
      });

      if (!response.ok) {
        logger.error({ status: response.status, messages: chunk.length }, 'Expo push API rejected a chunk');
        continue;
      }

      const body: any = await response.json().catch(() => null);
      const tickets: ExpoPushTicket[] = Array.isArray(body?.data) ? body.data : [];
      if (Array.isArray(body?.errors) && body.errors.length > 0) {
        logger.error({ errors: body.errors }, 'Expo push API returned request-level errors');
      }

      const deadTokens: string[] = [];
      let deadCode = 'DeviceNotRegistered';
      const accepted: Array<{ receiptId: string; token: string }> = [];

      chunk.forEach((token, index) => {
        const ticket = tickets[index]; // positional alignment is the documented contract
        const code = ticketErrorCode(ticket);

        if (ticket?.status === 'ok') {
          result.accepted++;
          if (ticket.id) accepted.push({ receiptId: ticket.id, token });
          return;
        }
        if (code && DEAD_TOKEN_ERROR_CODES.has(code)) {
          deadTokens.push(token);
          deadCode = code;
          return;
        }
        if (code && OPERATOR_ERROR_CODES.has(code)) {
          // Config problem, not a dead device — a bad FCM/APNs deploy must not
          // wipe valid tokens, so this is loud but non-destructive.
          logger.error(
            { errorCode: code, message: ticket?.message },
            'Expo push credentials rejected by the provider — check FCM/APNs configuration (tokens left intact)'
          );
          return;
        }
        logger.warn({ errorCode: code, message: ticket?.message, status: ticket?.status }, 'Expo push reported a per-message error');
      });

      if (deadTokens.length > 0) {
        result.deadTokensRemoved += await removeDeadTokens(deadTokens, deadCode);
      }
      for (const entry of accepted) {
        await rememberPendingReceipt(entry.receiptId, entry.token);
      }
    } catch (err) {
      // Only this chunk failed; the remaining chunks still go out.
      logger.warn({ err, messages: chunk.length }, 'Expo push request failed for a chunk (non-fatal)');
    }
  }

  return result;
}

/**
 * O6: confirm delivery by fetching push receipts for the tickets Expo accepted.
 *
 * A `status: 'ok'` ticket only means "queued at Expo". A device that uninstalled
 * the app (or whose token was revoked) is typically only revealed here, as
 * `details.error === 'DeviceNotRegistered'` — so without this pass dead tokens
 * accumulate forever and every future push keeps paying for them.
 *
 * Pending ids are tracked in Redis (written by sendPushToTokens). Ids whose
 * receipt has not been produced yet stay pending and are retried next pass, and
 * the whole pass degrades to a warning if Redis is unavailable.
 */
export async function checkPushReceipts(
  limit: number = EXPO_MAX_RECEIPT_IDS_PER_REQUEST
): Promise<{ checked: number; deadTokensRemoved: number }> {
  const summary = { checked: 0, deadTokensRemoved: 0 };

  let client: ReceiptClient | null = null;
  try {
    client = await getRedisClient();
  } catch {
    client = null;
  }
  if (!client) {
    logger.warn('Push receipt check skipped: Redis unavailable');
    return summary;
  }

  let ids: string[] = [];
  try {
    ids = await client.sMembers(PENDING_RECEIPTS_KEY);
  } catch (err) {
    logger.warn({ err }, 'Push receipt check could not read pending ids');
    return summary;
  }
  if (ids.length === 0) return summary;

  for (let i = 0; i < ids.length; i += limit) {
    const chunk = ids.slice(i, i + limit);
    try {
      const response = await fetch(EXPO_RECEIPTS_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ids: chunk }),
      });
      if (!response.ok) {
        logger.error({ status: response.status, ids: chunk.length }, 'Expo receipt API rejected a chunk');
        continue;
      }

      const body: any = await response.json().catch(() => null);
      const receipts: Record<string, ExpoPushReceipt> =
        body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : {};

      const deadTokens: string[] = [];
      let deadCode = 'DeviceNotRegistered';
      const resolved: string[] = [];

      for (const receiptId of chunk) {
        const receipt = receipts[receiptId];
        if (!receipt) continue; // Not produced yet — keep it pending for the next pass.
        summary.checked++;
        resolved.push(receiptId);

        const code = ticketErrorCode(receipt);
        if (receipt.status === 'error' && code && DEAD_TOKEN_ERROR_CODES.has(code)) {
          deadCode = code;
          const token = await readReceiptToken(client, receiptId);
          if (token) deadTokens.push(token);
        } else if (receipt.status === 'error' && code && OPERATOR_ERROR_CODES.has(code)) {
          logger.error(
            { errorCode: code, message: receipt.message },
            'Expo receipt: push credentials rejected by the provider — check FCM/APNs configuration (tokens left intact)'
          );
        } else if (receipt.status === 'error') {
          logger.warn({ errorCode: code, message: receipt.message }, 'Expo receipt reported a delivery error');
        }
      }

      if (deadTokens.length > 0) {
        summary.deadTokensRemoved += await removeDeadTokens(deadTokens, deadCode);
      }
      // Only forget receipts we actually resolved, so slow receipts are retried.
      await forgetReceipts(client, resolved);
    } catch (err) {
      logger.warn({ err, ids: chunk.length }, 'Push receipt check failed for a chunk (non-fatal)');
    }
  }

  return summary;
}

