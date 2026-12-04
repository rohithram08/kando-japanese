import type { CookieOptions, Response } from 'express';
import { env } from '../config/env.js';

export const ACCESS_TOKEN_MAX_AGE_MS = 15 * 60 * 1000; // 15 minutes
export const REFRESH_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const CSRF_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const OAUTH_STATE_MAX_AGE_MS = 15 * 60 * 1000;

export const LEGACY_TOKEN_COOKIE = 'token';

/**
 * `__Host-` cookies strictly require `Secure: true`, `Path: /`, and NO `Domain`.
 * In non-production plain HTTP local dev/tests we drop the `__Host-` prefix so HTTP
 * clients work cleanly while keeping identical `Path=/`, no `Domain`, and `SameSite=Lax`.
 */
export function useHostCookiePrefix(): boolean {
  return env.NODE_ENV === 'production';
}

export function getCookieNames() {
  const prefix = useHostCookiePrefix() ? '__Host-' : '';
  return {
    access: `${prefix}kando_access`,
    refresh: `${prefix}kando_refresh`,
    csrf: `${prefix}kando_csrf`,
    oauthState: `${prefix}kando_oauth_state`,
  };
}

/** Shared base attributes: Path=/ (never path-scoped), no Domain, SameSite=Lax. */
export function buildCookieOptions(maxAge?: number, options?: { httpOnly?: boolean }): CookieOptions {
  const opts: CookieOptions = {
    httpOnly: options?.httpOnly ?? true,
    secure: useHostCookiePrefix(),
    sameSite: 'lax',
    path: '/',
  };
  if (typeof maxAge === 'number') {
    opts.maxAge = maxAge;
  }
  return opts;
}

export function setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
  const names = getCookieNames();
  res.cookie(names.access, accessToken, buildCookieOptions(ACCESS_TOKEN_MAX_AGE_MS, { httpOnly: true }));
  res.cookie(names.refresh, refreshToken, buildCookieOptions(REFRESH_TOKEN_MAX_AGE_MS, { httpOnly: true }));
  // Explicitly expire legacy 7-day `token` cookie on any fresh auth/refresh response.
  res.clearCookie(LEGACY_TOKEN_COOKIE, buildCookieOptions(undefined, { httpOnly: true }));
}

export function clearAuthCookies(res: Response): void {
  const names = getCookieNames();
  const clearOpts = buildCookieOptions(undefined, { httpOnly: true });
  res.clearCookie(names.access, clearOpts);
  res.clearCookie(names.refresh, clearOpts);
  res.clearCookie(LEGACY_TOKEN_COOKIE, clearOpts);
  // Also clear non-prefixed variants if testing/migrating cleanly
  res.clearCookie('kando_access', { path: '/' });
  res.clearCookie('kando_refresh', { path: '/' });
}
