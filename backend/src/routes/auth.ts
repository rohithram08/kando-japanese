import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { eq, sql } from 'drizzle-orm';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { env } from '../config/env.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { AppError } from '../middleware/errorHandler.js';
import { authLimiter } from '../middleware/rateLimit.js';
import { serializeProfile } from '../services/userSerializer.js';
import { sendEmail } from '../services/emailService.js';
import { authSecurity } from '../services/authSecurityService.js';

export const authRouter = Router();

const cookieBase = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
};

function signSession(userId: string, email: string): string {
  return jwt.sign({ userId, email }, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
}

/** Sets the session cookie; its lifetime always matches the JWT's own expiry (JWT_EXPIRES_IN). */
function setSessionCookie(res: import('express').Response, token: string): void {
  const exp = (jwt.decode(token) as { exp?: number } | null)?.exp;
  const maxAge = exp ? Math.max(0, exp * 1000 - Date.now()) : 7 * 24 * 60 * 60 * 1000;
  res.cookie('token', token, { ...cookieBase, maxAge });
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const emailEquals = (email: string) => sql`lower(${users.email}) = ${email}`;

/** Fingerprint of the current password hash: a reset token stops working once the password changes. */
const pwdFingerprint = (hash: string) => createHash('sha256').update(hash || 'none').digest('hex').slice(0, 16);
const MIN_PASSWORD_LENGTH = 8;

const registerSchema = z.object({
  body: z.object({
    email: z.string().email().max(254).refine(val => !val.includes('\0'), 'Invalid characters in email'),
    password: z.string().min(8).max(128),
    username: z
      .string()
      .min(2)
      .max(40)
      .regex(/^[a-zA-Z0-9_\-\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF ]+$/, 'Username contains unsupported characters')
      .refine(val => !val.includes('\0'), 'Username contains invalid characters'),
    // Self-declared starting level from the sign-up wizard; sets the initial study level.
    currentLevel: z.enum(['N5', 'N4', 'N3', 'N2', 'N1']).optional(),
  }),
});

authRouter.post('/register', authLimiter, validate(registerSchema), async (req, res, next) => {
  try {
    const { password, username } = req.body;
    const email = normalizeEmail(req.body.email);

    // Check if user exists (case-insensitive)
    const existing = await db.query.users.findFirst({
      where: emailEquals(email),
    });
    
    if (existing) {
      throw new AppError(400, 'User with this email already exists', 'USER_EXISTS');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    
    const userId = uuidv4();
    await db.insert(users).values({
      id: userId,
      email,
      username,
      passwordHash,
      // Initial verified study level is always N5. Higher levels require passing placement qualification test.
      studyLevel: 'N5',
      currentLevel: 'N5',
    });

    setSessionCookie(res, signSession(userId, email));

    res.status(201).json({ message: 'User registered successfully', userId });
  } catch (err) {
    next(err);
  }
});

const loginSchema = z.object({
  body: z.object({
    email: z.string().email().max(254),
    password: z.string().min(1).max(128),
  }),
});

authRouter.post('/login', authLimiter, validate(loginSchema), async (req, res, next) => {
  try {
    const { password } = req.body;
    const email = normalizeEmail(req.body.email);

    // 1. Duolingo-Grade Brute-Force & Credential Stuffing Defense (Account Lockout)
    const lockStatus = authSecurity.isAccountLocked(email);
    if (lockStatus.locked) {
      throw new AppError(
        429,
        `Account temporarily locked due to multiple failed login attempts. Please retry in ${lockStatus.remainingSeconds} seconds or reset your password.`,
        'ACCOUNT_LOCKED'
      );
    }

    const user = await db.query.users.findFirst({
      where: emailEquals(email),
    });
    
    if (!user) {
      // 2. Duolingo-Grade Timing-Attack Mitigation:
      // Execute identical dummy hash verification cycle before rejecting,
      // completely neutralizing user enumeration attacks.
      await authSecurity.executeDummyHashCompare(password);
      authSecurity.recordFailedLogin(email);
      throw new AppError(401, 'Invalid credentials', 'INVALID_CREDENTIALS');
    }
    
    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      authSecurity.recordFailedLogin(email);
      throw new AppError(401, 'Invalid credentials', 'INVALID_CREDENTIALS');
    }
    
    // Successful login: reset failed counters
    authSecurity.recordSuccessfulLogin(email);
    setSessionCookie(res, signSession(user.id, user.email));

    res.json({ message: 'Login successful' });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', (req, res) => {
  res.clearCookie('token', cookieBase);
  res.json({ message: 'Logged out successfully' });
});

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    const userId = req.user!.userId;
    
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId)
    });
    
    if (!user) {
      throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
    }
    
    // Omit password hash, parse avatarConfig
    res.json(serializeProfile(user));
  } catch (err) {
    next(err);
  }
});

