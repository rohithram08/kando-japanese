import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { eq, sql } from 'drizzle-orm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { env, getAllowedOrigins, getJwtVerificationSecrets } from '../config/env.js';
import {
  buildCookieOptions,
  clearAuthCookies,
  getCookieNames,
  OAUTH_STATE_MAX_AGE_MS,
  setAuthCookies,
} from '../config/cookies.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { issueCsrfCookie } from '../middleware/csrf.js';
import { AppError } from '../middleware/errorHandler.js';
import { serializeProfile } from '../services/userSerializer.js';
import { dispatchEmail } from '../services/emailService.js';
import {
  hashPassword,
  MIN_PASSWORD_LENGTH,
  verifyPassword,
} from '../services/passwordService.js';
import {
  authRateLimitMiddleware,
  clearFailedLogin,
  clientIp,
  consumeAuthRateLimit,
  isAccountLocked,
  recordFailedLogin,
} from '../services/authRateLimitService.js';
import {
  createSession,
  revokeAllUserSessions,
  revokeSessionFamily,
  rotateRefreshToken,
  verifyAccessJwt,
  sha256Hex,
} from '../services/sessionService.js';
import {
  consumePasswordResetTokenAndUpdatePassword,
  executeDummyResetWork,
  invalidateUserResetTokens,
  issuePasswordResetToken,
} from '../services/passwordResetService.js';

export const authRouter = Router();

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const emailEquals = (email: string) => sql`lower(${users.email}) = ${email}`;

// Track background promises in non-Vercel environments so tests can await completion deterministically
const pendingBackgroundTasks = new Set<Promise<unknown>>();
export async function _flushAuthBackgroundTasksForTest(): Promise<void> {
  await Promise.allSettled(Array.from(pendingBackgroundTasks));
}

function enqueueBackgroundWork(task: Promise<unknown>): void {
  const tracked = task.finally(() => pendingBackgroundTasks.delete(tracked));
  pendingBackgroundTasks.add(tracked);
  try {
    waitUntil(tracked);
  } catch {
    // Runs on local Node event loop outside Vercel runtime
  }
}

const registerLimiter = authRateLimitMiddleware({
  scope: 'register_ip',
  maxAttempts: 10,
  windowSeconds: 15 * 60,
});
const loginIpLimiter = authRateLimitMiddleware({
  scope: 'login_ip',
  maxAttempts: 30,
  windowSeconds: 15 * 60,
});
const refreshIpLimiter = authRateLimitMiddleware({
  scope: 'refresh_ip',
  maxAttempts: 60,
  windowSeconds: 15 * 60,
});
const resetRequestIpLimiter = authRateLimitMiddleware({
  scope: 'reset_ip',
  maxAttempts: 20,
  windowSeconds: 15 * 60,
});
const resetConfirmIpLimiter = authRateLimitMiddleware({
  scope: 'reset_confirm_ip',
  maxAttempts: 20,
  windowSeconds: 15 * 60,
});

// ─── CSRF Token Bootstrap ────────────────────────────────────────────────────

authRouter.get('/csrf', (req, res) => {
  const { csrf: csrfCookieName } = getCookieNames();
  const csrfToken = issueCsrfCookie(res, req.cookies?.[csrfCookieName]);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ csrfToken });
});

// ─── Register ────────────────────────────────────────────────────────────────

