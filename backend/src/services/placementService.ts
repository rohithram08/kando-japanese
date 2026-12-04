import { randomInt } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { placementAttempts, placementQuestions, users } from '../db/schema.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/errorHandler.js';
import { getLocalDayWindow } from './dailyGoalsService.js';

export const PLACEMENT_TARGET_LEVELS = ['N4', 'N3', 'N2', 'N1'] as const;
export type PlacementTargetLevel = (typeof PLACEMENT_TARGET_LEVELS)[number];

export const JLPT_LEVEL_ORDER = ['N5', 'N4', 'N3', 'N2', 'N1'] as const;
export type JlptLevel = (typeof JLPT_LEVEL_ORDER)[number];

function shuffleCrypto<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function getUnlockedLevelsFor(level: string): JlptLevel[] {
  const idx = JLPT_LEVEL_ORDER.indexOf(level as JlptLevel);
  if (idx === -1) return ['N5'];
  return JLPT_LEVEL_ORDER.slice(0, idx + 1);
}

export function higherJlptLevel(a: string | null | undefined, b: string): JlptLevel {
  const idxA = JLPT_LEVEL_ORDER.indexOf((a || 'N5') as JlptLevel);
  const idxB = JLPT_LEVEL_ORDER.indexOf(b as JlptLevel);
  return JLPT_LEVEL_ORDER[Math.max(idxA === -1 ? 0 : idxA, idxB === -1 ? 0 : idxB)];
}

function assertPlacementEnabled(): void {
  if (!env.PLACEMENT_ENABLED) {
    throw new AppError(
      503,
      'Placement testing is temporarily disabled by server configuration.',
      'PLACEMENT_DISABLED',
    );
  }
}

export async function getPlacementAvailability(userId: string, now: Date = new Date()) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { timezone: true, currentLevel: true, studyLevel: true },
  });
  const { dayKey } = getLocalDayWindow(now, user?.timezone);
  const todayAttempts = await db.query.placementAttempts.findMany({
    where: and(eq(placementAttempts.userId, userId), eq(placementAttempts.localDayKey, dayKey)),
  });

  const activeRows = await db.query.placementQuestions.findMany({
    where: eq(placementQuestions.isActive, true),
    columns: { id: true, targetLevel: true },
  });
  const countsByLevel: Record<string, number> = { N4: 0, N3: 0, N2: 0, N1: 0 };
  for (const r of activeRows) {
    if (r.targetLevel in countsByLevel) countsByLevel[r.targetLevel] += 1;
  }

  return {
    enabled: env.PLACEMENT_ENABLED,
    questionsPerAttempt: env.PLACEMENT_QUESTIONS_PER_ATTEMPT,
    passScore: env.PLACEMENT_PASS_SCORE,
    minPoolPerLevel: env.PLACEMENT_MIN_POOL_PER_LEVEL,
    cooldownMinutes: env.PLACEMENT_COOLDOWN_MINUTES,
    dailyCap: env.PLACEMENT_DAILY_CAP,
    minDurationSeconds: env.PLACEMENT_MIN_DURATION_SECONDS,
    attemptsToday: todayAttempts.length,
    remainingToday: Math.max(0, env.PLACEMENT_DAILY_CAP - todayAttempts.length),
    poolCounts: countsByLevel,
    currentLevel: user?.currentLevel || 'N5',
    studyLevel: user?.studyLevel || 'N5',
  };
}

