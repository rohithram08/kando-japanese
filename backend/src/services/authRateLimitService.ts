import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { authRateLimits } from '../db/schema.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';

export const LOGIN_FAILURE_THRESHOLD = 5;
export const LOGIN_WINDOW_SECONDS = 15 * 60; // 15m rolling failure window
export const BASE_BACKOFF_SECONDS = 30;
export const MAX_BACKOFF_SECONDS = 15 * 60; // Capped at 15 minutes (never permanent lockout)

function hashIdentifier(raw: string): string {
  return createHash('sha256').update(raw.trim().toLowerCase(), 'utf8').digest('hex');
}

function toUtcMysqlDatetime(d: Date): string {
  return d.toISOString().slice(0, 23).replace('T', ' ');
}

/**
 * Extracts the trusted client IP for auth rate limiting:
 * - On Vercel Serverless (`VERCEL=1`), Vercel's edge overwrites `x-real-ip`, `x-vercel-forwarded-for`,
 *   and `x-forwarded-for` before invoking the function, so clients cannot spoof them.
 * - Behind Express (`app.set('trust proxy', 1)`), `req.ip` resolves the rightmost proxy-appended IP,
 *   ignoring any attacker-prepended leftmost `X-Forwarded-For` value.
 */
export function clientIp(req: Request): string {
  if (process.env.VERCEL) {
    const vercelIp = req.headers?.['x-vercel-forwarded-for'] || req.headers?.['x-real-ip'];
    const raw = Array.isArray(vercelIp) ? vercelIp[0] : typeof vercelIp === 'string' ? vercelIp.split(',')[0] : '';
    if (raw && raw.trim()) return raw.trim();
  }
  if (req.ip && req.ip.trim()) {
    return req.ip.trim();
  }
  const socketIp = req.socket?.remoteAddress;
  return (socketIp || 'unknown').trim();
}

export function computeBackoffSeconds(failures: number): number {
  if (failures < LOGIN_FAILURE_THRESHOLD) return 0;
  const exp = Math.min(10, failures - LOGIN_FAILURE_THRESHOLD);
  return Math.min(MAX_BACKOFF_SECONDS, BASE_BACKOFF_SECONDS * Math.pow(2, exp));
}

function loginBucketKey(email: string): string {
  return `login_acct:${hashIdentifier(email)}`;
}

export async function isAccountLocked(email: string, now: Date = new Date()): Promise<{
  locked: boolean;
  remainingSeconds: number;
}> {
  const row = await db.query.authRateLimits.findFirst({
    where: eq(authRateLimits.bucketKey, loginBucketKey(email)),
  });

  if (!row || !row.lockedUntil) {
    return { locked: false, remainingSeconds: 0 };
  }

  const lockedUntilMs = new Date(row.lockedUntil).getTime();
  if (now.getTime() < lockedUntilMs) {
    return {
      locked: true,
      remainingSeconds: Math.max(1, Math.ceil((lockedUntilMs - now.getTime()) / 1000)),
    };
  }
  return { locked: false, remainingSeconds: 0 };
}

/**
 * Atomically records a failed login attempt in MySQL/TiDB via INSERT ... ON DUPLICATE KEY UPDATE.
 * Uses exponential backoff (30s, 60s, 120s, ... capped at 15m) with zero read-then-write race.
 */
export async function recordFailedLogin(email: string, now: Date = new Date()): Promise<{
  locked: boolean;
  attempts: number;
  remainingSeconds: number;
}> {
  const bucketKey = loginBucketKey(email);
  const cutoff = new Date(now.getTime() - LOGIN_WINDOW_SECONDS * 1000);
  const nowStr = toUtcMysqlDatetime(now);
  const cutoffStr = toUtcMysqlDatetime(cutoff);

  // Order matters in MySQL UPDATE: read old window_started_at in attempts & locked_until BEFORE overwriting window_started_at.
  await db.execute(sql`
    INSERT INTO auth_rate_limits (bucket_key, scope, attempts, window_started_at, locked_until, updated_at)
    VALUES (${bucketKey}, 'login_account', 1, ${nowStr}, NULL, ${nowStr})
    ON DUPLICATE KEY UPDATE
      attempts = IF(window_started_at < ${cutoffStr}, 1, attempts + 1),
      locked_until = IF(
        (IF(window_started_at < ${cutoffStr}, 1, attempts + 1)) >= ${LOGIN_FAILURE_THRESHOLD},
        DATE_ADD(${nowStr}, INTERVAL LEAST(${MAX_BACKOFF_SECONDS}, ${BASE_BACKOFF_SECONDS} * POW(2, LEAST(10, (IF(window_started_at < ${cutoffStr}, 1, attempts + 1)) - ${LOGIN_FAILURE_THRESHOLD}))) SECOND),
        NULL
      ),
      window_started_at = IF(window_started_at < ${cutoffStr}, ${nowStr}, window_started_at),
      updated_at = ${nowStr}
  `);

  const row = await db.query.authRateLimits.findFirst({
    where: eq(authRateLimits.bucketKey, bucketKey),
  });

  const attempts = Number(row?.attempts ?? 1);
  const lockedUntilMs = row?.lockedUntil ? new Date(row.lockedUntil).getTime() : 0;
  const remainingSeconds =
    lockedUntilMs > now.getTime() ? Math.max(1, Math.ceil((lockedUntilMs - now.getTime()) / 1000)) : 0;

  return {
    locked: remainingSeconds > 0,
    attempts,
    remainingSeconds,
  };
}

