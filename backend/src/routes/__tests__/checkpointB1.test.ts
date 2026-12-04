import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { v4 as uuidv4 } from 'uuid';
import { eq } from 'drizzle-orm';

import { createTempTestEnv, type TempTestEnvironment } from '../../db/__tests__/tempSqlitePool.js';
import * as schema from '../../db/schema.js';
import { env } from '../../config/env.js';
import { ensureCsrfCookie, csrfAndOriginProtection } from '../../middleware/csrf.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { authRouter } from '../auth.js';
import { usersRouter } from '../users.js';
import { goalsRouter } from '../goals.js';
import {
  getLocalDayWindow,
  isValidIanaTimezone,
  localMidnightToUtc,
} from '../../services/dailyGoalsService.js';
import {
  parseCsv,
  validatePlacementImportRows,
  importPlacementQuestionsToDb,
} from '../../services/placementImporter.js';

let tempEnv: TempTestEnvironment;
const dbHolder: { current: any } = { current: null };

vi.mock('../../db/index.js', () => ({
  get db() {
    return dbHolder.current;
  },
  pool: {},
}));

let server: http.Server;
let baseUrl = '';

class TestClient {
  private cookies = new Map<string, string>();

  private captureSetCookies(res: Response) {
    const anyHeaders = res.headers as any;
    const setCookies: string[] = typeof anyHeaders.getSetCookie === 'function' ? anyHeaders.getSetCookie() : [];
    for (const raw of setCookies) {
      const kv = raw.split(';')[0];
      const eqIdx = kv.indexOf('=');
      if (eqIdx === -1) continue;
      const name = kv.slice(0, eqIdx).trim();
      const val = kv.slice(eqIdx + 1);
      if (!val || /Max-Age=0/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, decodeURIComponent(val));
    }
  }

  async req(method: string, urlPath: string, body?: unknown) {
    const headers: Record<string, string> = {
      origin: 'http://localhost:3000',
    };
    const cookieStr = Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookieStr) headers['cookie'] = cookieStr;

    const csrf = this.cookies.get('kando_csrf') ?? this.cookies.get('__Host-kando_csrf');
    if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['x-csrf-token'] = csrf;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.captureSetCookies(res);
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }
}

