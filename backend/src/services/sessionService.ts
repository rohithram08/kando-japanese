import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { authRefreshTokens, authSessions, users } from '../db/schema.js';
import { env, getJwtVerificationSecrets } from '../config/env.js';
import { REFRESH_TOKEN_MAX_AGE_MS } from '../config/cookies.js';

export interface AccessTokenPayload {
  sub: string;
  userId: string;
  email: string;
  fid: string; // session family id
  typ: 'access';
}

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function getAffectedRows(result: unknown): number {
  const header: any = Array.isArray(result) ? result[0] : result;
  return Number(header?.affectedRows ?? header?.rowsAffected ?? 0);
}

function secretKeyId(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

export function signAccessToken(userId: string, email: string, familyId: string): string {
  const payload: AccessTokenPayload = {
    sub: userId,
    userId,
    email,
    fid: familyId,
    typ: 'access',
  };
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: (env.ACCESS_TOKEN_EXPIRES_IN || '15m') as jwt.SignOptions['expiresIn'],
    keyid: secretKeyId(env.JWT_SECRET),
  });
}

/**
 * Verifies an access JWT against the active JWT_SECRET and any JWT_PREVIOUS_SECRETS
 * so rotating keys does not immediately lock out active users.
 */
export function verifyAccessJwt(token: string): AccessTokenPayload | null {
  const secrets = getJwtVerificationSecrets();
  for (const secret of secrets) {
    try {
      const decoded = jwt.verify(token, secret) as Partial<AccessTokenPayload> | null;
      if (
        decoded &&
        decoded.typ === 'access' &&
        typeof decoded.userId === 'string' &&
        typeof decoded.email === 'string' &&
        typeof decoded.fid === 'string'
      ) {
        return decoded as AccessTokenPayload;
      }
      // Explicitly reject legacy JWTs without typ='access' and fid (e.g., old 7d `token` cookies)
      return null;
    } catch (err: any) {
      if (err?.name === 'TokenExpiredError') {
        return null;
      }
      // Invalid signature with this key: try previous rotation keys
    }
  }
  return null;
}

export async function isSessionFamilyActive(familyId: string): Promise<boolean> {
  const session = await db.query.authSessions.findFirst({
    where: and(eq(authSessions.familyId, familyId), isNull(authSessions.revokedAt)),
    columns: { familyId: true },
  });
  return Boolean(session);
}

export interface IssuedSession {
  familyId: string;
  accessToken: string;
  refreshToken: string;
}

export async function createSession(params: {
  userId: string;
  email: string;
  userAgent?: string | null;
  ip?: string | null;
}): Promise<IssuedSession> {
  const now = new Date();
  const familyId = uuidv4();
  const tokenId = uuidv4();
  const rawRefresh = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawRefresh);
  const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_MAX_AGE_MS);

  await db.insert(authSessions).values({
    familyId,
    userId: params.userId,
    userAgent: params.userAgent ? params.userAgent.slice(0, 250) : null,
    ipHash: params.ip ? sha256Hex(params.ip) : null,
  });

  await db.insert(authRefreshTokens).values({
    id: tokenId,
    familyId,
    userId: params.userId,
    tokenHash,
    expiresAt,
  });

  const accessToken = signAccessToken(params.userId, params.email, familyId);
  return { familyId, accessToken, refreshToken: rawRefresh };
}

export async function revokeSessionFamily(familyId: string, reason: string): Promise<void> {
  const now = new Date();
  await db
    .update(authSessions)
    .set({ revokedAt: now, revokeReason: reason })
    .where(and(eq(authSessions.familyId, familyId), isNull(authSessions.revokedAt)));
  await db
    .update(authRefreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(authRefreshTokens.familyId, familyId), isNull(authRefreshTokens.revokedAt)));
}

export async function revokeAllUserSessions(userId: string, reason: string): Promise<void> {
  const now = new Date();
  await db
    .update(authSessions)
    .set({ revokedAt: now, revokeReason: reason })
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)));
  await db
    .update(authRefreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(authRefreshTokens.userId, userId), isNull(authRefreshTokens.revokedAt)));
}

export type RotateResult =
  | { status: 'ok'; userId: string; familyId: string; accessToken: string; refreshToken: string }
  | { status: 'invalid' | 'expired' | 'reuse_detected' };

export async function rotateRefreshToken(rawRefreshToken: string): Promise<RotateResult> {
  if (!rawRefreshToken || typeof rawRefreshToken !== 'string') {
    return { status: 'invalid' };
  }

  const tokenHash = sha256Hex(rawRefreshToken);
  const tokenRow = await db.query.authRefreshTokens.findFirst({
    where: eq(authRefreshTokens.tokenHash, tokenHash),
  });

  if (!tokenRow) {
    return { status: 'invalid' };
  }

  const session = await db.query.authSessions.findFirst({
    where: eq(authSessions.familyId, tokenRow.familyId),
  });

  // Refresh-token reuse detection: presenting any already-used, replaced, or revoked token
  // immediately revokes the entire token family across all devices holding that lineage.
  if (
    !session ||
    session.revokedAt !== null ||
    tokenRow.revokedAt !== null ||
    tokenRow.usedAt !== null ||
    tokenRow.replacedById !== null
  ) {
    await revokeSessionFamily(tokenRow.familyId, 'reuse_detected');
    return { status: 'reuse_detected' };
  }

  const now = new Date();
  if (new Date(tokenRow.expiresAt).getTime() <= now.getTime()) {
    await db
      .update(authRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(authRefreshTokens.id, tokenRow.id), isNull(authRefreshTokens.revokedAt)));
    return { status: 'expired' };
  }

  const newTokenId = uuidv4();
  const newRawRefresh = randomBytes(32).toString('base64url');
  const newTokenHash = sha256Hex(newRawRefresh);
  const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_MAX_AGE_MS);

  // Atomic claim prevents parallel double-refresh race from issuing two live siblings
  const claimResult = await db
    .update(authRefreshTokens)
    .set({ usedAt: now, replacedById: newTokenId })
    .where(
      and(
        eq(authRefreshTokens.id, tokenRow.id),
        isNull(authRefreshTokens.usedAt),
        isNull(authRefreshTokens.revokedAt),
        isNull(authRefreshTokens.replacedById),
      ),
    );

  if (getAffectedRows(claimResult) !== 1) {
    await revokeSessionFamily(tokenRow.familyId, 'reuse_detected');
    return { status: 'reuse_detected' };
  }

  const user = await db.query.users.findFirst({
    where: eq(users.id, tokenRow.userId),
    columns: { id: true, email: true },
  });
  if (!user) {
    await revokeSessionFamily(tokenRow.familyId, 'user_missing');
    return { status: 'invalid' };
  }

  await db.insert(authRefreshTokens).values({
    id: newTokenId,
    familyId: tokenRow.familyId,
    userId: tokenRow.userId,
    tokenHash: newTokenHash,
    expiresAt,
  });

  await db
    .update(authSessions)
    .set({ lastUsedAt: sql`NOW()` })
    .where(eq(authSessions.familyId, tokenRow.familyId));

  const accessToken = signAccessToken(user.id, user.email, tokenRow.familyId);
  return {
    status: 'ok',
    userId: user.id,
    familyId: tokenRow.familyId,
    accessToken,
    refreshToken: newRawRefresh,
  };
}
