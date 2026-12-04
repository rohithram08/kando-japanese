import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env, getAllowedOrigins, getJwtVerificationSecrets } from '../config/env.js';
import { buildCookieOptions, CSRF_COOKIE_MAX_AGE_MS, getCookieNames } from '../config/cookies.js';
import { AppError } from './errorHandler.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function signCsrfNonce(nonce: string): string {
  return createHmac('sha256', env.JWT_SECRET).update(`csrf:${nonce}`, 'utf8').digest('base64url');
}

export function generateCsrfToken(): string {
  const nonce = randomBytes(24).toString('base64url');
  return `${nonce}.${signCsrfNonce(nonce)}`;
}

export function verifyCsrfTokenSignature(token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [nonce, sig] = parts;
  if (!nonce || !sig) return false;

  const sigBuf = Buffer.from(sig, 'utf8');
  for (const secret of getJwtVerificationSecrets()) {
    const expected = createHmac('sha256', secret).update(`csrf:${nonce}`, 'utf8').digest('base64url');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf)) {
      return true;
    }
  }
  return false;
}

export function issueCsrfCookie(res: Response, existingToken?: string): string {
  const token = existingToken && verifyCsrfTokenSignature(existingToken) ? existingToken : generateCsrfToken();
  const { csrf: csrfCookieName } = getCookieNames();
  // Readable by same-origin JS only so Axios can echo it into X-CSRF-Token header
  res.cookie(csrfCookieName, token, buildCookieOptions(CSRF_COOKIE_MAX_AGE_MS, { httpOnly: false }));
  return token;
}

/** Ensures every GET/HEAD session initialization response establishes a valid signed CSRF cookie. */
export function ensureCsrfCookie(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) {
    const { csrf: csrfCookieName } = getCookieNames();
    const existing = req.cookies?.[csrfCookieName];
    if (!existing || !verifyCsrfTokenSignature(existing)) {
      issueCsrfCookie(res);
    }
  }
  next();
}

function extractRequestOrigin(req: Request): { present: boolean; origin: string | null } {
  const rawOrigin = typeof req.headers?.origin === 'string' ? req.headers.origin.trim() : '';
  if (rawOrigin) {
    try {
      return { present: true, origin: new URL(rawOrigin).origin };
    } catch {
      return { present: true, origin: null };
    }
  }
  const rawReferer = typeof req.headers?.referer === 'string' ? req.headers.referer.trim() : '';
  if (rawReferer) {
    try {
      return { present: true, origin: new URL(rawReferer).origin };
    } catch {
      return { present: true, origin: null };
    }
  }
  return { present: false, origin: null };
}

function isAuthorizedCronRequest(req: Request): boolean {
  if (!env.CRON_SECRET || req.path !== '/api/internal/cron/retry-emails') return false;
  const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(env.CRON_SECRET, 'utf8');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/**
 * Enforces both:
 *  1) Strict Origin/Referer allowlist (configured from env)
 *  2) Signed double-submit CSRF cookie + X-CSRF-Token header validation
 * for every state-changing HTTP method.
 */
export function csrfAndOriginProtection(req: Request, _res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }

  // Server-to-server scheduled cron job authenticated via CRON_SECRET bearer
  if (isAuthorizedCronRequest(req)) {
    next();
    return;
  }

  const allowedOrigins = getAllowedOrigins();
  const { present, origin } = extractRequestOrigin(req);

  if (env.NODE_ENV === 'production') {
    if (!present || !origin || !allowedOrigins.has(origin)) {
      next(new AppError(403, 'Cross-origin request blocked by Origin policy', 'CSRF_ORIGIN_DENIED'));
      return;
    }
  } else if (present && (!origin || !allowedOrigins.has(origin))) {
    next(new AppError(403, 'Cross-origin request blocked by Origin policy', 'CSRF_ORIGIN_DENIED'));
    return;
  }

  const { csrf: csrfCookieName } = getCookieNames();
  const cookieToken = typeof req.cookies?.[csrfCookieName] === 'string' ? req.cookies[csrfCookieName] : '';
  const rawHeader = req.headers?.['x-csrf-token'];
  const headerToken = typeof rawHeader === 'string' ? rawHeader : '';

  if (!cookieToken || !headerToken || !verifyCsrfTokenSignature(cookieToken)) {
    next(new AppError(403, 'Missing or invalid CSRF token', 'INVALID_CSRF_TOKEN'));
    return;
  }

  const a = Buffer.from(cookieToken, 'utf8');
  const b = Buffer.from(headerToken, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    next(new AppError(403, 'CSRF token mismatch', 'INVALID_CSRF_TOKEN'));
    return;
  }

  next();
}