export async function clearFailedLogin(email: string): Promise<void> {
  await db.delete(authRateLimits).where(eq(authRateLimits.bucketKey, loginBucketKey(email)));
}

/**
 * Atomic fixed-window counter with exponential backoff cooldown once `maxAttempts` is exceeded.
 * Auth endpoints ONLY.
 */
export async function consumeAuthRateLimit(params: {
  scope: 'login_ip' | 'register_ip' | 'reset_ip' | 'reset_account' | 'reset_confirm_ip' | 'refresh_ip';
  identifier: string;
  maxAttempts: number;
  windowSeconds: number;
  now?: Date;
}): Promise<{ allowed: boolean; attempts: number; retryAfterSeconds: number }> {
  const now = params.now ?? new Date();
  const bucketKey = `${params.scope}:${hashIdentifier(params.identifier)}`;
  const cutoff = new Date(now.getTime() - params.windowSeconds * 1000);
  const nowStr = toUtcMysqlDatetime(now);
  const cutoffStr = toUtcMysqlDatetime(cutoff);

  await db.execute(sql`
    INSERT INTO auth_rate_limits (bucket_key, scope, attempts, window_started_at, locked_until, updated_at)
    VALUES (${bucketKey}, ${params.scope}, 1, ${nowStr}, NULL, ${nowStr})
    ON DUPLICATE KEY UPDATE
      attempts = IF(window_started_at < ${cutoffStr}, 1, attempts + 1),
      locked_until = IF(
        (IF(window_started_at < ${cutoffStr}, 1, attempts + 1)) > ${params.maxAttempts},
        DATE_ADD(${nowStr}, INTERVAL LEAST(${MAX_BACKOFF_SECONDS}, ${BASE_BACKOFF_SECONDS} * POW(2, LEAST(10, (IF(window_started_at < ${cutoffStr}, 1, attempts + 1)) - ${params.maxAttempts} - 1))) SECOND),
        NULL
      ),
      window_started_at = IF(window_started_at < ${cutoffStr}, ${nowStr}, window_started_at),
      updated_at = ${nowStr}
  `);

  const row = await db.query.authRateLimits.findFirst({
    where: eq(authRateLimits.bucketKey, bucketKey),
  });

  const attempts = Number(row?.attempts ?? 1);
  const lockedUntilMs = row?.lockedUntil ? new Date(row.lockedUntil).getTime() : 0;
  const retryAfterSeconds =
    lockedUntilMs > now.getTime() ? Math.max(1, Math.ceil((lockedUntilMs - now.getTime()) / 1000)) : 0;

  return {
    allowed: attempts <= params.maxAttempts && retryAfterSeconds === 0,
    attempts,
    retryAfterSeconds,
  };
}

export function authRateLimitMiddleware(options: {
  scope: 'login_ip' | 'register_ip' | 'reset_ip' | 'reset_confirm_ip' | 'refresh_ip';
  maxAttempts: number;
  windowSeconds: number;
}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const limit = env.NODE_ENV === 'production' ? options.maxAttempts : Math.max(options.maxAttempts, 200);
      const result = await consumeAuthRateLimit({
        scope: options.scope,
        identifier: clientIp(req),
        maxAttempts: limit,
        windowSeconds: options.windowSeconds,
      });

      if (!result.allowed) {
        const retrySec = Math.max(1, result.retryAfterSeconds || BASE_BACKOFF_SECONDS);
        res.setHeader('Retry-After', String(retrySec));
        next(
          new AppError(
            429,
            `Too many requests. Please try again in ${retrySec} seconds.`,
            'AUTH_RATE_LIMITED',
          ),
        );
        return;
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}
