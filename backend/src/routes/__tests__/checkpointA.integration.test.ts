import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { eq } from 'drizzle-orm';

import { createTempTestEnv, type TempTestEnvironment } from '../../db/__tests__/tempSqlitePool.js';
import * as schema from '../../db/schema.js';
import { env } from '../../config/env.js';
import { ensureCsrfCookie, csrfAndOriginProtection } from '../../middleware/csrf.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { authRouter, _flushAuthBackgroundTasksForTest } from '../auth.js';
import { usersRouter } from '../users.js';
import { internalRouter } from '../internal.js';
import { clientIp } from '../../services/authRateLimitService.js';
import {
  _setEmailProvidersForTest,
  dispatchEmail,
  retryPendingEmails,
  type EmailProvider,
} from '../../services/emailService.js';

let tempEnv: TempTestEnvironment;
const dbHolder: { current: any } = { current: null };

// Redirect all Drizzle imports to our temporary SQLite database in os.tmpdir()
vi.mock('../../db/index.js', () => ({
  get db() {
    return dbHolder.current;
  },
  pool: {},
}));

let server: http.Server;
let baseUrl = '';

/** Simple stateful cookie jar per simulated browser client */
class TestBrowserClient {
  private cookies = new Map<string, string>();
  public lastOrigin = 'http://localhost:3000';

  setCookieRaw(name: string, value: string) {
    this.cookies.set(name, value);
  }

  getCookie(name: string): string | undefined {
    return this.cookies.get(name);
  }

  clearCookies() {
    this.cookies.clear();
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  private captureSetCookies(res: Response) {
    const anyHeaders = res.headers as any;
    const setCookies: string[] = typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : [];
    for (const raw of setCookies) {
      const firstSemi = raw.indexOf(';');
      const kv = firstSemi === -1 ? raw : raw.slice(0, firstSemi);
      const eqIdx = kv.indexOf('=');
      if (eqIdx === -1) continue;
      const name = kv.slice(0, eqIdx).trim();
      const val = kv.slice(eqIdx + 1);
      if (!val || /Max-Age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, decodeURIComponent(val));
      }
    }
    return setCookies;
  }

  async request(
    method: string,
    urlPath: string,
    opts?: {
      body?: unknown;
      origin?: string | null;
      referer?: string | null;
      csrfHeader?: string | null;
      bearer?: string;
      omitCookieHeader?: boolean;
    },
  ) {
    const headers: Record<string, string> = {};
    if (!opts?.omitCookieHeader) {
      const ck = this.cookieHeader();
      if (ck) headers['cookie'] = ck;
    }
    if (opts?.origin !== null) {
      headers['origin'] = opts?.origin ?? this.lastOrigin;
    }
    if (opts?.referer) headers['referer'] = opts.referer;
    if (opts?.bearer) headers['authorization'] = `Bearer ${opts.bearer}`;

    if (opts?.csrfHeader !== null) {
      const csrf = opts?.csrfHeader ?? this.cookies.get('kando_csrf') ?? this.cookies.get('__Host-kando_csrf');
      if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
        headers['x-csrf-token'] = csrf;
      }
    }
    if (opts?.body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: 'manual',
    });

    const rawSetCookies = this.captureSetCookies(res);
    const data = await res.json().catch(() => null);
    return { status: res.status, data, headers: res.headers, rawSetCookies };
  }

  async bootstrapCsrf() {
    await this.request('GET', '/api/auth/csrf');
  }
}

beforeAll(async () => {
  tempEnv = await createTempTestEnv();
  dbHolder.current = tempEnv.db;
  env.EMAIL_OUTBOX_DIR = tempEnv.outboxDir;
  env.FRONTEND_URL = 'http://localhost:3000';
  env.CRON_SECRET = 'test-cron-secret-32-chars-minimum-1234';

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(ensureCsrfCookie);
  app.use(csrfAndOriginProtection);
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/internal', internalRouter);
  app.use(errorHandler);

  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await _flushAuthBackgroundTasksForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await tempEnv.cleanup();
});

