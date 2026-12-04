import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  executeDummyPasswordVerify,
  hashPassword,
  verifyPassword,
  MIN_PASSWORD_LENGTH,
} from '../../services/passwordService.js';
import { computeBackoffSeconds, LOGIN_FAILURE_THRESHOLD } from '../../services/authRateLimitService.js';
import { authRouter, generateOAuthHandoff } from '../auth.js';
import { db } from '../../db/index.js';
import { AppError } from '../../middleware/errorHandler.js';

vi.mock('../../db/index.js', () => ({
  db: {
    query: {
      users: { findFirst: vi.fn() },
      authRateLimits: { findFirst: vi.fn() },
    },
    execute: vi.fn().mockResolvedValue([{}]),
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue([{}]) })),
    insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue([{}]) })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue([{}]) })),
    })),
  },
}));

describe('Checkpoint A — Auth Security & Unit Guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Password Hashing (Argon2id + Bcrypt Upgrade + Min Length 10)', () => {
    it('enforces minimum password length of 10', () => {
      expect(MIN_PASSWORD_LENGTH).toBe(10);
    });

    it('hashes and verifies with @node-rs/argon2 Argon2id', async () => {
      const h = await hashPassword('CorrectHorseBattery!2026');
      expect(h.startsWith('$argon2id$')).toBe(true);
      const validRes = await verifyPassword('CorrectHorseBattery!2026', h);
      expect(validRes).toEqual({ valid: true, needsRehash: false });

      const badRes = await verifyPassword('WrongPassword123', h);
      expect(badRes.valid).toBe(false);
    });

    it('supports legacy bcrypt verification and flags needsRehash=true only when valid', async () => {
      const bcrypt = await import('bcryptjs');
      const legacyHash = await bcrypt.default.hash('LegacyPass!2026', 10);

      const good = await verifyPassword('LegacyPass!2026', legacyHash);
      expect(good).toEqual({ valid: true, needsRehash: true });

      const bad = await verifyPassword('WrongPass!2026', legacyHash);
      expect(bad).toEqual({ valid: false, needsRehash: false });
    });

    it('executes dummy Argon2id verification safely for timing-attack neutralization', async () => {
      const result = await executeDummyPasswordVerify('arbitraryPassword123!');
      expect(result).toBe(false);
    });
  });

  describe('Exponential Backoff Schedule', () => {
    it('computes progressive exponential cooldowns capped at 15 minutes (no permanent lockout)', () => {
      expect(computeBackoffSeconds(LOGIN_FAILURE_THRESHOLD - 1)).toBe(0);
      expect(computeBackoffSeconds(LOGIN_FAILURE_THRESHOLD)).toBe(30);
      expect(computeBackoffSeconds(LOGIN_FAILURE_THRESHOLD + 1)).toBe(60);
      expect(computeBackoffSeconds(LOGIN_FAILURE_THRESHOLD + 2)).toBe(120);
      expect(computeBackoffSeconds(LOGIN_FAILURE_THRESHOLD + 20)).toBe(900);
    });
  });

  describe('OAuth Handoff Guards', () => {
    const getRouteHandler = (path: string, method: string) => {
      const layer = (authRouter as any).stack.find(
        (s: any) => s.route && s.route.path === path && s.route.methods[method],
      );
      if (!layer) throw new Error(`Route not found for ${method.toUpperCase()} ${path}`);
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    };

    it('rejects tampered OAuth handoff tokens cleanly in GET /oauth-session', async () => {
      const handler = getRouteHandler('/oauth-session', 'get');
      const req: any = { query: { code: 'tampered.signature' } };
      const res: any = { cookie: vi.fn(), clearCookie: vi.fn(), redirect: vi.fn(), setHeader: vi.fn() };
      const next = vi.fn();

      await handler(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err).toBeInstanceOf(AppError);
      expect(err.statusCode).toBe(400);
      expect(err.code).toBe('INVALID_OAUTH_HANDOFF');
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('issues HttpOnly Path=/ SameSite=Lax access+refresh cookies and redirects on valid OAuth handoff', async () => {
      (db.query.users.findFirst as any).mockResolvedValue({
        id: 'user-cyou-1',
        email: 'learner@kandojapanese.cyou',
      });

      const code = generateOAuthHandoff('user-cyou-1', 'https://kandojapanese.cyou');
      const handler = getRouteHandler('/oauth-session', 'get');
      const req: any = { query: { code }, headers: {} };
      const res: any = { cookie: vi.fn(), clearCookie: vi.fn(), redirect: vi.fn(), setHeader: vi.fn() };
      const next = vi.fn();

      await handler(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.cookie).toHaveBeenCalledWith(
        'kando_access',
        expect.any(String),
        expect.objectContaining({ httpOnly: true, path: '/', sameSite: 'lax' }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'kando_refresh',
        expect.any(String),
        expect.objectContaining({ httpOnly: true, path: '/', sameSite: 'lax' }),
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'token',
        expect.objectContaining({ path: '/' }),
      );
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(res.setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
      expect(res.redirect).toHaveBeenCalledWith('/dashboard');
    });
  });
});
