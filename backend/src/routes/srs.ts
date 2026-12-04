import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { and, eq, lte, sql } from 'drizzle-orm';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errorHandler.js';
import { db } from '../db/index.js';
import { recordXpEvent } from '../services/xpLedger.js';
import { recordAttempts } from '../services/attemptService.js';
import { srsCards, users, userKanjiProgress, userVocabularyProgress } from '../db/schema.js';
import { getUserLevel, XP_REWARDS } from '../services/progressCalculator.js';
import { calculateStreak, recordActivity, getLocalDateString, resolveTimezone } from '../services/streakService.js';
import { progressUserLimiter } from '../middleware/rateLimit.js';
import { claimIdempotentXp, getUserDbDayKey } from '../services/xpIntegrityService.js';

export const srsRouter = Router();

// ─── GET /api/srs/due (requireAuth) ──────────────────────────────────────────
srsRouter.get('/due', requireAuth, async (req, res, next) => {
  try {
    const userId = req.user!.userId;
    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 100) : 20;
    // "Today" is the learner's local calendar day, not the server's UTC day.
    const tz = resolveTimezone(req.headers?.['x-timezone'] as string, undefined);
    const today = new Date(getLocalDateString(new Date(), tz));

    const cards = await db.query.srsCards.findMany({
      where: and(
        eq(srsCards.userId, userId),
        lte(srsCards.nextReviewDate, today),
      ),
      limit,
    });

    res.json({ cards });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/srs/cards (requireAuth) ────────────────────────────────────────
srsRouter.get('/cards', requireAuth, async (req, res, next) => {
  try {
    const userId = req.user!.userId;

    const cards = await db.query.srsCards.findMany({
      where: eq(srsCards.userId, userId),
    });

    res.json({ cards });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/srs/due/count (requireAuth) ────────────────────────────────────
srsRouter.get('/due/count', requireAuth, async (req, res, next) => {
  try {
    const userId = req.user!.userId;
    const tz = resolveTimezone(req.headers?.['x-timezone'] as string, undefined);
    const today = new Date(getLocalDateString(new Date(), tz));

    const result = await db.select({ count: sql<number>`cast(count(*) as unsigned)` })
      .from(srsCards)
      .where(and(
        eq(srsCards.userId, userId),
        lte(srsCards.nextReviewDate, today),
      ));

    res.json({ count: Number(result[0]?.count || 0) });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/srs/cards (requireAuth) ───────────────────────────────────────
const addCardSchema = z.object({
  body: z.object({
    cardType: z.enum(['vocabulary', 'kanji', 'kana']),
    cardRefId: z.string().min(1),
  }),
});

srsRouter.post('/cards', requireAuth, validate(addCardSchema), async (req, res, next) => {
  try {
    const userId = req.user!.userId;
    const { cardType, cardRefId } = req.body;
    const today = new Date(new Date().toISOString().split('T')[0]);

    // Check if card already exists
    const existing = await db.query.srsCards.findFirst({
      where: and(
        eq(srsCards.userId, userId),
        eq(srsCards.cardType, cardType),
        eq(srsCards.cardRefId, cardRefId),
      ),
    });

    if (existing) {
      res.json({ card: existing, message: 'Card already exists in SRS' });
      return;
    }

    const newId = uuidv4();
    await db.insert(srsCards).values({
      id: newId,
      userId,
      cardType,
      cardRefId,
      easeFactor: 2.5,
      intervalDays: 1,
      repetitions: 0,
      nextReviewDate: today,
      isMastered: false,
    });

    const card = await db.query.srsCards.findFirst({
      where: eq(srsCards.id, newId),
    });

    res.status(201).json({ card, message: 'Card added to SRS' });
  } catch (err) {
    next(err);
  }
});

// ─── PUT /api/srs/cards/:id/review (requireAuth) ────────────────────────────
const reviewSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
  body: z.object({
    quality: z.number().min(0).max(5),
    intervalMode: z.enum(['relaxed', 'balanced', 'intense']).optional(),
    // Optional telemetry for the adaptive insights (how long the answer took, which way it was tested).
    responseMs: z.number().int().min(0).max(600_000).optional(),
    modality: z.enum(['recall', 'recognition', 'listening', 'writing', 'reading']).optional(),
  }),
});

srsRouter.put('/cards/:id/review', requireAuth, progressUserLimiter, validate(reviewSchema), async (req, res, next) => {
  try {
    const userId = req.user!.userId;
    const { id } = req.params;
    const { quality, intervalMode = 'balanced', responseMs, modality } = req.body;

    const card = await db.query.srsCards.findFirst({
      where: and(
        eq(srsCards.id, id),
        eq(srsCards.userId, userId),
      ),
    });

    if (!card) {
      throw new AppError(404, 'SRS card not found', 'CARD_NOT_FOUND');
    }

    const { dayKey: todayStr, timezone: tz } = await getUserDbDayKey(userId);
    const lastReviewStr = card.lastReviewDate
      ? (card.lastReviewDate instanceof Date
          ? card.lastReviewDate.toISOString().split('T')[0]
          : String(card.lastReviewDate).split('T')[0])
      : null;
    const isAlreadyReviewedToday = lastReviewStr === todayStr;

    let { easeFactor, intervalDays, repetitions } = card;

    if (quality >= 3) {
      if (repetitions === 0) intervalDays = 1;
      else if (repetitions === 1) intervalDays = 6;
      else intervalDays = Math.round(intervalDays * easeFactor);
      repetitions += 1;
    } else {
      repetitions = 0;
      intervalDays = 1;
    }

    easeFactor = Math.max(
      1.3,
      easeFactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)),
    );

    const multipliers: Record<string, number> = { relaxed: 1.3, balanced: 1.0, intense: 0.65 };
    const intervalMultiplier = multipliers[intervalMode] || 1.0;
    intervalDays = Math.max(1, Math.round(intervalDays * intervalMultiplier));

    const today = new Date(todayStr);
    const nextReview = new Date(today);
    nextReview.setDate(nextReview.getDate() + intervalDays);
    const isMastered = repetitions >= 8 && easeFactor >= 2.0;

    await db.update(srsCards)
      .set({
        easeFactor,
        intervalDays,
        repetitions,
        nextReviewDate: nextReview,
        lastReviewDate: today,
        isMastered,
      })
      .where(eq(srsCards.id, id));

    const updated = await db.query.srsCards.findFirst({
      where: eq(srsCards.id, id),
    });

    // Analytics only: a logging failure must never fail the review itself.
    recordAttempts(userId, [{
      itemType: card.cardType, itemId: card.cardRefId, correct: quality >= 3, quality, responseMs, modality: modality ?? 'recall',
    }], tz).catch((e) => console.debug('learning attempt log failed:', e));

    // Increment review count in userKanjiProgress or userVocabularyProgress
    if (card.cardType === 'kanji') {
      try {
        await db.insert(userKanjiProgress)
          .values({
            userId,
            kanjiId: card.cardRefId,
            recognitionLevel: quality >= 3 ? 1 : 0,
            mastered: isMastered,
            reviewCount: 1,
            lastReviewedAt: new Date(),
          })
          .onDuplicateKeyUpdate({
            set: {
              reviewCount: sql`${userKanjiProgress.reviewCount} + 1`,
              lastReviewedAt: new Date(),
              mastered: isMastered ? true : sql`${userKanjiProgress.mastered}`,
            },
          });
      } catch (e) {
        console.debug('Error updating kanji reviewCount in reviewCard:', e);
      }
    } else if (card.cardType === 'vocabulary') {
      try {
        await db.insert(userVocabularyProgress)
          .values({
            userId,
            vocabularyId: card.cardRefId,
            masteryLevel: quality >= 3 ? 1 : 0,
            mastered: isMastered,
            reviewCount: 1,
            lastReviewedAt: new Date(),
          })
          .onDuplicateKeyUpdate({
            set: {
              reviewCount: sql`${userVocabularyProgress.reviewCount} + 1`,
              lastReviewedAt: new Date(),
              mastered: isMastered ? true : sql`${userVocabularyProgress.mastered}`,
            },
          });
      } catch (e) {
        console.debug('Error updating vocabulary reviewCount in reviewCard:', e);
      }
    }

    // Server-enforced flat SRS XP: once per card per local day, capped by DAILY_XP_CAP, ignoring client quality/isMastered
    const xpClaim = await claimIdempotentXp({
      userId,
      claimKey: `srs:${userId}:${card.id}:${todayStr}`,
      source: 'srs_review',
      rawXp: XP_REWARDS.SRS_CARD_CORRECT,
      dayKey: todayStr,
      fallbackAlreadyClaimed: isAlreadyReviewedToday,
    });
    const xpGained = xpClaim.awardedXp;

    if (xpGained > 0) {
      try {
        await db.update(users)
          .set({ xpPoints: sql`${users.xpPoints} + ${xpGained}` })
          .where(eq(users.id, userId));
        await recordXpEvent(userId, xpGained, 'srs_review', { refId: card.cardRefId, minutes: 1 });

        await recordActivity(userId, todayStr, {
          xp: xpGained,
          minutesStudied: 1,
          timezone: tz,
        });
      } catch (e) {
        console.debug('Error updating user XP in reviewCard:', e);
      }
    }

    let xpResult: any = {
      xpGained,
      totalXP: 0,
      newLevel: 1,
      streakDays: 0,
      badgesAwarded: [],
    };

    try {
      if (db.query.users?.findFirst) {
        const updatedUser = await db.query.users.findFirst({
          where: eq(users.id, userId),
        });
        const streakResult = await calculateStreak(userId, tz);
        const totalXP = updatedUser?.xpPoints ?? 0;
        xpResult = {
          xpGained,
          totalXP,
          newLevel: getUserLevel(totalXP),
          streakDays: streakResult?.currentStreak ?? 0,
          badgesAwarded: [],
        };
      }
    } catch (e) {
      console.debug('Error building xpResult in reviewCard:', e);
    }

    res.json({ card: updated, xpResult });
  } catch (err) {
    next(err);
  }
});
