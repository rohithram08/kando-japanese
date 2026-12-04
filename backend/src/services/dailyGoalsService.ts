import { v4 as uuidv4 } from 'uuid';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  learningAttempts,
  senseiConversations,
  userDailyGoals,
  userKanjiProgress,
  userLessonProgress,
  users,
} from '../db/schema.js';
import { AppError } from '../middleware/errorHandler.js';

export interface DailyGoalTargets {
  lesson: number;
  review: number;
  kanji: number;
  chat: number;
}

export interface DailyGoalProgress {
  lesson: number;
  review: number;
  kanji: number;
  chat: number;
}

export const GOAL_LIMITS = {
  lesson: { min: 1, max: 10, default: 1 },
  review: { min: 5, max: 200, default: 10 },
  kanji: { min: 1, max: 50, default: 5 },
  chat: { min: 1, max: 30, default: 1 },
} as const;

export const DEFAULT_DAILY_TARGETS: DailyGoalTargets = {
  lesson: GOAL_LIMITS.lesson.default,
  review: GOAL_LIMITS.review.default,
  kanji: GOAL_LIMITS.kanji.default,
  chat: GOAL_LIMITS.chat.default,
};

/** Validates whether a string is a canonical/supported IANA time zone identifier. */
export function isValidIanaTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function resolveValidTimezone(tz?: string | null): string {
  if (isValidIanaTimezone(tz)) return tz.trim();
  return 'UTC';
}

function getTimeZoneOffsetMs(utcInstant: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(utcInstant);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const asUtcMs = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour === '24' ? '0' : map.hour),
    Number(map.minute),
    Number(map.second),
  );
  return asUtcMs - utcInstant.getTime();
}

/** Converts YYYY-MM-DD 00:00:00 in `timeZone` into the exact UTC Date instant (handles DST transitions). */
export function localMidnightToUtc(dayKey: string, timeZone: string): Date {
  const [y, m, d] = dayKey.split('-').map(Number);
  const guessMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  const offset1 = getTimeZoneOffsetMs(new Date(guessMs), timeZone);
  const refined1 = guessMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(refined1), timeZone);
  return new Date(guessMs - offset2);
}

function formatDayKeyInZone(instant: Date, timeZone: string): string {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return dtf.format(instant);
}

function nextCalendarDayKey(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

/** Returns the user's current local day key and exact UTC `[startUtc, endUtc)` bounds for local midnight. */
export function getLocalDayWindow(now: Date = new Date(), rawTimezone?: string | null): {
  dayKey: string;
  timezone: string;
  startUtc: Date;
  endUtc: Date;
} {
  const timezone = resolveValidTimezone(rawTimezone);
  const dayKey = formatDayKeyInZone(now, timezone);
  const startUtc = localMidnightToUtc(dayKey, timezone);
  const endUtc = localMidnightToUtc(nextCalendarDayKey(dayKey), timezone);
  return { dayKey, timezone, startUtc, endUtc };
}

export function validateGoalTargets(input: Partial<DailyGoalTargets>): DailyGoalTargets {
  const merged = { ...DEFAULT_DAILY_TARGETS, ...input };
  const result: DailyGoalTargets = { ...DEFAULT_DAILY_TARGETS };
  for (const key of ['lesson', 'review', 'kanji', 'chat'] as const) {
    const val = Number(merged[key]);
    const bounds = GOAL_LIMITS[key];
    if (!Number.isInteger(val) || val < bounds.min || val > bounds.max) {
      throw new AppError(
        400,
        `Goal target for ${key} must be an integer between ${bounds.min} and ${bounds.max}`,
        'INVALID_GOAL_TARGET',
      );
    }
    result[key] = val;
  }
  return result;
}

function parseTargetsSafe(raw?: string | null): DailyGoalTargets {
  if (!raw) return { ...DEFAULT_DAILY_TARGETS };
  try {
    const parsed = JSON.parse(raw) as Partial<DailyGoalTargets>;
    return validateGoalTargets(parsed);
  } catch {
    return { ...DEFAULT_DAILY_TARGETS };
  }
}

async function getUserTimezone(userId: string): Promise<string> {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { timezone: true },
  });
  return resolveValidTimezone(user?.timezone);
}

/**
 * Computes daily goal progress strictly from server-recorded activity tables
 * within the user's local midnight window `[startUtc, endUtc)`.
 */
