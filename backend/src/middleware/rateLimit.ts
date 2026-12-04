import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

export const generalLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.NODE_ENV === 'production' ? env.RATE_LIMIT_MAX_REQUESTS : 10000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many requests, please try again later', code: 'RATE_LIMITED' } },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: env.NODE_ENV === 'production' ? 10 : 200, // higher limit in dev/test
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many auth attempts, please try again later', code: 'AUTH_RATE_LIMITED' } },
});

export const aiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'AI rate limit reached, please wait', code: 'AI_RATE_LIMITED' } },
});

/** Follow / unfollow / directory browsing: generous for humans, tight for scripts. */
export const socialLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: env.NODE_ENV === 'production' ? 60 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many requests, slow down a little', code: 'SOCIAL_RATE_LIMITED' } },
});

/** Per-user rate limiter for progress, SRS review, and kanji endpoints (Checkpoint B3). */
export const progressUserLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: () => env.PROGRESS_RATE_LIMIT_PER_MIN,
  keyGenerator: (req: any) => req.user?.userId || req.ip || 'anon',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false, ip: false },
  message: { error: { message: 'Too many progress updates, please slow down', code: 'PROGRESS_RATE_LIMITED' } },
});