const resetRequestSchema = z.object({ body: z.object({ email: z.string().email() }) });
const resetSchema = z.object({
  body: z.object({ token: z.string().min(10), newPassword: z.string().min(MIN_PASSWORD_LENGTH).max(200) }),
});

const GENERIC_RESET_REPLY = { message: 'If an account exists for that email, a reset link has been sent.' };

authRouter.post('/reset-password-request', authLimiter, validate(resetRequestSchema), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);
    const user = await db.query.users.findFirst({ where: emailEquals(email) });

    // Identical response whether or not the account exists (no email enumeration), and the token is
    // NEVER returned to the caller - it is only delivered to the mailbox that owns the account.
    if (!user) return res.json(GENERIC_RESET_REPLY);

    const token = jwt.sign(
      { userId: user.id, email: user.email, type: 'pwd_reset', pwv: pwdFingerprint(user.passwordHash) },
      env.JWT_SECRET,
      { expiresIn: '1h' },
    );
    const resetUrl = `${env.FRONTEND_URL.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;

    const sent = await sendEmail({
      to: user.email,
      subject: 'Reset your Kando Japanese password',
      text: `Someone asked to reset the password for your Kando Japanese account.\n\nOpen this link within 1 hour:\n${resetUrl}\n\nIf this wasn't you, ignore this email - your password stays the same.`,
    });

    // Local development only, when no email provider is configured: print the link to the server console.
    if (!sent && env.NODE_ENV !== 'production') console.log(`🔑 [dev] Password reset link for ${user.email}: ${resetUrl}`);
    if (!sent && env.NODE_ENV === 'production') console.error('[auth] RESEND_API_KEY is not set: password reset emails cannot be delivered');

    res.json(GENERIC_RESET_REPLY);
  } catch (err) {
    next(err);
  }
});

authRouter.post('/reset-password', authLimiter, validate(resetSchema), async (req, res, next) => {
  try {
    const { token, newPassword } = req.body;

    let decoded: { type?: string; userId?: string; pwv?: string };
    try {
      decoded = jwt.verify(token, env.JWT_SECRET) as typeof decoded;
    } catch {
      throw new AppError(400, 'Invalid or expired reset token', 'INVALID_TOKEN');
    }
    if (decoded.type !== 'pwd_reset' || !decoded.userId) {
      throw new AppError(400, 'Invalid reset token', 'INVALID_TOKEN');
    }

    const user = await db.query.users.findFirst({ where: eq(users.id, decoded.userId) });
    // Single use: the token embeds a fingerprint of the old password hash, which changes below.
    if (!user || decoded.pwv !== pwdFingerprint(user.passwordHash)) {
      throw new AppError(400, 'This reset link has already been used or has expired', 'INVALID_TOKEN');
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await db.update(users).set({ passwordHash }).where(eq(users.id, user.id));

    res.json({ message: 'Password updated successfully. You can now log in.' });
  } catch (err) {
    next(err);
  }
});

// ─── Google OAuth & Cross-Domain Session Helpers ────────────────────────────
const ALLOWED_PRODUCTION_ORIGINS = new Set([
  'https://kandojapanese.cyou',
  'https://www.kandojapanese.cyou',
  'https://kando-japanese.vercel.app',
  'https://kandojapanese.vercel.app',
]);

function isAllowedFrontendOrigin(origin: string | undefined): origin is string {
  if (!origin) return false;
  if (origin === env.FRONTEND_URL) return true;
  if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) return true;
  return ALLOWED_PRODUCTION_ORIGINS.has(origin);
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
    if (isAllowedFrontendOrigin(candidate)) return candidate;
  }
  return env.FRONTEND_URL;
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
  const expectedSig = createHmac('sha256', env.JWT_SECRET).update(payload).digest('base64url');

  if (signature.length !== expectedSig.length) return null;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) return null;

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
  const parsed = verifyTimedPayload<OAuthStateData>(stateStr, 15 * 60 * 1000);
  if (!parsed) return { valid: false };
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

