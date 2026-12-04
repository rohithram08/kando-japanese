import { createHash, randomBytes } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { passwordResetTokens, users } from '../db/schema.js';
import { hashPassword } from './passwordService.js';
import { revokeAllUserSessions, sha256Hex } from './sessionService.js';

export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // Strictly 30 minutes

function getAffectedRows(result: unknown): number {
  const header: any = Array.isArray(result) ? result[0] : result;
  return Number(header?.affectedRows ?? header?.rowsAffected ?? 0);
}

export async function invalidateUserResetTokens(
  userId: string,
  reason: 'superseded' | 'password_changed' | 'reset_completed',
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(passwordResetTokens)
    .set({ invalidatedAt: now, invalidatedReason: reason })
    .where(
      and(
        eq(passwordResetTokens.userId, userId),
        isNull(passwordResetTokens.usedAt),
        isNull(passwordResetTokens.invalidatedAt),
      ),
    );
}

/**
 * Generates a single-use random token, stores ONLY its SHA-256 hash in DB with 30-min expiry,
 * and invalidates any previously unconsumed tokens issued for this user.
 */
export async function issuePasswordResetToken(
  userId: string,
  now: Date = new Date(),
): Promise<{ rawToken: string; expiresAt: Date }> {
  await invalidateUserResetTokens(userId, 'superseded', now);

  const id = uuidv4();
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const expiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_MS);

  await db.insert(passwordResetTokens).values({
    id,
    userId,
    tokenHash,
    expiresAt,
  });

  return { rawToken, expiresAt };
}

/**
 * Performs comparable CPU hash/token work when an email does not exist so the request handler
 * has uniform work regardless of account existence.
 */
export async function executeDummyResetWork(email: string): Promise<void> {
  const dummy = randomBytes(32).toString('base64url');
  createHash('sha256').update(`${email}:${dummy}`).digest('hex');
}

export type ConsumeResetResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'invalid_or_expired' };

export async function consumePasswordResetTokenAndUpdatePassword(params: {
  rawToken: string;
  newPassword: string;
  now?: Date;
}): Promise<ConsumeResetResult> {
  const now = params.now ?? new Date();
  if (!params.rawToken || typeof params.rawToken !== 'string') {
    return { ok: false, reason: 'invalid_or_expired' };
  }

  const tokenHash = sha256Hex(params.rawToken);
  const tokenRow = await db.query.passwordResetTokens.findFirst({
    where: and(
      eq(passwordResetTokens.tokenHash, tokenHash),
      isNull(passwordResetTokens.usedAt),
      isNull(passwordResetTokens.invalidatedAt),
      gt(passwordResetTokens.expiresAt, now),
    ),
  });

  if (!tokenRow) {
    return { ok: false, reason: 'invalid_or_expired' };
  }

  // Atomic claim guarantees strict single-use even under concurrent submissions
  const claim = await db
    .update(passwordResetTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(passwordResetTokens.id, tokenRow.id),
        isNull(passwordResetTokens.usedAt),
        isNull(passwordResetTokens.invalidatedAt),
        gt(passwordResetTokens.expiresAt, now),
      ),
    );

  if (getAffectedRows(claim) !== 1) {
    return { ok: false, reason: 'invalid_or_expired' };
  }

  const newHash = await hashPassword(params.newPassword);
  await db
    .update(users)
    .set({ passwordHash: newHash, updatedAt: now })
    .where(eq(users.id, tokenRow.userId));

  // Invalidate any remaining tokens and revoke EVERY refresh-token session family for this user
  await invalidateUserResetTokens(tokenRow.userId, 'reset_completed', now);
  await revokeAllUserSessions(tokenRow.userId, 'password_reset');

  return { ok: true, userId: tokenRow.userId };
}