export async function startPlacementAttempt(
  userId: string,
  targetLevel: PlacementTargetLevel,
  now: Date = new Date(),
) {
  assertPlacementEnabled();

  const pool = await db.query.placementQuestions.findMany({
    where: and(
      eq(placementQuestions.targetLevel, targetLevel),
      eq(placementQuestions.isActive, true),
    ),
  });

  if (pool.length < env.PLACEMENT_MIN_POOL_PER_LEVEL || pool.length < env.PLACEMENT_QUESTIONS_PER_ATTEMPT) {
    throw new AppError(
      503,
      `Placement question pool for ${targetLevel} is not ready yet.`,
      'PLACEMENT_POOL_INSUFFICIENT',
    );
  }

  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { timezone: true },
  });
  const { dayKey } = getLocalDayWindow(now, user?.timezone);

  const todayAttempts = await db.query.placementAttempts.findMany({
    where: and(eq(placementAttempts.userId, userId), eq(placementAttempts.localDayKey, dayKey)),
  });
  if (todayAttempts.length >= env.PLACEMENT_DAILY_CAP) {
    throw new AppError(
      429,
      `Daily placement attempt limit (${env.PLACEMENT_DAILY_CAP}) reached. Please try again tomorrow.`,
      'PLACEMENT_DAILY_CAP',
    );
  }

  if (env.PLACEMENT_COOLDOWN_MINUTES > 0) {
    const latestAttempt = await db.query.placementAttempts.findFirst({
      where: and(
        eq(placementAttempts.userId, userId),
        eq(placementAttempts.targetLevel, targetLevel),
      ),
      orderBy: [desc(placementAttempts.issuedAt)],
    });

    if (latestAttempt && latestAttempt.submittedAt && !latestAttempt.passed) {
      const submittedMs = new Date(latestAttempt.submittedAt).getTime();
      const cooldownEndMs = submittedMs + env.PLACEMENT_COOLDOWN_MINUTES * 60_000;
      if (now.getTime() < cooldownEndMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((cooldownEndMs - now.getTime()) / 1000));
        throw new AppError(
          429,
          `Please wait ${Math.ceil(retryAfterSeconds / 60)} minute(s) before retaking ${targetLevel}.`,
          'PLACEMENT_COOLDOWN',
          { retryAfterSeconds },
        );
      }
    }
  }

  const selected = shuffleCrypto(pool).slice(0, env.PLACEMENT_QUESTIONS_PER_ATTEMPT);
  const questionIds = selected.map((q) => q.id);
  const optionOrders: number[][] = [];

  const clientQuestions = selected.map((q) => {
    const rawOptions = JSON.parse(q.optionsJson) as string[];
    const order = shuffleCrypto(rawOptions.map((_, idx) => idx));
    optionOrders.push(order);
    return {
      id: q.id,
      category: q.category,
      question: q.question,
      questionRomaji: q.questionRomaji || '',
      options: order.map((origIdx) => rawOptions[origIdx]),
    };
  });

  const attemptId = uuidv4();
  await db.insert(placementAttempts).values({
    id: attemptId,
    userId,
    targetLevel,
    localDayKey: dayKey,
    questionIdsJson: JSON.stringify(questionIds),
    optionOrdersJson: JSON.stringify(optionOrders),
    answersJson: null,
    issuedAt: now,
    submittedAt: null,
    score: null,
    totalQuestions: selected.length,
    passed: null,
  });

  return {
    attemptId,
    targetLevel,
    totalQuestions: selected.length,
    passScore: env.PLACEMENT_PASS_SCORE,
    minDurationSeconds: env.PLACEMENT_MIN_DURATION_SECONDS,
    issuedAt: now.toISOString(),
    questions: clientQuestions,
  };
}

