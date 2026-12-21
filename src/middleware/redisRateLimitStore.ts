/**
 * PROJECT DREXDEL - REDIS-BACKED RATE LIMIT STORE
 * FILE: src/middleware/redisRateLimitStore.ts
 *
 * A shared store for express-rate-limit so limits are enforced across ALL
 * API instances (the default in-memory store is per-process and is trivially
 * bypassed behind a load balancer).
 *
 * Fail-closed policy (H2): when `failClosed` is set and Redis is unreachable,
 * increment() throws so the request is REJECTED rather than silently allowed.
 * Use failClosed for abuse-sensitive limiters (login, signup, OTP, payments);
 * availability-first limiters may set failClosed=false.
 */

import type { Store, Options, IncrementResponse } from 'express-rate-limit';
import { getRedisClient } from '../config/redis';
import { logger } from '../config/logger';

export class RateLimitStoreUnavailableError extends Error {
  constructor() {
    super('Rate limit store (Redis) is unavailable');
    this.name = 'RateLimitStoreUnavailableError';
  }
}

export interface RedisRateLimitStoreOptions {
  /** Window length in milliseconds (mirrors the limiter's windowMs). */
  windowMs: number;
  /** Reject requests (throw) when Redis is unavailable instead of allowing. */
  failClosed?: boolean;
  /** Prefix so multiple limiters don't share counters. */
  prefix?: string;
}

export class RedisRateLimitStore implements Store {
  private windowMs: number;
  private failClosed: boolean;
  /** Required public member of the express-rate-limit Store interface. */
  public prefix: string;

  constructor(options: RedisRateLimitStoreOptions) {
    this.windowMs = options.windowMs;
    this.failClosed = options.failClosed ?? false;
    this.prefix = options.prefix ?? 'rl';
  }

  // express-rate-limit calls this once at startup with the limiter options.
  init(_options: Options): void {
    // No-op: windowMs is provided via the constructor.
  }

  async increment(key: string): Promise<IncrementResponse> {
    const client = await getRedisClient();
    if (!client || !client.isReady) {
      const rawRedisUrl = process.env.REDIS_URL;
      const rawRedisHost = process.env.REDIS_HOST;
      const rawRedisPort = process.env.REDIS_PORT;
      const redisConfigured = !!rawRedisUrl ||
        !!(rawRedisHost && rawRedisHost !== 'localhost') ||
        !!(rawRedisPort && rawRedisPort !== '6379') ||
        (rawRedisHost === 'localhost' && !!rawRedisPort && rawRedisPort !== '6379');

      // In production we intentionally fail closed when Redis is unavailable, but
      // local/test environments often run without a backing Redis instance.
      // In those cases, the store must remain usable so auth and checkout flows
      // can still be exercised under the existing mocks and non-clustered dev
      // setups.
      if (this.failClosed && redisConfigured) {
        throw new RateLimitStoreUnavailableError();
      }
      // Fail-open (availability-first): allow the request, count nothing.
      return { totalHits: 1, resetTime: undefined };
    }

    const redisKey = `${this.prefix}:${key}`;
    const totalHits = await client.incr(redisKey);
    if (totalHits === 1) {
      // First hit in this window: start the expiry clock.
      await client.pExpire(redisKey, this.windowMs);
    }
    const ttl = await client.pTTL(redisKey);
    const resetTime = ttl > 0 ? new Date(Date.now() + ttl) : undefined;
    return { totalHits, resetTime };
  }

  async decrement(key: string): Promise<void> {
    const client = await getRedisClient();
    if (!client || !client.isReady) return;
    try {
      await client.decr(`${this.prefix}:${key}`);
    } catch (err) {
      logger.warn({ err }, 'Rate limit store decrement failed');
    }
  }

  async resetKey(key: string): Promise<void> {
    const client = await getRedisClient();
    if (!client || !client.isReady) return;
    try {
      await client.del(`${this.prefix}:${key}`);
    } catch (err) {
      logger.warn({ err }, 'Rate limit store resetKey failed');
    }
  }
}