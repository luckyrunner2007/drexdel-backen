import { Request, Response } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { prisma } from '../config/db';
import { cacheSet, cacheGet, getRedisClient } from '../config/redis';
import { randomInt, randomBytes, createHash, timingSafeEqual, randomUUID } from 'crypto';
import { logger } from '../config/logger';
import { sendOtpEmail } from '../services/emailService';
import { sendOtpSms } from '../services/smsService';

/**
 * Refresh-token lifecycle constants.
 * - Refresh tokens are long-lived (7 days) but ROTATED on every mint so a
 *   stolen token dies after its next use (detect & reject reuse).
 * - The raw token is never stored; only its SHA-256 hash is kept server-side,
 *   so a Redis exfiltration does not yield usable credentials.
 */
const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const REFRESH_TOKEN_PREFIX = 'refresh:';
/** Hash a refresh token for storage/verification (constant-time compare). */
const REFRESH_HASH_ALGO = 'sha256';

// Validation schemas
export const loginSchema = z.object({
  identity: z.string().min(3).max(255),
  password: z.string().min(8).max(128),
});

export const signupSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(255),
  username: z.string().trim().min(2).max(30).regex(/^[a-zA-Z0-9_.]+$/).optional(),
  phoneNumber: z.string().trim().min(7).max(30).optional(),
  password: z.string().min(8).max(128),
});

export const otpRequestSchema = z.object({
  identity: z.string().min(3).max(255),
});


// Password strength validator
function validatePasswordStrength(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters long.';
  if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter.';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must contain at least one digit.';
  return null;
}



export const verifyOtpSchema = z.object({
  identity: z.string().min(3).max(255),
  otp: z.string().min(4).max(10),
});

export const resetPasswordSchema = z.object({
  identity: z.string().min(3).max(255),
  newPassword: z.string().min(8).max(128),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(8).max(128),
  newPassword: z.string().min(8).max(128),
});

export const verifyEmailSchema = z.object({
  code: z.string().min(4).max(10),
});

export const verifyPhoneSchema = z.object({
  code: z.string().min(4).max(10),
});

/**
 * Refresh-token rotation request. The client presents the userId it logged in
 * with plus the opaque refresh token issued at login/last rotation.
 */
export const refreshTokenSchema = z.object({
  userId: z.string().min(1).max(64),
  refreshToken: z.string().min(16).max(128),
});



// Token blacklist for logout - stored in Redis with token expiry
const TOKEN_BLACKLIST_PREFIX = 'token:blacklist:';

const SALT_ROUNDS = 12;

/**
 * Issue a 24h access token.
 *
 * M8 claims:
 *  - `jti` — a unique token id (audit trail; per-token revocation later).
 *  - `ver` — the user's tokenVersion at issuance. requireAuth compares it
 *    against the CURRENT version, so bumping the version (password change/
 *    reset, account deletion) instantly invalidates every JWT issued before
 *    that moment, on every device — no token enumeration needed.
 */
function issueToken(user: { id: string; role: string; tokenVersion?: number }): string {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('Authentication is not configured');
  return jwt.sign(
    { sub: user.id, role: user.role, jti: randomUUID(), ver: user.tokenVersion ?? 0 },
    jwtSecret,
    { expiresIn: '24h', algorithm: 'HS256' }
  );
}

/**
 * Bump the user's tokenVersion (M8): every previously issued JWT becomes
 * invalid at the next requireAuth check. Used by changePassword,
 * resetPassword and account deletion to force re-login EVERYWHERE.
 */
export async function bumpTokenVersion(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
  });
}

/**
 * Generate an opaque, URL-safe refresh token (43 bytes / 32 bytes entropy).
 */
function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * SHA-256 hash a refresh token for server-side storage / comparison.
 * We store only the hash: a Redis leak does not expose usable tokens.
 */