export async function submitPlacementAttempt(
  userId: string,
  attemptId: string,
  answers: number[],
  now: Date = new Date(),
) {
  assertPlacementEnabled();

  const attempt = await db.query.placementAttempts.findFirst({
    where: and(eq(placementAttempts.id, attemptId), eq(placementAttempts.userId, userId)),
  });

  if (!attempt) {
    throw new AppError(404, 'Placement attempt not found', 'PLACEMENT_ATTEMPT_NOT_FOUND');
  }

  if (attempt.submittedAt !== null) {
    throw new AppError(409, 'This placement attempt has already been submitted', 'PLACEMENT_ALREADY_SUBMITTED');
  }

  const elapsedSeconds = (now.getTime() - new Date(attempt.issuedAt).getTime()) / 1000;
  if (elapsedSeconds > env.PLACEMENT_ATTEMPT_EXPIRY_MINUTES * 60) {
    throw new AppError(
      410,
      'This placement attempt has expired. Please start a new attempt.',
      'PLACEMENT_ATTEMPT_EXPIRED',
    );
  }
  if (elapsedSeconds < env.PLACEMENT_MIN_DURATION_SECONDS) {
    throw new AppError(
      400,
      `Please take at least ${env.PLACEMENT_MIN_DURATION_SECONDS} seconds to complete the test.`,
      'PLACEMENT_TOO_FAST',
      { minimumSeconds: env.PLACEMENT_MIN_DURATION_SECONDS, elapsedSeconds: Math.floor(elapsedSeconds) },
    );
  }

  const questionIds = JSON.parse(attempt.questionIdsJson) as string[];
  const optionOrders = JSON.parse(attempt.optionOrdersJson) as number[][];
  if (!Array.isArray(answers) || answers.length !== questionIds.length) {
    throw new AppError(400, 'Answers array length does not match attempt questions', 'INVALID_ANSWERS');
  }

  const dbQuestions = await db.query.placementQuestions.findMany({
    where: eq(placementQuestions.targetLevel, attempt.targetLevel),
  });
  const byId = new Map(dbQuestions.map((q) => [q.id, q]));

  let score = 0;
  for (let idx = 0; idx < questionIds.length; idx++) {
    const q = byId.get(questionIds[idx]);
    if (!q) {
      throw new AppError(500, 'Placement question missing during grading', 'PLACEMENT_GRADING_ERROR');
    }
    const order = optionOrders[idx];
    const chosenDisplayIdx = Number(answers[idx]);
    if (!Number.isInteger(chosenDisplayIdx) || chosenDisplayIdx < 0 || chosenDisplayIdx >= order.length) {
      throw new AppError(400, `Invalid answer index at question ${idx + 1}`, 'INVALID_ANSWERS');
    }
    if (order[chosenDisplayIdx] === q.correctOptionIndex) {
      score += 1;
    }
  }

  const passed = score >= env.PLACEMENT_PASS_SCORE;

  const updatedUserLevels = await db.transaction(async (tx) => {
    const updateRes = await tx
      .update(placementAttempts)
      .set({
        answersJson: JSON.stringify(answers),
        submittedAt: now,
        score,
        passed,
      })
      .where(
        and(
          eq(placementAttempts.id, attempt.id),
          eq(placementAttempts.userId, userId),
          isNull(placementAttempts.submittedAt),
        ),
      );

    const affectedRows = Number((updateRes as any)?.[0]?.affectedRows ?? (updateRes as any)?.affectedRows ?? 0);
    if (affectedRows !== 1) {
      throw new AppError(409, 'This placement attempt has already been submitted', 'PLACEMENT_ALREADY_SUBMITTED');
    }

    const userRow = await tx.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { currentLevel: true, studyLevel: true },
    });

    let nextCurrent = (userRow?.currentLevel || 'N5') as JlptLevel;
    let nextStudy = (userRow?.studyLevel || 'N5') as JlptLevel;

    if (passed) {
      nextCurrent = higherJlptLevel(userRow?.currentLevel, attempt.targetLevel);
      nextStudy = higherJlptLevel(userRow?.studyLevel, attempt.targetLevel);
      await tx
        .update(users)
        .set({ currentLevel: nextCurrent, studyLevel: nextStudy })
        .where(eq(users.id, userId));
    }

    return {
      currentLevel: nextCurrent,
      studyLevel: nextStudy,
      unlockedLevels: getUnlockedLevelsFor(nextStudy),
    };
  });

  return {
    attemptId: attempt.id,
    targetLevel: attempt.targetLevel,
    score,
    totalQuestions: attempt.totalQuestions,
    passScore: env.PLACEMENT_PASS_SCORE,
    passed,
    ...updatedUserLevels,
  };
}
