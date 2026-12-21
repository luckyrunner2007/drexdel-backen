import { createClient, RedisClientType } from 'redis';
import { logger } from './logger';

let redisClient: RedisClientType | null = null;
// O1: transient failure tracking instead of a permanent latch. The old code
// latched `redisUnavailable = true` FOREVER after a single error, permanently
// degrading auth/rate-limits/dedup even after Redis recovered. Now we retry
// after a short cooldown so a Redis blip self-heals.
let lastFailureAt = 0;
const RETRY_COOLDOWN_MS = 5_000;

export function getRedisSocketConfig() {
  const raw = process.env.REDIS_URL || process.env.REDIS_HOST || 'localhost';

  if (raw.startsWith('redis://') || raw.startsWith('rediss://')) {
    return { url: raw };
  }

  const isTls = process.env.REDIS_TLS === 'true';
  const password = process.env.REDIS_PASSWORD ? encodeURIComponent(process.env.REDIS_PASSWORD) : undefined;
  const port = parseInt(process.env.REDIS_PORT || '6379', 10);
  const scheme = isTls ? 'rediss' : 'redis';
  const auth = password ? `:${password}@` : '';

  return {
    url: `${scheme}://${auth}${raw}:${port}`,
  };
}

export async function getRedisClient(): Promise<RedisClientType | null> {
  // O1: allow a reconnect attempt once the cooldown has elapsed.
  const coolingDown = Date.now() - lastFailureAt < RETRY_COOLDOWN_MS;
  if (coolingDown) return null;
  if (redisClient?.isReady) return redisClient;

  try {
    if (!redisClient) {
      redisClient = createClient(getRedisSocketConfig());
      redisClient.on('error', (err) => {
        lastFailureAt = Date.now();
        logger.error({ err: err.message }, 'Redis error');
      });
    }
    if (!redisClient.isReady) {
      await redisClient.connect();
      logger.info('Redis connected');
    }
    return redisClient;
  } catch (err: any) {
    lastFailureAt = Date.now();
    logger.warn({ err: err?.message }, 'Redis unavailable; will retry in 5s');
    return null;
  }
}

/** O3: close the Redis connection during graceful shutdown. */
export async function closeRedis(): Promise<void> {
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      try {
        redisClient.disconnect();
      } catch {
        /* already closed */
      }
    }
    redisClient = null;
  }
}

/**
 * Health probe for Redis. Returns { healthy, error } so orchestrators and the
 * `/ready` probe can distinguish "Redis is down" (fail the readiness gate) from
 * "Redis is fine". Unlike cacheGet, this never conflates "key absent" with
 * "Redis unreachable" and does not trigger the cooldown latch.
 */
export async function checkRedisHealth(): Promise<{ healthy: boolean; error?: string }> {
  try {
    const client = await getRedisClient();
    if (!client) return { healthy: false, error: 'Redis unavailable (cooldown or unreachable)' };
    await client.ping();
    return { healthy: true };
  } catch (err: any) {
    return { healthy: false, error: err?.message || 'Redis ping failed' };
  }
}

// For BullMQ — returns config object
export function getRedisConnection() {
  const raw = process.env.REDIS_URL || process.env.REDIS_HOST || 'localhost';

  if (raw.startsWith('redis://') || raw.startsWith('rediss://')) {
    const parsed = new URL(raw);
    return {
      host: parsed.hostname,
      port: parseInt(parsed.port || (parsed.protocol === 'rediss:' ? '6380' : '6379'), 10),
      username: parsed.username || undefined,
      password: parsed.password || process.env.REDIS_PASSWORD,
      tls: parsed.protocol === 'rediss:' ? {} : undefined,
      // O2: BullMQ requires this to avoid MaxRetriesPerRequestError wedging
      // the worker/queue when Redis briefly drops.
      maxRetriesPerRequest: null,
    };
  }

  const isTls = process.env.REDIS_TLS === 'true';

  return {
    host: raw,
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD,
    tls: isTls ? {} : undefined,
    // O2: required by BullMQ (see above).
    maxRetriesPerRequest: null,
  };
}

// Cache helpers — swap to ElastiCache later without touching code
export async function cacheGet(key: string): Promise<string | null> {
  const client = await getRedisClient();
  if (!client) return null;
  return client.get(key);
}

/**
 * Status-aware cache read. Unlike cacheGet (which conflates "key absent"
 * with "Redis unreachable"), this lets security-critical callers apply a
 * fail-closed policy when Redis is down (e.g. the JWT revocation check
 * must NOT silently accept revoked tokens).
 */
export async function cacheGetWithStatus(
  key: string
): Promise<{ status: 'ok'; value: string | null } | { status: 'unavailable' }> {
  const client = await getRedisClient();
  if (!client || !client.isReady) return { status: 'unavailable' };
  try {
    return { status: 'ok', value: await client.get(key) };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function cacheSet(key: string, value: string, ttlSeconds: number): Promise<void> {
  const client = await getRedisClient();
  if (!client) return;
  await client.setEx(key, ttlSeconds, value);
}

export async function cacheDelete(key: string): Promise<void> {
  const client = await getRedisClient();
  if (!client) return;
  await client.del(key);
}

/**
 * Atomic counter increment. Returns the post-increment value, or `null` when
 * Redis is unavailable (callers must degrade gracefully — never assume 0).
 *
 * Atomicity matters for the ticket-hold counters: a read-modify-write via
 * cacheGet/cacheSet lets two concurrent buyers both read the same value and
 * overwrite each other, which is exactly the oversell this guards against.
 */
export async function cacheIncrBy(key: string, delta: number, ttlSeconds: number): Promise<number | null> {
  const client = await getRedisClient();
  if (!client) return null;
  try {
    const value = await client.incrBy(key, delta);
    // Refresh the sliding expiry on every touch so an active checkout window
    // is never cut short by a hold placed earlier in the same session.
    if (ttlSeconds > 0) await client.expire(key, ttlSeconds);
    return value;
  } catch (err: any) {
    logger.warn({ err: err?.message, key }, 'cacheIncrBy failed');
    return null;
  }
}

/** Atomic counter decrement. Returns the post-decrement value, or null when Redis is unavailable. */
export async function cacheDecrBy(key: string, delta: number): Promise<number | null> {
  const client = await getRedisClient();
  if (!client) return null;
  try {
    return await client.decrBy(key, delta);
  } catch (err: any) {
    logger.warn({ err: err?.message, key }, 'cacheDecrBy failed');
    return null;
  }
}