async function seedPoolForLevel(level: 'N4' | 'N3' | 'N2' | 'N1', count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${level.toLowerCase()}-pool-${i + 1}`,
    targetLevel: level,
    category: 'grammar' as const,
    question: `${level} sample stem ${i + 1}`,
    questionRomaji: `romaji ${i + 1}`,
    options: [`optA-${i}`, `optB-${i}`, `optC-${i}`, `optD-${i}`],
    correctOptionIndex: i % 4,
    explanation: `Explanation for ${level} item ${i + 1}`,
    isActive: true,
  }));
  await importPlacementQuestionsToDb(rows);
}

beforeAll(async () => {
  tempEnv = await createTempTestEnv();
  dbHolder.current = tempEnv.db;
  env.EMAIL_OUTBOX_DIR = tempEnv.outboxDir;
  env.FRONTEND_URL = 'http://localhost:3000';

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(ensureCsrfCookie);
  app.use(csrfAndOriginProtection);
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/goals', goalsRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tempEnv) await tempEnv.cleanup();
});

beforeEach(() => {
  tempEnv.resetData();
  env.PLACEMENT_ENABLED = true;
  env.PLACEMENT_QUESTIONS_PER_ATTEMPT = 8;
  env.PLACEMENT_PASS_SCORE = 7;
  env.PLACEMENT_MIN_POOL_PER_LEVEL = 24;
  env.PLACEMENT_COOLDOWN_MINUTES = 15;
  env.PLACEMENT_DAILY_CAP = 3;
  env.PLACEMENT_MIN_DURATION_SECONDS = 30;
});

describe('Checkpoint B1: Local Midnight Daily Goals, Timezone Validation, Placement Grading & CLI Importer', () => {
  it('computes exact local midnight UTC windows across Asia/Tokyo, Asia/Kolkata, America/New_York, DST change days, and invalid zones', () => {
    // Asia/Tokyo (UTC+9, no DST): 14:59:59Z is 23:59:59 same day; 15:00:00Z is 00:00:00 next day
    expect(getLocalDayWindow(new Date('2026-12-04T14:59:59Z'), 'Asia/Tokyo').dayKey).toBe('2026-12-04');
    expect(getLocalDayWindow(new Date('2026-12-04T15:00:00Z'), 'Asia/Tokyo').dayKey).toBe('2026-12-05');

    // Asia/Kolkata (UTC+5:30, half-hour offset)
    expect(getLocalDayWindow(new Date('2026-12-04T18:29:59Z'), 'Asia/Kolkata').dayKey).toBe('2026-12-04');
    expect(getLocalDayWindow(new Date('2026-12-04T18:30:00Z'), 'Asia/Kolkata').dayKey).toBe('2026-12-05');

    // America/New_York spring-forward DST day (2026-03-08 is 23 hours long: EST UTC-5 -> EDT UTC-4)
    const springWindow = getLocalDayWindow(new Date('2026-03-08T12:00:00Z'), 'America/New_York');
    expect(springWindow.dayKey).toBe('2026-03-08');
    expect((springWindow.endUtc.getTime() - springWindow.startUtc.getTime()) / 3_600_000).toBe(23);

    // America/New_York fall-back DST day (2026-11-01 is 25 hours long: EDT UTC-4 -> EST UTC-5)
    const fallWindow = getLocalDayWindow(new Date('2026-11-01T12:00:00Z'), 'America/New_York');
    expect(fallWindow.dayKey).toBe('2026-11-01');
    expect((fallWindow.endUtc.getTime() - fallWindow.startUtc.getTime()) / 3_600_000).toBe(25);
    expect(localMidnightToUtc('2026-11-01', 'America/New_York').toISOString()).toBe('2026-11-01T04:00:00.000Z');

    // Invalid timezone safely falls back to UTC
    const invalidWin = getLocalDayWindow(new Date('2026-12-04T23:30:00Z'), 'Mars/Olympus_Mons');
    expect(invalidWin.timezone).toBe('UTC');
    expect(invalidWin.dayKey).toBe('2026-12-04');
    expect(isValidIanaTimezone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidIanaTimezone('Asia/Tokyo')).toBe(true);
  });

  it('calculates daily goals from server-recorded rows, rejects POST /today/progress, validates targets & timezone, and persists dismissals', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    const reg = await client.req('POST', '/api/auth/register', {
      email: 'goals-b1@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'GoalsTester',
    });
    expect(reg.status).toBe(201);
    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'goals-b1@kandojapanese.cyou'),
    });
    const userId = userRow!.id;

    // Invalid timezone rejected
    const badTz = await client.req('PUT', '/api/users/profile', { timezone: 'Invalid/Zone' });
    expect(badTz.status).toBe(400);

    // Valid timezone accepted (manual choice sets timezoneUserSet=true)
    const goodTz = await client.req('PUT', '/api/users/profile', { timezone: 'Asia/Tokyo' });
    expect(goodTz.status).toBe(200);
    expect(goodTz.data.timezone).toBe('Asia/Tokyo');
    expect(goodTz.data.timezoneUserSet).toBe(true);

    // Deliberate UTC choice in Settings must NOT be overwritten by auto browser sync
    const manualUtc = await client.req('PUT', '/api/users/profile', {
      timezone: 'UTC',
      timezoneSource: 'manual',
    });
    expect(manualUtc.status).toBe(200);
    expect(manualUtc.data.timezone).toBe('UTC');
    expect(manualUtc.data.timezoneUserSet).toBe(true);

    const autoSyncAfterManual = await client.req('PUT', '/api/users/profile', {
      timezone: 'America/New_York',
      timezoneSource: 'auto',
    });
    expect(autoSyncAfterManual.status).toBe(200);
    expect(autoSyncAfterManual.data.timezone).toBe('UTC');

    // Restore Asia/Tokyo manually for the remaining activity assertions
    await client.req('PUT', '/api/users/profile', { timezone: 'Asia/Tokyo' });

    // Client-writable progress endpoint is removed
    const removedProgress = await client.req('POST', '/api/goals/today/progress', { lesson: 5 });
    expect(removedProgress.status).toBe(404);

    // Target bounds enforced
    const badTarget = await client.req('PUT', '/api/goals/today/targets', { lesson: 99 });
    expect(badTarget.status).toBe(400);

    const okTarget = await client.req('PUT', '/api/goals/today/targets', { lesson: 2, review: 15 });
    expect(okTarget.status).toBe(200);
    expect(okTarget.data.targets.lesson).toBe(2);
    expect(okTarget.data.targets.review).toBe(15);

    // Seed real server-recorded activity inside today's Tokyo window
    const now = new Date();
    await tempEnv.db.insert(schema.userLessonProgress).values({
      userId,
      lessonId: 'n5-l1',
      status: 'completed',
      score: 90,
      completedAt: now,
    });
    await tempEnv.db.insert(schema.learningAttempts).values({
      id: uuidv4(),
      userId,
      itemType: 'vocabulary',
      itemId: 'v1',
      correct: true,
      createdAt: now,
    });
    await tempEnv.db.insert(schema.userKanjiProgress).values({
      userId,
      kanjiId: '日',
      recognitionLevel: 1,
      lastReviewedAt: now,
    });
    await tempEnv.db.insert(schema.senseiConversations).values({
      id: uuidv4(),
      userId,
      role: 'user',
      content: 'こんにちは',
      createdAt: now,
    });

    const todayState = await client.req('GET', '/api/goals/today');
    expect(todayState.status).toBe(200);
    expect(todayState.data.progress).toEqual({ lesson: 1, review: 1, kanji: 1, chat: 1 });
    expect(todayState.data.dismissed).toBe(false);

    // Dismiss persists across calls
    const dismissRes = await client.req('POST', '/api/goals/today/dismiss');
    expect(dismissRes.status).toBe(200);
    expect(dismissRes.data.dismissed).toBe(true);

    const refreshed = await client.req('GET', '/api/goals/today');
    expect(refreshed.data.dismissed).toBe(true);
  });

  it('validates JSON and CSV placement imports and rejects duplicates, missing answers, or < 4 options', () => {
    const csv = `id,level,category,question,question_romaji,option_0,option_1,option_2,option_3,answerIndex,explanation,isActive
q1,N4,grammar,"Stem 1","Romaji 1","A","B","C","D",2,"Because C",true`;
    const parsedCsv = parseCsv(csv);
    const valid = validatePlacementImportRows(parsedCsv);
    expect(valid).toHaveLength(1);
    expect(valid[0].correctOptionIndex).toBe(2);

    // Reject duplicates
    expect(() =>
      validatePlacementImportRows([
        { id: 'dup', level: 'N4', category: 'kanji', question: 'Q1', options: ['a', 'b', 'c', 'd'], answerIndex: 0, explanation: 'E1' },
        { id: 'dup', level: 'N4', category: 'kanji', question: 'Q2', options: ['a', 'b', 'c', 'd'], answerIndex: 1, explanation: 'E2' },
      ]),
    ).toThrow(/duplicate/i);

    // Reject fewer than 4 options
    expect(() =>
      validatePlacementImportRows([
        { id: 'few', level: 'N4', category: 'kanji', question: 'Q1', options: ['a', 'b', 'c'], answerIndex: 0, explanation: 'E1' },
      ]),
    ).toThrow(/4 non-empty options/i);

    // Reject missing answer or non-scalar answer
    expect(() =>
      validatePlacementImportRows([
        { id: 'noans', level: 'N4', category: 'kanji', question: 'Q1', options: ['a', 'b', 'c', 'd'], explanation: 'E1' },
      ]),
    ).toThrow(/answer index is required/i);

    expect(() =>
      validatePlacementImportRows([
        { id: 'arrans', level: 'N4', category: 'kanji', question: 'Q1', options: ['a', 'b', 'c', 'd'], answerIndex: [0, 1], explanation: 'E1' },
      ]),
    ).toThrow(/answer index is required/i);

    // Reject duplicate prompts within the same level
    expect(() =>
      validatePlacementImportRows([
        { id: 'p1', level: 'N4', category: 'kanji', question: 'Same prompt', options: ['a', 'b', 'c', 'd'], answerIndex: 0, explanation: 'E1' },
        { id: 'p2', level: 'N4', category: 'kanji', question: '  same prompt ', options: ['a', 'b', 'c', 'd'], answerIndex: 1, explanation: 'E2' },
      ]),
    ).toThrow(/duplicate question prompt/i);
  });

  it('enforces PLACEMENT_ENABLED, min pool, min duration, server-only grading, no downgrade, cooldown, and daily cap', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    const reg = await client.req('POST', '/api/auth/register', {
      email: 'placement-b1@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'PlacementTester',
    });
    expect(reg.status).toBe(201);
    const pUserRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'placement-b1@kandojapanese.cyou'),
    });
    const userId = pUserRow!.id;

    // 1. Pool insufficient (< 24) fails closed
    await seedPoolForLevel('N4', 23);
    const insufficient = await client.req('GET', '/api/users/placement/N4');
    expect(insufficient.status).toBe(503);
    expect(insufficient.data.error.code).toBe('PLACEMENT_POOL_INSUFFICIENT');

    // 2. PLACEMENT_ENABLED=false turns placement off without redeploying
    await seedPoolForLevel('N4', 24);
    env.PLACEMENT_ENABLED = false;
    const disabled = await client.req('GET', '/api/users/placement/N4');
    expect(disabled.status).toBe(503);
    expect(disabled.data.error.code).toBe('PLACEMENT_DISABLED');
    env.PLACEMENT_ENABLED = true;

    // 3. Issue valid attempt: 8 questions, no answer keys or explanations leaked
    const issued = await client.req('GET', '/api/users/placement/N4');
    expect(issued.status).toBe(200);
    expect(issued.data.questions).toHaveLength(8);
    expect(issued.data.passScore).toBe(7);
    for (const q of issued.data.questions) {
      expect(q.options).toHaveLength(4);
      expect(q.correctOptionIndex).toBeUndefined();
      expect(q.correctAnswer).toBeUndefined();
      expect(q.explanation).toBeUndefined();
    }

    // 4. Reject client-supplied score/level tampering
    const tampered = await client.req('POST', '/api/users/qualify-placement', {
      attemptId: issued.data.attemptId,
      answers: [0, 0, 0, 0, 0, 0, 0, 0],
      score: 8,
      passed: true,
      targetLevel: 'N1',
    });
    expect(tampered.status).toBe(400);

    // 5. Reject too-fast submission
    const tooFast = await client.req('POST', '/api/users/qualify-placement', {
      attemptId: issued.data.attemptId,
      answers: [0, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(tooFast.status).toBe(400);
    expect(tooFast.data.error.code).toBe('PLACEMENT_TOO_FAST');

    // Backdate issuedAt past min duration & submit all-correct answers looked up on server
    await tempEnv.db
      .update(schema.placementAttempts)
      .set({ issuedAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.placementAttempts.id, issued.data.attemptId));

    const attemptRow = await tempEnv.db.query.placementAttempts.findFirst({
      where: eq(schema.placementAttempts.id, issued.data.attemptId),
    });
    const qIds = JSON.parse(attemptRow!.questionIdsJson) as string[];
    const orders = JSON.parse(attemptRow!.optionOrdersJson) as number[][];
    const allQs = await tempEnv.db.query.placementQuestions.findMany({
      where: eq(schema.placementQuestions.targetLevel, 'N4'),
    });
    const qMap = new Map(allQs.map((q) => [q.id, q]));
    const correctDisplayAnswers = qIds.map((id, i) => orders[i].indexOf(qMap.get(id)!.correctOptionIndex));

    const [raceA, raceB] = await Promise.all([
      client.req('POST', '/api/users/qualify-placement', {
        attemptId: issued.data.attemptId,
        answers: correctDisplayAnswers,
      }),
      client.req('POST', '/api/users/qualify-placement', {
        attemptId: issued.data.attemptId,
        answers: correctDisplayAnswers,
      }),
    ]);
    const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const passedRes = raceA.status === 200 ? raceA : raceB;
    expect(passedRes.data.passed).toBe(true);
    expect(passedRes.data.score).toBe(8);
    expect(passedRes.data.studyLevel).toBe('N4');
    expect(passedRes.data.unlockedLevels).toEqual(['N5', 'N4']);
    // Response must NOT leak correct answers, breakdown, or explanations
    expect(passedRes.data.breakdown).toBeUndefined();
    expect(passedRes.data.correctIndex).toBeUndefined();
    expect(passedRes.data.explanation).toBeUndefined();

    // 6. Attempt ownership: User B cannot submit User A's attemptId
    const userB = new TestClient();
    await userB.req('GET', '/api/auth/csrf');
    await userB.req('POST', '/api/auth/register', {
      email: 'user-b-placement@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'UserB',
    });
    const crossUserSubmit = await userB.req('POST', '/api/users/qualify-placement', {
      attemptId: issued.data.attemptId,
      answers: correctDisplayAnswers,
    });
    expect(crossUserSubmit.status).toBe(404);
    expect(crossUserSubmit.data.error.code).toBe('PLACEMENT_ATTEMPT_NOT_FOUND');

    // 7. Expired attempt is rejected with 410 PLACEMENT_ATTEMPT_EXPIRED
    const expiredAtt = await client.req('GET', '/api/users/placement/N4');
    expect(expiredAtt.status).toBe(200);
    await tempEnv.db
      .update(schema.placementAttempts)
      .set({ issuedAt: new Date(Date.now() - 120 * 60_000) })
      .where(eq(schema.placementAttempts.id, expiredAtt.data.attemptId));
    const expiredSubmit = await client.req('POST', '/api/users/qualify-placement', {
      attemptId: expiredAtt.data.attemptId,
      answers: [0, 0, 0, 0, 0, 0, 0, 0],
    });
    expect(expiredSubmit.status).toBe(410);
    expect(expiredSubmit.data.error.code).toBe('PLACEMENT_ATTEMPT_EXPIRED');

    // Reset daily attempts for userA before testing cooldown & daily cap cleanly
    await tempEnv.db.delete(schema.placementAttempts).where(eq(schema.placementAttempts.userId, userId));

    // 7. Failing an attempt triggers cooldown; 4th attempt in day hits daily cap
    await seedPoolForLevel('N3', 24);
    const att2 = await client.req('GET', '/api/users/placement/N3');
    expect(att2.status).toBe(200);
    await tempEnv.db
      .update(schema.placementAttempts)
      .set({ issuedAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.placementAttempts.id, att2.data.attemptId));

    // Force 0/8 by choosing wrong index for every question
    const att2Row = await tempEnv.db.query.placementAttempts.findFirst({
      where: eq(schema.placementAttempts.id, att2.data.attemptId),
    });
    const att2QIds = JSON.parse(att2Row!.questionIdsJson) as string[];
    const att2Orders = JSON.parse(att2Row!.optionOrdersJson) as number[][];
    const n3Qs = await tempEnv.db.query.placementQuestions.findMany({
      where: eq(schema.placementQuestions.targetLevel, 'N3'),
    });
    const n3Map = new Map(n3Qs.map((q) => [q.id, q]));
    const wrongAnswers = att2QIds.map((id, i) => (att2Orders[i].indexOf(n3Map.get(id)!.correctOptionIndex) + 1) % 4);

    const failRes = await client.req('POST', '/api/users/qualify-placement', {
      attemptId: att2.data.attemptId,
      answers: wrongAnswers,
    });
    expect(failRes.status).toBe(200);
    expect(failRes.data.passed).toBe(false);

    const cooldownRes = await client.req('GET', '/api/users/placement/N3');
    expect(cooldownRes.status).toBe(429);
    expect(cooldownRes.data.error.code).toBe('PLACEMENT_COOLDOWN');

    // Never downgrades: set user to N2, pass N4, confirm still N2
    await tempEnv.db.update(schema.users).set({ currentLevel: 'N2', studyLevel: 'N2' }).where(eq(schema.users.id, userId));
    const att3 = await client.req('GET', '/api/users/placement/N4');
    expect(att3.status).toBe(200);
    await tempEnv.db
      .update(schema.placementAttempts)
      .set({ issuedAt: new Date(Date.now() - 120_000) })
      .where(eq(schema.placementAttempts.id, att3.data.attemptId));
    const att3Row = await tempEnv.db.query.placementAttempts.findFirst({
      where: eq(schema.placementAttempts.id, att3.data.attemptId),
    });
    const att3QIds = JSON.parse(att3Row!.questionIdsJson) as string[];
    const att3Orders = JSON.parse(att3Row!.optionOrdersJson) as number[][];
    const att3Correct = att3QIds.map((id, i) => att3Orders[i].indexOf(qMap.get(id)!.correctOptionIndex));
    const noDowngrade = await client.req('POST', '/api/users/qualify-placement', {
      attemptId: att3.data.attemptId,
      answers: att3Correct,
    });
    expect(noDowngrade.status).toBe(200);
    expect(noDowngrade.data.studyLevel).toBe('N2');

    // 3rd attempt issued and abandoned (never submitted) — still counts toward daily cap
    const abandoned = await client.req('GET', '/api/users/placement/N4');
    expect(abandoned.status).toBe(200);

    // 4th attempt on same local day hits daily cap
    const capRes = await client.req('GET', '/api/users/placement/N4');
    expect(capRes.status).toBe(429);
    expect(capRes.data.error.code).toBe('PLACEMENT_DAILY_CAP');
  });
});
