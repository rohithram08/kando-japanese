import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { retryPendingEmails } from '../services/emailService.js';

export const internalRouter = Router();

function verifyCronSecret(headerValue: string | undefined): boolean {
  if (!env.CRON_SECRET || !headerValue) return false;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const a = Buffer.from(match[1], 'utf8');
  const b = Buffer.from(env.CRON_SECRET, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Scheduled retry endpoint (triggered by Vercel Cron / external cron runner).
 * Protected via CRON_SECRET bearer header; never callable anonymously.
 */
async function handleRetryEmails(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) {
  try {
    const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : undefined;
    if (!verifyCronSecret(authHeader)) {
      throw new AppError(401, 'Unauthorized cron invocation', 'CRON_UNAUTHORIZED');
    }
    const summary = await retryPendingEmails();
    res.json({ ok: true, ...summary });
  } catch (err) {
    next(err);
  }
}

internalRouter.get('/cron/retry-emails', handleRetryEmails);
internalRouter.post('/cron/retry-emails', handleRetryEmails);
