import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import {
  dismissDailyGoalsForToday,
  getDailyGoalsState,
  GOAL_LIMITS,
  updateDailyGoalTargets,
} from '../services/dailyGoalsService.js';

export const goalsRouter = Router();

const updateTargetsSchema = z.object({
  body: z
    .object({
      lesson: z.number().int().min(GOAL_LIMITS.lesson.min).max(GOAL_LIMITS.lesson.max).optional(),
      review: z.number().int().min(GOAL_LIMITS.review.min).max(GOAL_LIMITS.review.max).optional(),
      kanji: z.number().int().min(GOAL_LIMITS.kanji.min).max(GOAL_LIMITS.kanji.max).optional(),
      chat: z.number().int().min(GOAL_LIMITS.chat.min).max(GOAL_LIMITS.chat.max).optional(),
    })
    .strict(),
});

/** GET /api/goals/today - server-computed daily goal progress & targets in user's local timezone */
goalsRouter.get('/today', requireAuth, async (req, res, next) => {
  try {
    res.json(await getDailyGoalsState(req.user!.userId));
  } catch (err) {
    next(err);
  }
});

/** PUT /api/goals/today/targets - update daily goal targets within server-validated bounds */
goalsRouter.put('/today/targets', requireAuth, validate(updateTargetsSchema), async (req, res, next) => {
  try {
    res.json(await updateDailyGoalTargets(req.user!.userId, req.body));
  } catch (err) {
    next(err);
  }
});

/** POST /api/goals/today/dismiss - persist dismissal for the current user and local day */
goalsRouter.post('/today/dismiss', requireAuth, async (req, res, next) => {
  try {
    res.json(await dismissDailyGoalsForToday(req.user!.userId));
  } catch (err) {
    next(err);
  }
});
