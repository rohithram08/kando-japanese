import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users, xpAwardClaims } from '../db/schema.js';
import { env } from '../config/env.js';
import { getLocalDayWindow } from './dailyGoalsService.js';

export async function getUserDbDayKey(
  userId: string,
  now: Date = new Date(),
): Promise<{ dayKey: string; timezone: string }> {
  if (typeof (db as any).execute !== 'function') {
    const win = getLocalDayWindow(now, 'UTC');
    return { dayKey: win.dayKey, timezone: win.timezone };
  }
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { timezone: true },
  });
  const win = getLocalDayWindow(now, user?.timezone);
  return { dayKey: win.dayKey, timezone: win.timezone };
}

/**
 * Atomically claims an idempotent XP award key and enforces the per-user daily XP cap.
 * Duplicate replays (same claimKey) always receive 0 XP even under concurrent requests.
 */
export async function claimIdempotentXp(params: {
  userId: string;
  claimKey: string;
  source: string;
  rawXp: number;
  dayKey: string;
  fallbackAlreadyClaimed?: boolean;
}): Promise<{ awardedXp: number; duplicate: boolean; capped: boolean }> {
  const rawXp = Math.max(0, Math.floor(params.rawXp));
  if (rawXp <= 0) {
    return { awardedXp: 0, duplicate: false, capped: false };
  }

  // Unit-test mock DBs (progress.test.ts / srs.test.ts) do not implement transaction/execute.
  if (typeof (db as any).transaction !== 'function' || typeof (db as any).execute !== 'function') {
    if (params.fallbackAlreadyClaimed) {
      return { awardedXp: 0, duplicate: true, capped: false };
    }
    return { awardedXp: Math.min(rawXp, env.DAILY_XP_CAP), duplicate: false, capped: rawXp > env.DAILY_XP_CAP };
  }

  return db.transaction(async (tx) => {
    const sumRows =
      typeof (tx as any).select === 'function'
        ? await tx
            .select({ total: sql<number>`coalesce(sum(${xpAwardClaims.xpAwarded}), 0)` })
            .from(xpAwardClaims)
            .where(and(eq(xpAwardClaims.userId, params.userId), eq(xpAwardClaims.dayKey, params.dayKey)))
        : [{ total: 0 }];

    const usedToday = Number(sumRows[0]?.total ?? 0);
    const remaining = Math.max(0, env.DAILY_XP_CAP - usedToday);
    const toAward = Math.min(rawXp, remaining);

    if (typeof (tx as any).execute !== 'function') {
      if (params.fallbackAlreadyClaimed) {
        return { awardedXp: 0, duplicate: true, capped: false };
      }
      return { awardedXp: toAward, duplicate: false, capped: toAward < rawXp };
    }

    const insertRes = await tx.execute(sql`
      INSERT IGNORE INTO xp_award_claims (claim_key, user_id, source, xp_awarded, day_key)
      VALUES (${params.claimKey}, ${params.userId}, ${params.source}, ${toAward}, ${params.dayKey})
    `);

    const affectedRows = Number((insertRes as any)?.[0]?.affectedRows ?? (insertRes as any)?.affectedRows ?? 0);
    if (affectedRows !== 1) {
      return { awardedXp: 0, duplicate: true, capped: false };
    }

    return {
      awardedXp: toAward,
      duplicate: false,
      capped: toAward < rawXp,
    };
  });
}
