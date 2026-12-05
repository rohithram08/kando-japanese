import { env } from '../../config/env.js';
import type { ClaimIdempotentXpParams, ClaimIdempotentXpResult, XpIntegrityStore } from '../xpIntegrityService.js';

export interface InMemoryXpIntegrityStore extends XpIntegrityStore {
  seedClaim(claimKey: string): void;
}

/**
 * In-memory test double for unit tests that mock Drizzle `db` without SQL execution.
 */
export function createInMemoryXpIntegrityStore(timezone: string = 'UTC'): InMemoryXpIntegrityStore {
  const claims = new Set<string>();
  const usedByUserDay = new Map<string, number>();

  return {
    seedClaim(claimKey: string) {
      claims.add(claimKey);
    },
    async getUserTimezone() {
      return timezone;
    },
    async claimXp(params: ClaimIdempotentXpParams): Promise<ClaimIdempotentXpResult> {
      const rawXp = Math.max(0, Math.floor(params.rawXp));
      if (rawXp <= 0) {
        return { awardedXp: 0, duplicate: false, capped: false };
      }
      if (claims.has(params.claimKey)) {
        return { awardedXp: 0, duplicate: true, capped: false };
      }
      const userDayKey = `${params.userId}:${params.dayKey}`;
      const used = usedByUserDay.get(userDayKey) ?? 0;
      const remaining = Math.max(0, env.DAILY_XP_CAP - used);
      const toAward = Math.min(rawXp, remaining);
      claims.add(params.claimKey);
      usedByUserDay.set(userDayKey, used + toAward);
      return {
        awardedXp: toAward,
        duplicate: false,
        capped: toAward < rawXp,
      };
    },
  };
}