// Google OAuth
authRouter.get('/google', (req, res, next) => {
  try {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_CALLBACK_URL) {
      throw new AppError(501, 'Google OAuth is not configured', 'NOT_IMPLEMENTED');
    }

    const frontendOrigin = resolveCallerFrontendOrigin(req);

    const state = generateOAuthState(frontendOrigin);
    res.cookie('oauth_state', state, {
      ...cookieBase,
      sameSite: env.NODE_ENV === 'production' ? ('none' as const) : ('lax' as const),
      secure: env.NODE_ENV === 'production',
      maxAge: 15 * 60 * 1000,
    });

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

    // Cryptographically verify state signature and expiry
    const { valid, origin } = verifyOAuthState(stateParam);
    if (!valid) {
      throw new AppError(400, 'Invalid OAuth state', 'INVALID_STATE');
    }
    res.clearCookie('oauth_state', cookieBase);

    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_CALLBACK_URL) {
      throw new AppError(501, 'Google OAuth is not configured', 'NOT_IMPLEMENTED');
    }

    // Exchange code for tokens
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

    // Get user info
    const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    const googleUser = await userResponse.json();
    if (!userResponse.ok || !googleUser.email) {
      throw new AppError(400, 'Failed to fetch user profile', 'OAUTH_ERROR');
    }
    // Linking by email is only safe when Google has verified that address.
    if (googleUser.verified_email !== true) {
      throw new AppError(400, 'Your Google email address is not verified', 'EMAIL_NOT_VERIFIED');
    }
    googleUser.email = normalizeEmail(googleUser.email);

    // Find or create user
    let user = await db.query.users.findFirst({
      where: (users, { or, eq }) => or(
        eq(users.googleId, googleUser.id),
        emailEquals(googleUser.email)
      )
    });

    if (!user) {
      const userId = uuidv4();
      await db.insert(users).values({
        id: userId,
        email: googleUser.email,
        username: googleUser.name || googleUser.email.split('@')[0],
        passwordHash: '', // Empty password hash for OAuth users
        googleId: googleUser.id,
        avatarUrl: googleUser.picture,
      });
      user = (await db.query.users.findFirst({ where: eq(users.id, userId) }))!;
    } else if (!user.googleId) {
      await db.update(users)
        .set({ googleId: googleUser.id })
        .where(eq(users.id, user.id));
    }

    const targetOrigin = isAllowedFrontendOrigin(origin) ? origin : env.FRONTEND_URL;
    const xfHost = req.headers['x-forwarded-host'];
    const currentHost = String(
      (Array.isArray(xfHost) ? xfHost[0] : xfHost) || req.headers.host || ''
    )
      .split(',')[0]
      .trim()
      .toLowerCase();
    const targetHost = new URL(targetOrigin).host.toLowerCase();
    const cleanTargetOrigin = targetOrigin.replace(/\/+$/, '');

    // When Google returns to the standalone backend domain (e.g. kando-japanese.vercel.app)
    // while the learner initiated login on kandojapanese.cyou / www.kandojapanese.cyou,
    // pass a short-lived signed handoff back through the frontend's /api/auth/oauth-session
    // proxy so the browser receives the HttpOnly session cookie on the exact frontend host.
    if (currentHost && currentHost !== targetHost) {
      const handoffCode = generateOAuthHandoff(user.id, cleanTargetOrigin);
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(`${cleanTargetOrigin}/api/auth/oauth-session?code=${encodeURIComponent(handoffCode)}`);
      return;
    }

    setSessionCookie(res, signSession(user.id, user.email));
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

    setSessionCookie(res, signSession(user.id, user.email));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect('/dashboard');
  } catch (err) {
    next(err);
  }
});