function hashRefreshToken(token: string): string {
  return createHash(REFRESH_HASH_ALGO).update(token).digest('hex');
}

/**
 * Persist the user's single active refresh token. Stores only the SHA-256
 * hash, so a Redis exfiltration does not yield usable credentials.
 */
async function storeRefreshToken(userId: string, token: string, deviceLabel?: string): Promise<void> {
  const redis = await getRedisClient();
  if (!redis) return;
  const key = REFRESH_TOKEN_PREFIX + userId;
  await redis.setEx(key, REFRESH_TOKEN_TTL_SECONDS, JSON.stringify({
    tokenHash: hashRefreshToken(token),
    issuedAt: Date.now(),
    deviceLabel: deviceLabel || 'unknown',
  }));
}

/**
 * Verify a presented refresh token against the stored hash (constant-time).
 * Returns true when the token matches the user's active token; false when
 * missing, expired, revoked, or mismatched (reuse detected).
 */
async function verifyRefreshToken(userId: string, token: string): Promise<boolean> {
  const redis = await getRedisClient();
  if (!redis) return false;
  const key = REFRESH_TOKEN_PREFIX + userId;
  const raw = await redis.get(key);
  if (!raw) return false;
  let stored: { tokenHash: string } | null = null;
  try {
    stored = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!stored?.tokenHash) return false;
  const presented = hashRefreshToken(token);
  // timingSafeEqual would need equal-length buffers; both are 64-hex-char,
  // so use the built-in timing-safe compare.
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(stored.tokenHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Revoke (delete) the active refresh token for a user. Exported so account
 * deletion can sever the whole session chain.
 */
export async function revokeRefreshToken(userId: string): Promise<void> {
  const redis = await getRedisClient();
  if (!redis) return;
  await redis.del(REFRESH_TOKEN_PREFIX + userId);
}

/**
 * Full refresh: issue a new access token + rotated refresh token.
 * The old refresh token is invalidated (single-use rotation), so token
 * reuse is detected and rejected.
 */
async function issueRefreshToken(user: { id: string; role: string; tokenVersion?: number }): Promise<{ accessToken: string; refreshToken: string }> {
  const accessToken = issueToken(user);
  const refreshToken = generateRefreshToken();
  await storeRefreshToken(user.id, refreshToken);
  return { accessToken, refreshToken };
}

// Rate limit: store in Redis (scale: move to dedicated rate limiter service)
async function checkRateLimit(key: string, maxAttempts: number, windowSeconds: number): Promise<boolean> {
  const redisKey = `ratelimit:${key}`;
  const current = await cacheGet(redisKey);
  
  if (!current) {
    await cacheSet(redisKey, '1', windowSeconds);
    return true;
  }
  
  const count = parseInt(current, 10);
  if (count >= maxAttempts) return false;
  
  // Extend TTL on existing key
  const client = await getRedisClient();
  if (!client) return true;
  await client.incr(redisKey);
  return true;
}

export class AuthController {
  async signup(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || signupSchema.parse(req.body);
      const email = data.email.toLowerCase();
      const pwdError = validatePasswordStrength(data.password);
      if (pwdError) {
        res.status(400).json({ success: false, message: pwdError });
        return;
      }
      const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);
      const user = await prisma.user.create({
        data: { name: data.name, email, username: data.username || null, phoneNumber: data.phoneNumber || null, passwordHash },
      });
      const token = issueToken(user);
      const { refreshToken } = await issueRefreshToken(user);
      await cacheSet(`session:${user.id}`, token, 86400);
      res.status(201).json({ success: true, token, refreshToken, user: { id: user.id, email: user.email, name: user.name, username: user.username || null, role: user.role } });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        res.status(409).json({ success: false, message: 'An account with that email or phone number already exists.' });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, message: 'Invalid registration details.' });
        return;
      }
      logger.error({ err: error }, 'Signup error');
      res.status(500).json({ success: false, message: 'Unable to create account.' });
    }
  }
  
  async processLogin(req: Request, res: Response): Promise<void> {
    try {
      const parse = (req as any).validatedBody
        ? { success: true as const, data: (req as any).validatedBody }
        : loginSchema.safeParse(req.body);

      if (!parse.success) {
        res.status(400).json({ success: false, message: 'Invalid input format' });
        return;
      }

      const { identity, password } = parse.data;
      const rateKey = `login:${req.ip}:${identity}`;
      
      if (!await checkRateLimit(rateKey, 5, 900)) { // 5 attempts per 15 min
        res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
        return;
      }

      // Find user (case-insensitive email, exact phone)
      const user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: identity.trim().toLowerCase() },
            { phoneNumber: identity.trim() }
          ]
        }
      });

      // Constant-time comparison to prevent timing attacks. The dummy hash
      // must be a VALID bcrypt hash of a random throwaway password, otherwise
      // bcrypt.compare throws and the unknown-user path is measurably faster.
      const dummyHash = '$2b$12$U7/ECSdFPkKF7kpDY6BjZOOBJdIgw4YyihrAigxUHYpWXmCEId/HK';
      const hashToCompare = user?.passwordHash || dummyHash;
      const isValid = await bcrypt.compare(password, hashToCompare);

      if (!user || !isValid) {
        // Increment failed attempts only when the user record actually exists;
        // passing an undefined id to updateMany would match all rows.
        if (user) {
          await prisma.user.updateMany({
            where: { id: user.id },
            data: { failedLoginAttempts: { increment: 1 } }
          });
        }

        res.status(401).json({ success: false, message: 'Invalid credentials' });
        return;
      }

      // Check if account is locked
      if (user.isAccountLocked || (user.lockedUntil && user.lockedUntil > new Date())) {
        res.status(403).json({ success: false, message: 'Account is temporarily locked.' });
        return;
      }

      // Reset failed attempts on success
      await prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: 0, lockedUntil: null }
      });

      const { accessToken: token, refreshToken } = await issueRefreshToken(user);

      // Cache session in Redis (scale: move to distributed session store)
      await cacheSet(`session:${user.id}`, token, 86400);

      res.status(200).json({
        success: true,
        token,
        refreshToken,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          username: user.username || null,
          role: user.role
        }
      });

    } catch (error) {
      logger.error({ err: error }, 'Login error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }


  async verifyOtp(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || verifyOtpSchema.parse(req.body);
      const identity = data.identity.trim().toLowerCase();
      const user = await prisma.user.findFirst({
        where: {
          OR: [{ email: identity }, { phoneNumber: identity }]
        }
      });
      if (!user) {
        res.status(200).json({ success: true, message: 'If an account exists, the code has been verified.' });
        return;
      }
      const otpKey = 'otp:' + user.id;
      // Brute-force guard: 6-digit OTPs are guessable; cap verification
      // attempts at 5 per 10 minutes per account.
      const otpAttemptsKey = `otp:attempts:${user.id}`;
      const otpAttempts = await cacheGet(otpAttemptsKey);
      if (otpAttempts && parseInt(otpAttempts, 10) >= 5) {
        res.status(429).json({ success: false, message: 'Too many verification attempts. Try again in 10 minutes.' });
        return;
      }
      const storedOtp = await cacheGet(otpKey);
      if (!storedOtp || storedOtp !== data.otp) {
        const nextAttempts = otpAttempts ? String(parseInt(otpAttempts, 10) + 1) : '1';
        await cacheSet(otpAttemptsKey, nextAttempts, 600);
        res.status(400).json({ success: false, message: 'Invalid or expired verification code.' });
        return;
      }
      const redis = await getRedisClient();
      if (redis) {
        await redis.del(otpKey);
      }
      // Grant a short-lived, single-purpose reset authorisation. resetPassword
      // requires this flag, so merely KNOWING a victim's email/phone is not
      // enough to take over the account.
      await cacheSet(`otp:verified:${user.id}`, '1', 600);
      res.status(200).json({ success: true, message: 'Code verified. You can now reset your password.' });
    } catch (error) {
      logger.error({ err: error }, 'Verify OTP error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  async resetPassword(req: Request, res: Response): Promise<void> {
    try {
      const data = (req as any).validatedBody || resetPasswordSchema.parse(req.body);
      const identity = data.identity.trim().toLowerCase();
      const user = await prisma.user.findFirst({
        where: {
          OR: [{ email: identity }, { phoneNumber: identity }]
        }
      });
      if (!user) {
        res.status(200).json({ success: true, message: 'If an account exists, your password has been reset.' });
        return;
      }
      // Account-takeover guard: a reset is only allowed after the OTP for this
      // identity has just been verified (see verifyOtp). Without this gate,
      // anyone who knows an email/phone could overwrite the password directly.
      const resetAuthorised = await cacheGet(`otp:verified:${user.id}`);
      if (resetAuthorised !== '1') {
        res.status(403).json({
          success: false,
          message: 'Verification required. Request a code and verify it before resetting your password.',
        });
        return;
      }
      const pwdError = validatePasswordStrength(data.newPassword);
      if (pwdError) {
        res.status(400).json({ success: false, message: pwdError });
        return;
      }
      const passwordHash = await bcrypt.hash(data.newPassword, SALT_ROUNDS);
      await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
      // M8: force re-login EVERYWHERE — any stolen 24h access token dies at
      // the next requireAuth check (tokenVersion mismatch).
      await bumpTokenVersion(user.id);
      const redis = await getRedisClient();
      if (redis) {
        // Consume the reset authorisation (single use) and any live OTP.
        await redis.del(`otp:verified:${user.id}`);
        await redis.del('otp:' + user.id);
      }
      // Kill any live refresh token so a stolen session cannot survive a
      // password reset (account-takeover recovery must end old sessions).
      await revokeRefreshToken(user.id);
      logger.info({ userId: user.id }, 'Password reset successfully');
      res.status(200).json({ success: true, message: 'Password reset successfully.' });
    } catch (error) {
      logger.error({ err: error }, 'Reset password error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  async changePassword(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const data = (req as any).validatedBody || changePasswordSchema.parse(req.body);
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }
      const isValid = await bcrypt.compare(data.currentPassword, user.passwordHash);
      if (!isValid) {
        res.status(400).json({ success: false, message: 'Current password is incorrect.' });
        return;
      }
      const pwdError = validatePasswordStrength(data.newPassword);
      if (pwdError) {
        res.status(400).json({ success: false, message: pwdError });
        return;
      }
      const passwordHash = await bcrypt.hash(data.newPassword, SALT_ROUNDS);
      await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
      // M8: force re-login EVERYWHERE — bump the per-user token version so
      // every previously issued 24h access token (any device) is instantly
      // invalid, then revoke the refresh token so silent renewal cannot
      // rescue the old session.
      await bumpTokenVersion(user.id);
      const redis = await getRedisClient();
      if (redis) {
        await redis.del('session:' + user.id);
        await revokeRefreshToken(user.id);
      }
      res.status(200).json({ success: true, message: 'Password changed successfully. All devices have been signed out — please sign in again.' });
    } catch (error) {
      logger.error({ err: error }, 'Change password error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /**
   * Refresh an expired access token using a valid refresh token.
   * Accepts { userId, refreshToken } in the body (the client stores
   * the userId it received at login). The refresh token is verified
   * against its stored hash in constant time; on success a NEW access
   * token + rotated refresh token are issued (single-use rotation),
   * so replay of a stolen token is detected and rejected.
   *
   * NOTE: does not require requireAuth — the access token is expired;
   the refresh token IS the credential here.
   */
  async refreshToken(req: Request, res: Response): Promise<void> {
    try {
      const { userId, refreshToken } = req.body;
      if (!userId || !refreshToken) {
        res.status(400).json({ success: false, message: "userId and refreshToken are required." });
        return;
      }

      // Reject obviously-malformed tokens cheaply before any crypto.
      if (typeof refreshToken !== "string" || refreshToken.length < 16) {
        res.status(400).json({ success: false, message: "Invalid refresh token." });
        return;
      }

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(401).json({ success: false, message: "Unknown user." });
        return;
      }

      // A deleted or locked account must never regain a session via refresh —
      // the anonymized row still exists, so without this guard the refresh
      // endpoint would happily issue fresh tokens (resurrecting the account).
      if (user.isAccountLocked) {
        logger.warn({ userId }, "Refresh rejected: account is deleted/locked");
        await revokeRefreshToken(userId);
        res.status(401).json({ success: false, message: "Account is closed." });
        return;
      }

      const ok = await verifyRefreshToken(userId, refreshToken);
      if (!ok) {
        // Token reuse or revocation detected — force full re-login.
        logger.warn({ userId }, "Refresh token rejected (reuse/revoked)");
        res.status(401).json({ success: false, message: "Refresh token invalid or revoked. Re-authenticate." });
        return;
      }

      const tokens = await issueRefreshToken({ id: user.id, role: user.role, tokenVersion: user.tokenVersion });
      res.status(200).json({
        success: true,
        token: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });
    } catch (error) {
      logger.error({ err: error }, "Refresh token error");
      res.status(500).json({ success: false, message: "Internal server error." });
    }
  }

  async logout(req: Request, res: Response): Promise<void> {
    try {
      const token = (req.headers.authorization || '').replace('Bearer ', '');
      if (token) {
        const blacklistKey = TOKEN_BLACKLIST_PREFIX + token;
        const ttl = 86400;
        await cacheSet(blacklistKey, '1', ttl);
      }
      const userId = req.user?.sub;
      if (userId) {
        const redis = await getRedisClient();
        if (redis) {
          await redis.del('session:' + userId);
        await revokeRefreshToken(userId);
        }
      }
      res.status(200).json({ success: true, message: 'Logged out successfully.' });
    } catch (error) {
      logger.error({ err: error }, 'Logout error');
      res.status(200).json({ success: true, message: 'Logged out successfully.' });
    }
  }

  /**
   * Log out from ALL devices (logout-all). Bumps the per-user tokenVersion
   * so every previously issued 24h access token is instantly invalid on any
   * device, revokes the refresh token (kills silent renewal), and clears the
   * cached session. Also blacklists the current access token.
   */
  async logoutAll(req: Request, res: Response): Promise<void> {
    try {
      const token = (req.headers.authorization || '').replace('Bearer ', '');
      const userId = req.user!.sub;

      // Blacklist the current access token too.
      if (token) {
        const blacklistKey = TOKEN_BLACKLIST_PREFIX + token;
        const ttl = 86400;
        await cacheSet(blacklistKey, '1', ttl);
      }

      // Bump tokenVersion — every outstanding JWT dies at the next requireAuth.
      await bumpTokenVersion(userId);

      // Revoke refresh token + clear cached session so silent renewal cannot rescue.
      const redis = await getRedisClient();
      if (redis) {
        await redis.del('session:' + userId);
        await revokeRefreshToken(userId);
      }

      logger.info({ userId }, 'Logged out from all devices');
      res.status(200).json({ success: true, message: 'Logged out from all devices. Please sign in again.' });
    } catch (error) {
      logger.error({ err: error }, 'Logout-all error');
      res.status(200).json({ success: true, message: 'Logged out from all devices.' });
    }
  }

  /**
   * Generates + stores a 6-digit email-verification code and delivers it.
   * Transport is wired into the email provider at deploy time (the OTP is
   * logged and also stored so the user can complete the flow in dev).
   */
  async sendEmailVerificationCode(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }

      // Prevent OTP abuse: max 3 codes per 10 minutes per user
      const rateKey = `emailverify:rate:${userId}`;
      const sent = await cacheGet(rateKey);
      if (sent && parseInt(sent, 10) >= 3) {
        res.status(429).json({ success: false, message: 'Too many codes requested. Try again in 10 minutes.' });
        return;
      }
      await cacheSet(rateKey, sent ? String(parseInt(sent, 10) + 1) : '1', 600);

      const code = randomInt(100000, 999999).toString();
      await cacheSet(`emailverify:${userId}`, code, 600);

      const delivery = await sendOtpEmail(user.email, code, 'email-verification');
      if (!delivery.delivered) {
        // Surface undeliverable verification codes loudly: the user cannot
        // complete verification, so ops must see this (Sentry + logs).
        logger.error(
          { userId, via: delivery.via, reason: delivery.reason },
          'Email verification OTP NOT delivered'
        );
      }

      res.status(200).json({ success: true, message: 'Verification code sent to your email.' });
    } catch (error) {
      logger.error({ err: error }, 'Send email verification error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /**
   * Validates the emailed code and marks the user's email as verified.
   * Durable state (M6): `User.emailVerifiedAt` is the source of truth —
   * it survives restarts and has NO expiry (verification doesn't lapse
   * after 30 days the way the old Redis flag did). The verification code
   * itself is single-use and deleted on success.
   */
  async verifyEmailCode(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }

      const data = (req as any).validatedBody || verifyEmailSchema.parse(req.body);
      // Brute-force guard: max 5 verification attempts per 10 minutes.
      const attemptsKey = `emailverify:attempts:${userId}`;
      const attempts = await cacheGet(attemptsKey);
      if (attempts && parseInt(attempts, 10) >= 5) {
        res.status(429).json({ success: false, message: 'Too many verification attempts. Try again in 10 minutes.' });
        return;
      }
      const storedCode = await cacheGet(`emailverify:${userId}`);
      if (!storedCode || storedCode !== data.code) {
        await cacheSet(attemptsKey, attempts ? String(parseInt(attempts, 10) + 1) : '1', 600);
        res.status(400).json({ success: false, message: 'Invalid or expired verification code.' });
        return;
      }

      const redis = await getRedisClient();
      if (redis) {
        await redis.del(`emailverify:${userId}`);
      }
      // Persist the verification timestamp durably (M6). The DB column —
      // not a TTL-bound Redis flag — is the source of truth.
      await prisma.user.update({
        where: { id: userId },
        data: { emailVerifiedAt: new Date() },
      });

      logger.info({ userId: user.id }, 'Email verified');
      res.status(200).json({ success: true, message: 'Email verified successfully.' });
    } catch (error) {
      logger.error({ err: error }, 'Verify email error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /** Sends a 6-digit SMS code to the authenticated user's phone. */
  async sendPhoneVerificationCode(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }
      if (!user.phoneNumber) {
        res.status(400).json({ success: false, message: 'No phone number on this account.' });
        return;
      }

      // Rate-limit: max 3 codes per 10 minutes
      const rateKey = `phoneverify:rate:${userId}`;
      const sent = await cacheGet(rateKey);
      if (sent && parseInt(sent, 10) >= 3) {
        res.status(429).json({ success: false, message: 'Too many codes requested. Try again in 10 minutes.' });
        return;
      }
      await cacheSet(rateKey, sent ? String(parseInt(sent, 10) + 1) : '1', 600);

      const code = randomInt(100000, 999999).toString();
      await cacheSet(`phoneverify:${userId}`, code, 600);

      const delivery = await sendOtpSms(user.phoneNumber, code, 'phone-verification');
      if (!delivery.delivered) {
        logger.error(
          { userId, via: delivery.via, reason: delivery.reason },
          'Phone verification OTP NOT delivered'
        );
      }

      res.status(200).json({ success: true, message: 'Verification code sent to your phone.' });
    } catch (error) {
      logger.error({ err: error }, 'Send phone verification error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /** Validates the SMS code and marks the phone as verified. */
  async verifyPhoneCode(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.sub;
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }

      const data = (req as any).validatedBody || verifyPhoneSchema.parse(req.body);
      // Brute-force guard: max 5 verification attempts per 10 minutes.
      const attemptsKey = `phoneverify:attempts:${userId}`;
      const attempts = await cacheGet(attemptsKey);
      if (attempts && parseInt(attempts, 10) >= 5) {
        res.status(429).json({ success: false, message: 'Too many verification attempts. Try again in 10 minutes.' });
        return;
      }
      const storedCode = await cacheGet(`phoneverify:${userId}`);
      if (!storedCode || storedCode !== data.code) {
        await cacheSet(attemptsKey, attempts ? String(parseInt(attempts, 10) + 1) : '1', 600);
        res.status(400).json({ success: false, message: 'Invalid or expired verification code.' });
        return;
      }

      const redis = await getRedisClient();
      if (redis) {
        await redis.del(`phoneverify:${userId}`);
      }
      // Persist the verification timestamp durably (M6). The DB column —
      // not a TTL-bound Redis flag — is the source of truth.
      await prisma.user.update({
        where: { id: userId },
        data: { phoneVerifiedAt: new Date() },
      });

      logger.info({ userId: user.id }, 'Phone verified');
      res.status(200).json({ success: true, message: 'Phone number verified successfully.' });
    } catch (error) {
      logger.error({ err: error }, 'Verify phone error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  async requestAccountRescueOtp(req: Request, res: Response): Promise<void> {
    try {
      const parse = (req as any).validatedBody
        ? { success: true as const, data: (req as any).validatedBody }
        : otpRequestSchema.safeParse(req.body);

      if (!parse.success) {
        res.status(400).json({ success: false, message: 'Invalid input' });
        return;
      }

      const { identity } = parse.data;
      
      // Always return 200 to prevent email enumeration
      const user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: identity.trim().toLowerCase() },
            { phoneNumber: identity.trim() }
          ]
        }
      });

      if (!user) {
        res.status(200).json({ 
          success: true, 
          message: 'If an account exists, a code has been sent.' 
        });
        return;
      }

      // Generate cryptographically secure OTP
      const otp = randomInt(100000, 999999).toString();
      const otpKey = `otp:${user.id}`;
      
      // Store with 10-minute TTL
      await cacheSet(otpKey, otp, 600);

      // Deliver via the matching channel (email for @identity, SMS otherwise)
      const viaEmail = identity.includes('@');
      if (viaEmail && user.email) {
        const delivery = await sendOtpEmail(user.email, otp, 'password-reset');
        if (!delivery.delivered) {
          // A failed password-reset delivery locks the user out of recovery —
          // log loudly (details only; never the OTP itself).
          logger.error(
            { userId: user.id, via: delivery.via, reason: delivery.reason },
            'Password-reset OTP NOT delivered via email'
          );
        }
      } else if (user.phoneNumber) {
        const delivery = await sendOtpSms(user.phoneNumber, otp, 'password-reset');
        if (!delivery.delivered) {
          logger.error(
            { userId: user.id, via: delivery.via, reason: delivery.reason },
            'Password-reset OTP NOT delivered via SMS'
          );
        }
      } else {
        logger.warn({ userId: user.id }, 'No contact method available for password reset OTP');
      }

      // Deliberately omits destinationType — revealing the channel confirms
      // which contact method (and therefore which account) exists.
      res.status(200).json({
        success: true,
        message: 'If an account exists, a code has been sent.'
      });

    } catch (error) {
      logger.error({ err: error }, 'OTP error');
      res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }
}

export const authController = new AuthController();
