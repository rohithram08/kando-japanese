import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users, xpAwardClaims } from '../db/schema.js';
import { env } from '../config/env.js';
import { getLocalDayWindow } from './dailyGoalsService.js';

export interface ClaimIdempotentXpParams {
  userId: string;
  claimKey: string;
  source: string;
  rawXp: number;
  dayKey: string;
}

export interface ClaimIdempotentXpResult {
  awardedXp: number;
  duplicate: boolean;
  capped: boolean;
}

/**
 * Seam for unit tests that mock Drizzle without SQL transaction/execute support.
 * Production always uses `defaultXpIntegrityStore` (no fallback/bypass path).
 */
export interface XpIntegrityStore {
  getUserTimezone(userId: string): Promise<string | null | undefined>;
  claimXp(params: ClaimIdempotentXpParams): Promise<ClaimIdempotentXpResult>;
}

export function isDuplicateKeyError(err: unknown): boolean {
  const visited = new Set<unknown>();
  let cur: any = err;
  while (cur && typeof cur === 'object' && !visited.has(cur)) {
    visited.add(cur);
    if (cur.errno === 1062 || cur.code === 'ER_DUP_ENTRY') {
      return true;
    }
    if (
      (cur.errcode === 1555 || cur.errcode === 2067 || cur.code === 'ERR_SQLITE_ERROR') &&
      /UNIQUE constraint failed/i.test(String(cur.message ?? ''))
    ) {
      return true;
    }
    if (/Duplicate entry/i.test(String(cur.message ?? ''))) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

const defaultXpIntegrityStore: XpIntegrityStore = {
  async getUserTimezone(userId: string) {
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { timezone: true },
    });
    return user?.timezone;
  },

  async claimXp(params: ClaimIdempotentXpParams): Promise<ClaimIdempotentXpResult> {
    const rawXp = Math.max(0, Math.floor(params.rawXp));
    if (rawXp <= 0) {
      return { awardedXp: 0, duplicate: false, capped: false };
    }

    return db.transaction(async (tx) => {
      // Lock the user row so concurrent XP claims for the same user serialize
      // before reading the daily sum and inserting into xp_award_claims.
      await tx.execute(sql`SELECT id FROM users WHERE id = ${params.userId} FOR UPDATE`);

      const sumRows = await tx
        .select({ total: sql<number>`coalesce(sum(${xpAwardClaims.xpAwarded}), 0)` })
        .from(xpAwardClaims)
        .where(and(eq(xpAwardClaims.userId, params.userId), eq(xpAwardClaims.dayKey, params.dayKey)));

      const usedToday = Number(sumRows[0]?.total ?? 0);
      const remaining = Math.max(0, env.DAILY_XP_CAP - usedToday);
      const toAward = Math.min(rawXp, remaining);

      try {
        await tx.execute(sql`
          INSERT INTO xp_award_claims (claim_key, user_id, source, xp_awarded, day_key)
          VALUES (${params.claimKey}, ${params.userId}, ${params.source}, ${toAward}, ${params.dayKey})
        `);
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          return { awardedXp: 0, duplicate: true, capped: false };
        }
        throw err;
      }

      return {
        awardedXp: toAward,
        duplicate: false,
        capped: toAward < rawXp,
      };
    });
  },
};

let activeStore: XpIntegrityStore = defaultXpIntegrityStore;

export function setXpIntegrityStoreForTesting(store: XpIntegrityStore | null): void {
  activeStore = store ?? defaultXpIntegrityStore;
}

export async function getUserDbDayKey(
  userId: string,
  now: Date = new Date(),
): Promise<{ dayKey: string; timezone: string }> {
  const tz = await activeStore.getUserTimezone(userId);
  const win = getLocalDayWindow(now, tz);
  return { dayKey: win.dayKey, timezone: win.timezone };
}

/**
 * Atomically claims an idempotent XP award key and enforces the per-user daily XP cap.
 * Duplicate replays (same claimKey) always receive 0 XP even under concurrent requests.
 */
export async function claimIdempotentXp(params: ClaimIdempotentXpParams): Promise<ClaimIdempotentXpResult> {
  return activeStore.claimXp(params);
}