beforeEach(async () => {
  tempEnv.resetData();
  _setEmailProvidersForTest(null);
  env.EMAIL_DAILY_CAP = 100;
  env.EMAIL_RESET_RESERVE = 25;
  env.JWT_PREVIOUS_SECRETS = '';
  const files = await fs.readdir(tempEnv.outboxDir);
  await Promise.all(files.map((f) => fs.rm(path.join(tempEnv.outboxDir, f), { force: true })));
});

describe('Checkpoint A Full Integration (Temp SQLite DB + Temp Outbox Folder + Real HTTP)', () => {
  it('enforces password min length 10, hashes with Argon2id, sets Path=/ cookies, and never leaks tokens in JSON', async () => {
    const client = new TestBrowserClient();
    await client.bootstrapCsrf();

    const shortPw = await client.request('POST', '/api/auth/register', {
      body: { email: 'short@kandojapanese.cyou', password: 'short9chr', username: 'Shorty' },
    });
    expect(shortPw.status).toBe(400);

    const ok = await client.request('POST', '/api/auth/register', {
      body: { email: 'learner@kandojapanese.cyou', password: 'StrongJapanesePassword!2026', username: 'Sakura' },
    });
    expect(ok.status).toBe(201);
    expect(ok.data.token).toBeUndefined();
    expect(ok.data.refreshToken).toBeUndefined();

    const accessCookie = ok.rawSetCookies.find((c) => c.startsWith('kando_access='));
    const refreshCookie = ok.rawSetCookies.find((c) => c.startsWith('kando_refresh='));
    expect(accessCookie).toContain('Path=/');
    expect(accessCookie).toContain('HttpOnly');
    expect(accessCookie).toContain('SameSite=Lax');
    expect(accessCookie).not.toMatch(/Domain=/i);

    expect(refreshCookie).toContain('Path=/');
    expect(refreshCookie).toContain('HttpOnly');
    expect(refreshCookie).toContain('SameSite=Lax');
    expect(refreshCookie).not.toMatch(/Domain=/i);

    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'learner@kandojapanese.cyou'),
    });
    expect(userRow?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(userRow?.studyLevel).toBe('N5');
  });

  it('rejects legacy 7-day `token` cookie and Bearer header on protected endpoints', async () => {
    const userId = uuidv4();
    await tempEnv.db.insert(schema.users).values({
      id: userId,
      email: 'legacy@kandojapanese.cyou',
      username: 'LegacyUser',
      passwordHash: 'placeholder',
    });

    const legacyJwt = jwt.sign({ userId, email: 'legacy@kandojapanese.cyou' }, env.JWT_SECRET, { expiresIn: '7d' });

    const client = new TestBrowserClient();
    client.setCookieRaw('token', legacyJwt);

    const meRes = await client.request('GET', '/api/auth/me');
    expect(meRes.status).toBe(401);

    const profileRes = await client.request('GET', '/api/users/profile');
    expect(profileRes.status).toBe(401);

    const bearerRes = await client.request('GET', '/api/auth/me', {
      omitCookieHeader: true,
      bearer: legacyJwt,
    });
    expect(bearerRes.status).toBe(401);
  });

  it('rotates refresh tokens, detects refresh-token reuse, and revokes the entire session family + logout + logout-all', async () => {
    const client = new TestBrowserClient();
    await client.bootstrapCsrf();
    await client.request('POST', '/api/auth/register', {
      body: { email: 'rotate@kandojapanese.cyou', password: 'StrongJapanesePassword!2026', username: 'Rotator' },
    });

    const stolenOldRefresh = client.getCookie('kando_refresh')!;
    const refreshRes = await client.request('POST', '/api/auth/refresh');
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.data.token).toBeUndefined();

    const newerValidRefresh = client.getCookie('kando_refresh')!;
    const newerValidAccess = client.getCookie('kando_access')!;
    expect(newerValidRefresh).not.toBe(stolenOldRefresh);

    // Replay of already-rotated old refresh token triggers reuse detection -> revokes entire family
    const attacker = new TestBrowserClient();
    await attacker.bootstrapCsrf();
    attacker.setCookieRaw('kando_refresh', stolenOldRefresh);
    const replayRes = await attacker.request('POST', '/api/auth/refresh');
    expect(replayRes.status).toBe(401);
    expect(replayRes.data?.error?.code).toBe('TOKEN_REUSE_DETECTED');

    // Legitimate client's newer refresh token and active access token are now both revoked!
    client.setCookieRaw('kando_refresh', newerValidRefresh);
    client.setCookieRaw('kando_access', newerValidAccess);
    const blockedMe = await client.request('GET', '/api/auth/me');
    expect(blockedMe.status).toBe(401);
    const blockedRefresh = await client.request('POST', '/api/auth/refresh');
    expect(blockedRefresh.status).toBe(401);

    // Log in two separate sessions and confirm /logout-all invalidates both
    const devA = new TestBrowserClient();
    await devA.bootstrapCsrf();
    await devA.request('POST', '/api/auth/login', {
      body: { email: 'rotate@kandojapanese.cyou', password: 'StrongJapanesePassword!2026' },
    });
    const devB = new TestBrowserClient();
    await devB.bootstrapCsrf();
    await devB.request('POST', '/api/auth/login', {
      body: { email: 'rotate@kandojapanese.cyou', password: 'StrongJapanesePassword!2026' },
    });

    expect((await devB.request('GET', '/api/auth/me')).status).toBe(200);
    const logoutAllRes = await devA.request('POST', '/api/auth/logout-all');
    expect(logoutAllRes.status).toBe(200);

    expect((await devA.request('GET', '/api/auth/me')).status).toBe(401);
    expect((await devB.request('GET', '/api/auth/me')).status).toBe(401);
  });

  it('upgrades legacy bcrypt user to Argon2id transparently upon valid login', async () => {
    const legacyHash = await bcrypt.hash('LegacyPass10+Chars!', 10);
    await tempEnv.db.insert(schema.users).values({
      id: uuidv4(),
      email: 'bcrypt-upgrade@kandojapanese.cyou',
      username: 'BcryptUser',
      passwordHash: legacyHash,
    });

    const client = new TestBrowserClient();
    await client.bootstrapCsrf();
    const loginRes = await client.request('POST', '/api/auth/login', {
      body: { email: 'bcrypt-upgrade@kandojapanese.cyou', password: 'LegacyPass10+Chars!' },
    });
    expect(loginRes.status).toBe(200);

    const updated = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'bcrypt-upgrade@kandojapanese.cyou'),
    });
    expect(updated?.passwordHash.startsWith('$argon2id$')).toBe(true);
  });

  it('blocks CSRF missing/mismatch and cross-site Origin while allowing verified Origin + CSRF + previous JWT rotation keys', async () => {
    const client = new TestBrowserClient();
    await client.bootstrapCsrf();
    await client.request('POST', '/api/auth/register', {
      body: { email: 'csrf@kandojapanese.cyou', password: 'StrongJapanesePassword!2026', username: 'CsrfGuard' },
    });

    const missingCsrf = await client.request('PUT', '/api/users/profile', {
      body: { username: 'EvilName' },
      csrfHeader: null,
    });
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.data?.error?.code).toBe('INVALID_CSRF_TOKEN');

    const badOrigin = await client.request('PUT', '/api/users/profile', {
      body: { username: 'EvilOrigin' },
      origin: 'https://evil-attacker.example',
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.data?.error?.code).toBe('CSRF_ORIGIN_DENIED');

    // Simulate key rotation without invalidating active user sessions
    const oldSecret = env.JWT_SECRET;
    env.JWT_PREVIOUS_SECRETS = oldSecret;
    env.JWT_SECRET = 'rotated_new_secret_key_at_least_32_characters_long_v2';
    try {
      const stillValid = await client.request('GET', '/api/auth/me');
      expect(stillValid.status).toBe(200);
    } finally {
      env.JWT_SECRET = oldSecret;
      env.JWT_PREVIOUS_SECRETS = '';
    }
  });

  it('handles concurrent failed logins atomically without losing counts and applies exponential backoff (not permanent lockout)', async () => {
    const client = new TestBrowserClient();
    await client.bootstrapCsrf();
    await client.request('POST', '/api/auth/register', {
      body: { email: 'race@kandojapanese.cyou', password: 'StrongJapanesePassword!2026', username: 'Racer' },
    });

    // Fire 6 concurrent invalid login requests against the same DB bucket
    const concurrentResults = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const c = new TestBrowserClient();
        await c.bootstrapCsrf();
        return c.request('POST', '/api/auth/login', {
          body: { email: 'race@kandojapanese.cyou', password: 'WrongPassword123!' },
        });
      }),
    );

    const statusCodes = concurrentResults.map((r) => r.status);
    expect(statusCodes.every((s) => s === 401 || s === 429)).toBe(true);

    // All increments recorded or stopped cleanly at threshold; verify backoff is temporary and NOT permanent
    const afterRes = await client.request('POST', '/api/auth/login', {
      body: { email: 'race@kandojapanese.cyou', password: 'StrongJapanesePassword!2026' },
    });
    expect(afterRes.status).toBe(429);
    expect(afterRes.data?.error?.code).toBe('ACCOUNT_LOCKED');

    const limitRows = await tempEnv.db.query.authRateLimits.findMany();
    expect(limitRows.length).toBeGreaterThan(0);
    const acctRow = limitRows.find((r) => r.scope === 'login_account')!;
    expect(acctRow.attempts).toBeGreaterThanOrEqual(5);
    expect(acctRow.lockedUntil).not.toBeNull();
    // Exponential backoff is bounded <= 15m, never permanent
    const lockMs = new Date(acctRow.lockedUntil!).getTime() - Date.now();
    expect(lockMs).toBeLessThanOrEqual(15 * 60 * 1000 + 5000);
  });

  it('enforces single-use 30-min password reset tokens, supersedes older tokens, revokes all sessions on reset, and writes dev outbox without leaking secrets in logs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = new TestBrowserClient();
      await client.bootstrapCsrf();
      await client.request('POST', '/api/auth/register', {
        body: { email: 'resetme@kandojapanese.cyou', password: 'OldPassword!2026', username: 'Resetter' },
      });

      // Active session check before reset
      expect((await client.request('GET', '/api/auth/me')).status).toBe(200);

      // Identical reply for unknown vs known email
      const unknownRes = await client.request('POST', '/api/auth/reset-password-request', {
        body: { email: 'nobody@kandojapanese.cyou' },
      });
      const knownFirst = await client.request('POST', '/api/auth/reset-password-request', {
        body: { email: 'resetme@kandojapanese.cyou' },
      });
      // Request a second token immediately — must invalidate the first token!
      const knownSecond = await client.request('POST', '/api/auth/reset-password-request', {
        body: { email: 'resetme@kandojapanese.cyou' },
      });
      await _flushAuthBackgroundTasksForTest();

      expect(unknownRes.status).toBe(200);
      expect(knownFirst.status).toBe(200);
      expect(unknownRes.data).toEqual(knownFirst.data);
      expect(knownSecond.status).toBe(200);

      // Read dev outbox file in temp folder -> must have 2 emails, first token invalidated, second valid
      const outboxRaw = await fs.readFile(path.join(tempEnv.outboxDir, 'emails.jsonl'), 'utf8');
      const entries = outboxRaw.trim().split('\n').map((l) => JSON.parse(l));
      expect(entries).toHaveLength(2);

      const firstToken = new URL(entries[0].text.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!;
      const secondToken = new URL(entries[1].text.match(/https?:\/\/\S+/)![0]).searchParams.get('token')!;
      expect(firstToken).not.toBe(secondToken);

      // Delivery log stores message ID and status, never plaintext reset token, and wipes encryptedPayload
      const logs = await tempEnv.db.query.emailDeliveryLogs.findMany();
      expect(logs).toHaveLength(2);
      for (const l of logs) {
        expect(l.status).toBe('sent');
        expect(l.provider).toBe('outbox');
        expect(l.providerMessageId).toMatch(/^outbox-/);
        expect(l.encryptedPayload).toBeNull();
        expect(JSON.stringify(l)).not.toContain(firstToken);
        expect(JSON.stringify(l)).not.toContain(secondToken);
      }

      // Superseded first token MUST fail
      const useFirst = await client.request('POST', '/api/auth/reset-password', {
        body: { token: firstToken, newPassword: 'BrandNewPassword!2026' },
      });
      expect(useFirst.status).toBe(400);

      // Second token succeeds once
      const useSecond = await client.request('POST', '/api/auth/reset-password', {
        body: { token: secondToken, newPassword: 'BrandNewPassword!2026' },
      });
      expect(useSecond.status).toBe(200);

      // All prior sessions/refresh tokens MUST be revoked upon completed reset
      expect((await client.request('GET', '/api/auth/me')).status).toBe(401);

      // Replay of second token MUST fail
      const replaySecond = await client.request('POST', '/api/auth/reset-password', {
        body: { token: secondToken, newPassword: 'AnotherPassword!2026' },
      });
      expect(replaySecond.status).toBe(400);

      // New password logs in cleanly
      const relogin = await client.request('POST', '/api/auth/login', {
        body: { email: 'resetme@kandojapanese.cyou', password: 'BrandNewPassword!2026' },
      });
      expect(relogin.status).toBe(200);

      // Assert zero tokens or passwords printed to server console logs
      const allLogged = [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join(' ');
      expect(allLogged).not.toContain(firstToken);
      expect(allLogged).not.toContain(secondToken);
      expect(allLogged).not.toContain('OldPassword!2026');
      expect(allLogged).not.toContain('BrandNewPassword!2026');
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('protects password reset quota share, fails over Resend -> Brevo, and runs cron retry queue', async () => {
    env.EMAIL_DAILY_CAP = 5;
    env.EMAIL_RESET_RESERVE = 2; // Max 3 general sends before deferring general emails; reset retains 2 slots!

    const resendFail: EmailProvider = {
      name: 'resend',
      isConfigured: () => true,
      async send() {
        return { ok: false, provider: 'resend', retryable: true, errorCode: 'HTTP_429', errorMessage: 'Rate limited' };
      },
    };
    const brevoOk: EmailProvider = {
      name: 'brevo',
      isConfigured: () => true,
      async send() {
        return { ok: true, provider: 'brevo', messageId: 'brevo-msg-001' };
      },
    };
    _setEmailProvidersForTest([resendFail, brevoOk]);

    // 3 general emails pass (hitting 3/3 general cap via Brevo fallback)
    for (let i = 0; i < 3; i++) {
      await dispatchEmail(
        { category: 'transactional', to: `u${i}@kandojapanese.cyou`, subject: 'Welcome', text: 'Hi!' },
        { sync: true },
      );
    }

    // 4th general email is deferred to preserve password reset quota
    const deferredId = await dispatchEmail(
      { category: 'transactional', to: 'u4@kandojapanese.cyou', subject: 'Digest', text: 'Weekly' },
      { sync: true },
    );
    const deferredRow = await tempEnv.db.query.emailDeliveryLogs.findFirst({
      where: eq(schema.emailDeliveryLogs.id, deferredId),
    });
    expect(deferredRow?.status).toBe('deferred_quota');

    // Password reset still succeeds using reserved quota + Resend->Brevo failover
    const resetId = await dispatchEmail(
      {
        category: 'password_reset',
        to: 'vip@kandojapanese.cyou',
        subject: 'Reset password',
        text: 'Link...',
        expiresAt: new Date(Date.now() + 30 * 60_000),
      },
      { sync: true },
    );
    const resetRow = await tempEnv.db.query.emailDeliveryLogs.findFirst({
      where: eq(schema.emailDeliveryLogs.id, resetId),
    });
    expect(resetRow?.status).toBe('sent');
    expect(resetRow?.provider).toBe('brevo');
    expect(resetRow?.providerMessageId).toBe('brevo-msg-001');

    // Raise cap & verify cron skips rows still in backoff, then processes rows once backoff window elapses
    env.EMAIL_DAILY_CAP = 100;
    const unauthGetCron = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, { method: 'GET' });
    expect(unauthGetCron.status).toBe(401);

    const unauthPostCron = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, { method: 'POST' });
    expect(unauthPostCron.status).toBe(403);

    // Advance nextRetryAt past the 15m backoff window to simulate scheduled cron tick
    await tempEnv.db
      .update(schema.emailDeliveryLogs)
      .set({ nextRetryAt: new Date(Date.now() - 1000) })
      .where(eq(schema.emailDeliveryLogs.id, deferredId));

    const authCron = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CRON_SECRET}` },
    });
    expect(authCron.status).toBe(200);
    const cronBody = await authCron.json();
    expect(cronBody.ok).toBe(true);
    expect(cronBody.sent).toBeGreaterThanOrEqual(1);

    // Expired email row transitions to 'expired' cleanly
    const expiredId = await dispatchEmail(
      {
        category: 'password_reset',
        to: 'expired@kandojapanese.cyou',
        subject: 'Old reset',
        text: 'Link...',
        expiresAt: new Date(Date.now() - 60_000),
      },
      { sync: true },
    );
    await retryPendingEmails();
    const expRow = await tempEnv.db.query.emailDeliveryLogs.findFirst({
      where: eq(schema.emailDeliveryLogs.id, expiredId),
    });
    expect(expRow?.status).toBe('expired');
    expect(expRow?.encryptedPayload).toBeNull();
  });

  it('rejects wrong CRON_SECRET, isolates EMAIL_ENVELOPE_KEY from JWT_SECRET + wipes on send, and ignores spoofed X-Forwarded-For', async () => {
    // 1. Gap 3: Wrong CRON_SECRET is rejected (401)
    const wrongGetCron = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, {
      method: 'GET',
      headers: { authorization: 'Bearer wrong-cron-secret' },
    });
    expect(wrongGetCron.status).toBe(401);
    const wrongGetBody = await wrongGetCron.json();
    expect(wrongGetBody.error?.code).toBe('CRON_UNAUTHORIZED');

    const wrongPostCron = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-cron-secret' },
    });
    expect(wrongPostCron.status).toBe(403);

    // 2. Gap 4: Rotating JWT_SECRET does NOT break queued EMAIL_ENVELOPE_KEY decryption, and sent wipes encryptedPayload
    env.EMAIL_DAILY_CAP = 0; // force initial deferral so encryptedPayload is persisted
    const queuedId = await dispatchEmail(
      {
        category: 'password_reset',
        to: 'envelope-test@kandojapanese.cyou',
        subject: 'Envelope check',
        text: 'Secret link',
      },
      { sync: true },
    );
    const queuedRow = await tempEnv.db.query.emailDeliveryLogs.findFirst({
      where: eq(schema.emailDeliveryLogs.id, queuedId),
    });
    expect(queuedRow?.status).toBe('deferred_quota');
    expect(queuedRow?.encryptedPayload).toBeTruthy();

    const originalJwtSecret = env.JWT_SECRET;
    env.JWT_SECRET = 'rotated-jwt-secret-should-not-break-email-envelope-key-1234';
    env.EMAIL_DAILY_CAP = 100;
    await tempEnv.db
      .update(schema.emailDeliveryLogs)
      .set({ nextRetryAt: new Date(Date.now() - 1000) })
      .where(eq(schema.emailDeliveryLogs.id, queuedId));

    try {
      const retryResult = await retryPendingEmails();
      expect(retryResult.sent).toBeGreaterThanOrEqual(1);
    } finally {
      env.JWT_SECRET = originalJwtSecret;
    }

    const sentRow = await tempEnv.db.query.emailDeliveryLogs.findFirst({
      where: eq(schema.emailDeliveryLogs.id, queuedId),
    });
    expect(sentRow?.status).toBe('sent');
    expect(sentRow?.encryptedPayload).toBeNull();

    // 3. Gap 5: Spoofing X-Forwarded-For on /api/auth/login does not evade IP rate limiting
    const beforeIpRows = await tempEnv.db.query.authRateLimits.findMany({
      where: eq(schema.authRateLimits.scope, 'login_ip'),
    });
    const beforeTotalIpAttempts = beforeIpRows.reduce((sum, r) => sum + Number(r.attempts), 0);

    const spoofBrowser = new TestBrowserClient();
    await spoofBrowser.bootstrapCsrf();
    const csrfCookie = spoofBrowser.getCookie('kando_csrf') ?? spoofBrowser.getCookie('__Host-kando_csrf') ?? '';
    for (let i = 1; i <= 6; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'x-csrf-token': csrfCookie,
          cookie: `kando_csrf=${csrfCookie}`,
          'x-forwarded-for': `203.0.113.${i}`,
        },
        body: JSON.stringify({ email: `spoof-${i}@kandojapanese.cyou`, password: 'WrongPassword123!' }),
      });
      expect(res.status).toBe(401);
    }

    const afterIpRows = await tempEnv.db.query.authRateLimits.findMany({
      where: eq(schema.authRateLimits.scope, 'login_ip'),
    });
    const afterTotalIpAttempts = afterIpRows.reduce((sum, r) => sum + Number(r.attempts), 0);
    // All 6 spoofed X-Forwarded-For requests collapse into the single socket IP bucket (never 6 separate 203.0.113.* buckets)
    expect(afterIpRows.length).toBe(1);
    expect(afterTotalIpAttempts - beforeTotalIpAttempts).toBe(6);

    // Also verify Vercel edge IP header precedence over spoofed X-Forwarded-For
    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const resolved = clientIp({
        headers: {
          'x-forwarded-for': '203.0.113.99',
          'x-vercel-forwarded-for': '198.51.100.42',
        },
        ip: '127.0.0.1',
      } as any);
      expect(resolved).toBe('198.51.100.42');
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }
  });

  it('allows exact GitHub Actions cron POST in production without Origin/CSRF, while blocking wrong secret and all other routes', async () => {
    const prevNodeEnv = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
      // Exact request sent by .github/workflows/email-retry-cron.yml (POST, Bearer CRON_SECRET, no Origin/Referer/CSRF)
      const okRes = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.CRON_SECRET}` },
      });
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json();
      expect(okBody.ok).toBe(true);

      // Wrong CRON_SECRET must NOT bypass Origin/CSRF protection
      const wrongRes = await fetch(`${baseUrl}/api/internal/cron/retry-emails`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-cron-secret' },
      });
      expect(wrongRes.status).toBe(403);
      const wrongBody = await wrongRes.json();
      expect(wrongBody.error?.code).toBe('CSRF_ORIGIN_DENIED');

      // No other route may skip Origin/CSRF even with valid CRON_SECRET bearer
      const otherRouteRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.CRON_SECRET}` },
      });
      expect(otherRouteRes.status).toBe(403);
      const otherBody = await otherRouteRes.json();
      expect(otherBody.error?.code).toBe('CSRF_ORIGIN_DENIED');
    } finally {
      env.NODE_ENV = prevNodeEnv;
    }
  });
});