const registerSchema = z.object({
  body: z.object({
    email: z.string().email().max(254).refine((val) => !val.includes('\0'), 'Invalid characters in email'),
    password: z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`).max(128),
    username: z
      .string()
      .min(2)
      .max(40)
      .regex(/^[a-zA-Z0-9_\-\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF ]+$/, 'Username contains unsupported characters')
      .refine((val) => !val.includes('\0'), 'Username contains invalid characters'),
    currentLevel: z.enum(['N5', 'N4', 'N3', 'N2', 'N1']).optional(),
  }),
});

authRouter.post('/register', registerLimiter, validate(registerSchema), async (req, res, next) => {
  try {
    const { password, username } = req.body;
    const email = normalizeEmail(req.body.email);

    const existing = await db.query.users.findFirst({
      where: emailEquals(email),
    });

    if (existing) {
      throw new AppError(400, 'User with this email already exists', 'USER_EXISTS');
    }

    const passwordHash = await hashPassword(password);
    const userId = uuidv4();
    await db.insert(users).values({
      id: userId,
      email,
      username,
      passwordHash,
      // Initial verified study level is always N5; higher levels require verified progression or server-graded placement.
      studyLevel: 'N5',
      currentLevel: 'N5',
    });

    const session = await createSession({
      userId,
      email,
      userAgent: req.headers?.['user-agent'] || null,
      ip: clientIp(req),
    });

    setAuthCookies(res, session.accessToken, session.refreshToken);
    issueCsrfCookie(res);

    res.status(201).json({ message: 'User registered successfully', userId });
  } catch (err) {
    next(err);
  }
});

// ─── Login ───────────────────────────────────────────────────────────────────

const loginSchema = z.object({
  body: z.object({
    email: z.string().email().max(254),
    password: z.string().min(1).max(128),
  }),
});

authRouter.post('/login', loginIpLimiter, validate(loginSchema), async (req, res, next) => {
  try {
    const { password } = req.body;
    const email = normalizeEmail(req.body.email);

    const lockStatus = await isAccountLocked(email);
    if (lockStatus.locked) {
      res.setHeader('Retry-After', String(lockStatus.remainingSeconds));
      throw new AppError(
        429,
        `Too many failed login attempts. Please retry in ${lockStatus.remainingSeconds} seconds or reset your password.`,
        'ACCOUNT_LOCKED',
      );
    }

    const user = await db.query.users.findFirst({
      where: emailEquals(email),
    });

    const { valid, needsRehash } = await verifyPassword(password, user?.passwordHash);
    if (!user || !valid) {
      await recordFailedLogin(email);
      throw new AppError(401, 'Invalid credentials', 'INVALID_CREDENTIALS');
    }

    // Transparent upgrade from legacy bcrypt hash (or older Argon2 params) to Argon2id on login
    if (needsRehash) {
      const upgradedHash = await hashPassword(password);
      await db.update(users).set({ passwordHash: upgradedHash }).where(eq(users.id, user.id));
      await invalidateUserResetTokens(user.id, 'password_changed');
    }

    await clearFailedLogin(email);

    const session = await createSession({
      userId: user.id,
      email: user.email,
      userAgent: req.headers?.['user-agent'] || null,
      ip: clientIp(req),
    });

    setAuthCookies(res, session.accessToken, session.refreshToken);
    issueCsrfCookie(res);

    res.json({ message: 'Login successful' });
  } catch (err) {
    next(err);
  }
});

// ─── Refresh Token Rotation & Reuse Detection ────────────────────────────────

authRouter.post('/refresh', refreshIpLimiter, async (req, res, next) => {
  try {
    const { refresh: refreshCookieName } = getCookieNames();
    const rawRefresh = req.cookies?.[refreshCookieName];

    if (!rawRefresh || typeof rawRefresh !== 'string') {
      clearAuthCookies(res);
      throw new AppError(401, 'Refresh token missing', 'REFRESH_MISSING');
    }

    const rotated = await rotateRefreshToken(rawRefresh);
    if (rotated.status !== 'ok') {
      clearAuthCookies(res);
      if (rotated.status === 'reuse_detected') {
        throw new AppError(401, 'Session invalidated due to token reuse detection. Please sign in again.', 'TOKEN_REUSE_DETECTED');
      }
      throw new AppError(401, 'Invalid or expired refresh session', 'REFRESH_INVALID');
    }

    setAuthCookies(res, rotated.accessToken, rotated.refreshToken);
    issueCsrfCookie(res, req.cookies?.[getCookieNames().csrf]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ message: 'Session refreshed' });
  } catch (err) {
    next(err);
  }
});

// ─── Logout & Logout All Devices ─────────────────────────────────────────────

authRouter.post('/logout', async (req, res, next) => {
  try {
    const names = getCookieNames();
    const accessCookie = req.cookies?.[names.access];
    const refreshCookie = req.cookies?.[names.refresh];

    let familyId: string | null = null;
    if (typeof accessCookie === 'string' && accessCookie) {
      const verified = verifyAccessJwt(accessCookie);
      if (verified?.fid) familyId = verified.fid;
    }

    if (!familyId && typeof refreshCookie === 'string' && refreshCookie) {
      const tokenHash = sha256Hex(refreshCookie);
      const tokenRow = await db.query.authRefreshTokens.findFirst({
        where: (t, { eq: eqCol }) => eqCol(t.tokenHash, tokenHash),
        columns: { familyId: true },
      });
      if (tokenRow?.familyId) familyId = tokenRow.familyId;
    }

    if (familyId) {
      await revokeSessionFamily(familyId, 'logout');
    }

    clearAuthCookies(res);
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    await revokeAllUserSessions(req.user!.userId, 'logout_all');
    clearAuthCookies(res);
    res.json({ message: 'Logged out from all sessions' });
  } catch (err) {
    next(err);
  }
});

// ─── Current Authenticated User ──────────────────────────────────────────────

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const userId = req.user!.userId;

    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
    });

    if (!user) {
      throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json(serializeProfile(user));
  } catch (err) {
    next(err);
  }
});

// ─── Password Reset (Single-Use 30m Hashed Token + Constant Work Path) ───────

const resetRequestSchema = z.object({ body: z.object({ email: z.string().email().max(254) }) });
const resetSchema = z.object({
  body: z.object({
    token: z.string().min(16).max(256),
    newPassword: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
      .max(128),
  }),
});

const GENERIC_RESET_REPLY = { message: 'If an account exists for that email, a reset link has been sent.' };

authRouter.post('/reset-password-request', resetRequestIpLimiter, validate(resetRequestSchema), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);

    // Per-email durable atomic limit enforced identically regardless of email existence
    const perEmailLimit = await consumeAuthRateLimit({
      scope: 'reset_account',
      identifier: email,
      maxAttempts: env.NODE_ENV === 'production' ? 5 : 100,
      windowSeconds: 60 * 60,
    });

    if (!perEmailLimit.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, perEmailLimit.retryAfterSeconds)));
      throw new AppError(
        429,
        `Too many password reset requests for this address. Please try again later.`,
        'AUTH_RATE_LIMITED',
      );
    }

    const user = await db.query.users.findFirst({ where: emailEquals(email) });
    const baseFrontendUrl = env.FRONTEND_URL.replace(/\/+$/, '');

    // Uniform background work path via waitUntil (no timing oracle, zero token/email logging)
    enqueueBackgroundWork(
      (async () => {
        if (!user) {
          await executeDummyResetWork(email);
          return;
        }
        const { rawToken, expiresAt } = await issuePasswordResetToken(user.id);
        const resetUrl = `${baseFrontendUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
        await dispatchEmail(
          {
            category: 'password_reset',
            userId: user.id,
            to: user.email,
            subject: 'Reset your Kando Japanese password',
            text: `Someone requested a password reset for your Kando Japanese account.\n\nOpen this single-use link within 30 minutes:\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
            expiresAt,
          },
          { sync: true },
        );
      })(),
    );

    res.setHeader('Cache-Control', 'no-store');
    res.json(GENERIC_RESET_REPLY);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/reset-password', resetConfirmIpLimiter, validate(resetSchema), async (req, res, next) => {
  try {
    const { token, newPassword } = req.body;

    const result = await consumePasswordResetTokenAndUpdatePassword({
      rawToken: token,
      newPassword,
    });

    if (!result.ok) {
      throw new AppError(400, 'Invalid, expired, or already used reset token', 'INVALID_TOKEN');
    }

    clearAuthCookies(res);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ message: 'Password updated successfully. You can now log in.' });
  } catch (err) {
    next(err);
  }
});

// ─── Google OAuth & Cross-Domain Session Helpers ────────────────────────────

function isAllowedFrontendOrigin(origin: string | undefined): origin is string {
  if (!origin) return false;
  try {
    return getAllowedOrigins().has(new URL(origin).origin);
  } catch {
    return false;
  }
}

function resolveCallerFrontendOrigin(req: import('express').Request): string {
  const candidates: string[] = [];
  const queryOrigin = typeof req.query.origin === 'string' ? req.query.origin : '';
  if (queryOrigin) candidates.push(queryOrigin);

  const xfHost = req.headers['x-forwarded-host'];
  const xfProto = req.headers['x-forwarded-proto'] || 'https';
  if (typeof xfHost === 'string' && xfHost) {
    const proto = (Array.isArray(xfProto) ? xfProto[0] : xfProto).split(',')[0].trim();
    const host = xfHost.split(',')[0].trim();
    if (host) candidates.push(`${proto}://${host}`);
  }

  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer) {
    try {
      candidates.push(new URL(referer).origin);
    } catch {
      // Ignore malformed referer
    }
  }

  for (const candidate of candidates) {
    if (isAllowedFrontendOrigin(candidate)) return new URL(candidate).origin;
  }
  return env.FRONTEND_URL.replace(/\/+$/, '');
}

function signTimedPayload(data: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify({ ...data, timestamp: Date.now() })).toString('base64url');
  const signature = createHmac('sha256', env.JWT_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyTimedPayload<T extends { timestamp: number }>(token: string, maxAgeMs: number): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const sigBuf = Buffer.from(signature, 'utf8');

  let matched = false;
  for (const secret of getJwtVerificationSecrets()) {
    const expectedSig = createHmac('sha256', secret).update(payload).digest('base64url');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length === expBuf.length && timingSafeEqual(sigBuf, expBuf)) {
      matched = true;
      break;
    }
  }
  if (!matched) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
    if (typeof parsed.timestamp !== 'number' || Date.now() - parsed.timestamp > maxAgeMs) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

interface OAuthStateData {
  type: 'oauth_state';
  nonce: string;
  timestamp: number;
  origin?: string;
}

interface OAuthHandoffData {
  type: 'oauth_handoff';
  nonce: string;
  userId: string;
  origin: string;
  timestamp: number;
}

function generateOAuthState(origin?: string): string {
  return signTimedPayload({
    type: 'oauth_state',
    nonce: randomBytes(16).toString('hex'),
    origin: origin || '',
  });
}

function verifyOAuthState(stateStr: string): { valid: boolean; origin?: string } {
  const parsed = verifyTimedPayload<OAuthStateData>(stateStr, OAUTH_STATE_MAX_AGE_MS);
  if (!parsed || parsed.type !== 'oauth_state') return { valid: false };
  return { valid: true, origin: parsed.origin };
}

export function generateOAuthHandoff(userId: string, origin: string): string {
  return signTimedPayload({
    type: 'oauth_handoff',
    nonce: randomBytes(16).toString('hex'),
    userId,
    origin,
  });
}

function verifyOAuthHandoff(code: string): OAuthHandoffData | null {
  const parsed = verifyTimedPayload<OAuthHandoffData>(code, 2 * 60 * 1000);
  if (!parsed || parsed.type !== 'oauth_handoff' || !parsed.userId) return null;
  return parsed;
}

// Google OAuth (top-level GET callback sends SameSite=Lax cookies reliably via first-party rewrite)
authRouter.get('/google', (req, res, next) => {
  try {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_CALLBACK_URL) {
      throw new AppError(501, 'Google OAuth is not configured', 'NOT_IMPLEMENTED');
    }

    const frontendOrigin = resolveCallerFrontendOrigin(req);
    const state = generateOAuthState(frontendOrigin);
    const { oauthState: oauthStateCookieName } = getCookieNames();

    res.cookie(oauthStateCookieName, state, buildCookieOptions(OAUTH_STATE_MAX_AGE_MS, { httpOnly: true }));

    const params = new URLSearchParams({
      state,
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: env.GOOGLE_CALLBACK_URL,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      prompt: 'consent',
    });

    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  } catch (err) {
    next(err);
  }
});

authRouter.get('/google/callback', async (req, res, next) => {
  try {
    const code = req.query.code as string;
    if (!code) {
      throw new AppError(400, 'No code provided', 'INVALID_REQUEST');
    }

    const stateParam = req.query.state as string;
    if (!stateParam) {
      throw new AppError(400, 'No state provided', 'INVALID_REQUEST');
    }

    const { valid, origin } = verifyOAuthState(stateParam);
    const { oauthState: oauthStateCookieName } = getCookieNames();
    const stateCookie = req.cookies?.[oauthStateCookieName];
    if (typeof stateCookie === 'string' && stateCookie.length > 0) {
      const a = Buffer.from(stateParam, 'utf8');
      const b = Buffer.from(stateCookie, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new AppError(400, 'OAuth state mismatch', 'INVALID_STATE');
      }
    }
    if (!valid) {
      throw new AppError(400, 'Invalid OAuth state', 'INVALID_STATE');
    }
    res.clearCookie(oauthStateCookieName, buildCookieOptions(undefined, { httpOnly: true }));

    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_CALLBACK_URL) {
      throw new AppError(501, 'Google OAuth is not configured', 'NOT_IMPLEMENTED');
    }

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code,
        grant_type: 'authorization_code',
        redirect_uri: env.GOOGLE_CALLBACK_URL,
      }),
    });

    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok) {
      throw new AppError(400, 'Failed to exchange token', 'OAUTH_ERROR');
    }

    const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    const googleUser = await userResponse.json();
    if (!userResponse.ok || !googleUser.email) {
      throw new AppError(400, 'Failed to fetch user profile', 'OAUTH_ERROR');
    }
    if (googleUser.verified_email !== true) {
      throw new AppError(400, 'Your Google email address is not verified', 'EMAIL_NOT_VERIFIED');
    }
    googleUser.email = normalizeEmail(googleUser.email);

    let user = await db.query.users.findFirst({
      where: (u, { or: orOp, eq: eqOp }) => orOp(eqOp(u.googleId, googleUser.id), emailEquals(googleUser.email)),
    });

    if (!user) {
      const userId = uuidv4();
      await db.insert(users).values({
        id: userId,
        email: googleUser.email,
        username: googleUser.name || googleUser.email.split('@')[0],
        passwordHash: '',
        googleId: googleUser.id,
        avatarUrl: googleUser.picture,
      });
      user = (await db.query.users.findFirst({ where: eq(users.id, userId) }))!;
    } else if (!user.googleId) {
      await db.update(users).set({ googleId: googleUser.id }).where(eq(users.id, user.id));
    }

    const targetOrigin = isAllowedFrontendOrigin(origin) ? origin : env.FRONTEND_URL;
    const xfHost = req.headers['x-forwarded-host'];
    const currentHost = String((Array.isArray(xfHost) ? xfHost[0] : xfHost) || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const targetHost = new URL(targetOrigin).host.toLowerCase();
    const cleanTargetOrigin = targetOrigin.replace(/\/+$/, '');

    if (currentHost && currentHost !== targetHost) {
      const handoffCode = generateOAuthHandoff(user.id, cleanTargetOrigin);
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(`${cleanTargetOrigin}/api/auth/oauth-session?code=${encodeURIComponent(handoffCode)}`);
      return;
    }

    const session = await createSession({
      userId: user.id,
      email: user.email,
      userAgent: req.headers?.['user-agent'] || null,
      ip: clientIp(req),
    });
    setAuthCookies(res, session.accessToken, session.refreshToken);
    issueCsrfCookie(res);
    res.redirect(`${cleanTargetOrigin}/dashboard`);
  } catch (err) {
    next(err);
  }
});

authRouter.get('/oauth-session', async (req, res, next) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const verified = verifyOAuthHandoff(code);
    if (!verified) {
      throw new AppError(400, 'Invalid or expired OAuth handoff token', 'INVALID_OAUTH_HANDOFF');
    }

    const user = await db.query.users.findFirst({
      where: eq(users.id, verified.userId),
    });
    if (!user) {
      throw new AppError(401, 'User not found', 'USER_NOT_FOUND');
    }

    const session = await createSession({
      userId: user.id,
      email: user.email,
      userAgent: req.headers?.['user-agent'] || null,
      ip: clientIp(req),
    });
    setAuthCookies(res, session.accessToken, session.refreshToken);
    issueCsrfCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect('/dashboard');
  } catch (err) {
    next(err);
  }
});