async function computeServerGoalProgress(userId: string, startUtc: Date, endUtc: Date): Promise<DailyGoalProgress> {
  const [lessonRows, reviewRows, kanjiRows, chatRows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)` })
      .from(userLessonProgress)
      .where(
        and(
          eq(userLessonProgress.userId, userId),
          eq(userLessonProgress.status, 'completed'),
          gte(userLessonProgress.completedAt, startUtc),
          lt(userLessonProgress.completedAt, endUtc),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)` })
      .from(learningAttempts)
      .where(
        and(
          eq(learningAttempts.userId, userId),
          gte(learningAttempts.createdAt, startUtc),
          lt(learningAttempts.createdAt, endUtc),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)` })
      .from(userKanjiProgress)
      .where(
        and(
          eq(userKanjiProgress.userId, userId),
          gte(userKanjiProgress.lastReviewedAt, startUtc),
          lt(userKanjiProgress.lastReviewedAt, endUtc),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)` })
      .from(senseiConversations)
      .where(
        and(
          eq(senseiConversations.userId, userId),
          eq(senseiConversations.role, 'user'),
          gte(senseiConversations.createdAt, startUtc),
          lt(senseiConversations.createdAt, endUtc),
        ),
      ),
  ]);

  return {
    lesson: Number(lessonRows[0]?.count ?? 0),
    review: Number(reviewRows[0]?.count ?? 0),
    kanji: Number(kanjiRows[0]?.count ?? 0),
    chat: Number(chatRows[0]?.count ?? 0),
  };
}

export async function getDailyGoalsState(userId: string, now: Date = new Date()) {
  const rawTz = await getUserTimezone(userId);
  const { dayKey, timezone, startUtc, endUtc } = getLocalDayWindow(now, rawTz);

  const [todayRow, latestRow, progress] = await Promise.all([
    db.query.userDailyGoals.findFirst({
      where: and(eq(userDailyGoals.userId, userId), eq(userDailyGoals.dayKey, dayKey)),
    }),
    db.query.userDailyGoals.findFirst({
      where: eq(userDailyGoals.userId, userId),
      orderBy: [desc(userDailyGoals.dayKey)],
    }),
    computeServerGoalProgress(userId, startUtc, endUtc),
  ]);

  const targets = todayRow
    ? parseTargetsSafe(todayRow.targetsJson)
    : latestRow
      ? parseTargetsSafe(latestRow.targetsJson)
      : { ...DEFAULT_DAILY_TARGETS };

  const completedIds = (['lesson', 'review', 'kanji', 'chat'] as const).filter(
    (k) => progress[k] >= targets[k],
  );

  return {
    dayKey,
    timezone,
    targets,
    limits: GOAL_LIMITS,
    progress,
    completedIds,
    allDone: completedIds.length === 4,
    dismissed: Boolean(todayRow?.dismissedAt),
    dismissedAt: todayRow?.dismissedAt ?? null,
  };
}

export async function updateDailyGoalTargets(
  userId: string,
  partialTargets: Partial<DailyGoalTargets>,
  now: Date = new Date(),
) {
  const state = await getDailyGoalsState(userId, now);
  const nextTargets = validateGoalTargets({ ...state.targets, ...partialTargets });
  const targetsJson = JSON.stringify(nextTargets);

  const existing = await db.query.userDailyGoals.findFirst({
    where: and(eq(userDailyGoals.userId, userId), eq(userDailyGoals.dayKey, state.dayKey)),
  });

  if (existing) {
    await db
      .update(userDailyGoals)
      .set({ targetsJson, updatedAt: now })
      .where(eq(userDailyGoals.id, existing.id));
  } else {
    await db.insert(userDailyGoals).values({
      id: uuidv4(),
      userId,
      dayKey: state.dayKey,
      targetsJson,
      dismissedAt: null,
      updatedAt: now,
    });
  }

  return getDailyGoalsState(userId, now);
}

export async function dismissDailyGoalsForToday(userId: string, now: Date = new Date()) {
  const state = await getDailyGoalsState(userId, now);
  const targetsJson = JSON.stringify(state.targets);

  const existing = await db.query.userDailyGoals.findFirst({
    where: and(eq(userDailyGoals.userId, userId), eq(userDailyGoals.dayKey, state.dayKey)),
  });

  if (existing) {
    await db
      .update(userDailyGoals)
      .set({ dismissedAt: existing.dismissedAt ?? now, updatedAt: now })
      .where(eq(userDailyGoals.id, existing.id));
  } else {
    await db.insert(userDailyGoals).values({
      id: uuidv4(),
      userId,
      dayKey: state.dayKey,
      targetsJson,
      dismissedAt: now,
      updatedAt: now,
    });
  }

  return getDailyGoalsState(userId, now);
}
