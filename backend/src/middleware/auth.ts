import { Request, Response, NextFunction } from 'express';
import { AppError } from './errorHandler.js';
import { getCookieNames } from '../config/cookies.js';
import { isSessionFamilyActive, verifyAccessJwt } from '../services/sessionService.js';

export interface AuthPayload {
  userId: string;
  email: string;
  familyId: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

/**
 * Requires a valid short-lived access token in the HttpOnly access cookie backed by an
 * active (non-revoked) session family. Legacy `token` cookies and Bearer tokens are ignored/rejected.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const { access: accessCookieName } = getCookieNames();
  const accessToken = req.cookies?.[accessCookieName];

  if (!accessToken || typeof accessToken !== 'string') {
    next(new AppError(401, 'Authentication required', 'AUTH_REQUIRED'));
    return;
  }

  const payload = verifyAccessJwt(accessToken);
  if (!payload) {
    next(new AppError(401, 'Invalid or expired session', 'INVALID_TOKEN'));
    return;
  }

  try {
    const active = await isSessionFamilyActive(payload.fid);
    if (!active) {
      next(new AppError(401, 'Session has been revoked', 'SESSION_REVOKED'));
      return;
    }

    req.user = {
      userId: payload.userId,
      email: payload.email,
      familyId: payload.fid,
    };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Optional auth middleware for public routes that enhance responses when logged in.
 * Rejects/ignores legacy `token` cookies cleanly.
 */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const { access: accessCookieName } = getCookieNames();
  const accessToken = req.cookies?.[accessCookieName];

  if (!accessToken || typeof accessToken !== 'string') {
    next();
    return;
  }

  const payload = verifyAccessJwt(accessToken);
  if (!payload) {
    next();
    return;
  }

  try {
    const active = await isSessionFamilyActive(payload.fid);
    if (active) {
      req.user = {
        userId: payload.userId,
        email: payload.email,
        familyId: payload.fid,
      };
    }
  } catch {
    // Non-fatal for optionalAuth
  }
  next();
}
