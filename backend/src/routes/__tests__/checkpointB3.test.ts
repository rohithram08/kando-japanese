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
import { progressRouter } from '../progress.js';
import { srsRouter } from '../srs.js';
import { claimIdempotentXp } from '../../services/xpIntegrityService.js';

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

  async req(method: string, urlPath: string, body?: unknown, extraHeaders?: Record<string, string>) {
    const headers: Record<string, string> = { origin: 'http://localhost:3000', ...extraHeaders };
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
  app.use('/api/progress', progressRouter);
  app.use('/api/srs', srsRouter);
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
  env.DAILY_XP_CAP = 500;
  env.PROGRESS_RATE_LIMIT_PER_MIN = 1000;
});

describe('Checkpoint B3: XP, League & Streak Integrity', () => {
  it('prevents lesson replay inflation (concurrent & sequential), ignores client score, and still records repeat practice', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'xp-lesson@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'XPLesson',
    });
    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'xp-lesson@kandojapanese.cyou'),
    });
    const userId = userRow!.id;

    // 1. in_progress awards 0 XP
    const inProg = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l001',
      status: 'in_progress',
      score: 100,
      timeSpentSeconds: 30,
    });
    expect(inProg.status).toBe(200);
    expect(inProg.data.xpResult.xpGained).toBe(0);

    // 2. Concurrent replay of 6 completed requests -> only 1 awards flat 25 XP (+ optional streak bonus 0 on day 1)
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () =>
        client.req('POST', '/api/progress/lessons', {
          lessonId: 'n5l001',
          status: 'completed',
          score: 100,
          timeSpentSeconds: 60,
        }),
      ),
    );
    expect(concurrent.every((r) => r.status === 200)).toBe(true);
    const totalAwarded = concurrent.reduce((sum, r) => sum + Number(r.data.xpResult.xpGained || 0), 0);
    expect(totalAwarded).toBe(8);

    // 3. Repeat practice still updates timeSpentSeconds without awarding extra XP or lessonsCompleted
    const repeat = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l001',
      status: 'completed',
      score: 100,
      timeSpentSeconds: 45,
    });
    expect(repeat.status).toBe(200);
    expect(repeat.data.xpResult.xpGained).toBe(0);

    const updatedUser = await tempEnv.db.query.users.findFirst({ where: eq(schema.users.id, userId) });
    expect(updatedUser?.xpPoints).toBe(8);

    const streakRows = await tempEnv.db.query.userStreaks.findMany({
      where: eq(schema.userStreaks.userId, userId),
    });
    expect(streakRows).toHaveLength(1);
    expect(streakRows[0].lessonsCompleted).toBe(1);
    expect(streakRows[0].xp).toBe(8);

    const lessonProg = await tempEnv.db.query.userLessonProgress.findFirst({
      where: eq(schema.userLessonProgress.userId, userId),
    });
    expect(lessonProg?.timeSpentSeconds).toBeGreaterThanOrEqual(45);
  });

  it('ignores unverifiable /xp claims and prevents SRS & kanji replay inflation while recording repeat practice', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'xp-srs@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'XPSRS',
    });
    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'xp-srs@kandojapanese.cyou'),
    });
    const userId = userRow!.id;

    // Unverifiable /xp events give 0 XP even when replayed
    for (const evt of [
      { event: 'daily_goal_complete' },
      { event: 'srs_review' },
      { event: 'kanji_learned' },
      { event: 'vocab_learned' },
      { event: 'kana_learned' },
    ]) {
      const r = await client.req('POST', '/api/progress/xp', evt);
      expect(r.status).toBe(200);
      expect(r.data.xpGained).toBe(0);
    }

    // Kanji replay 5 times -> awards 8 XP once, reviewCount increments 5 times
    for (let i = 0; i < 5; i++) {
      const k = await client.req('POST', '/api/progress/kanji', {
        kanjiId: 'n5k001',
        recognitionLevel: 5,
        mastered: true,
      });
      expect(k.status).toBe(200);
      expect(k.data.xpResult.xpGained).toBe(i === 0 ? 8 : 0);
    }
    const kanjiProg = await tempEnv.db.query.userKanjiProgress.findFirst({
      where: eq(schema.userKanjiProgress.userId, userId),
    });
    expect(kanjiProg?.reviewCount).toBe(5);

    // SRS card review replay 5 times -> awards flat 2 XP once per day (ignoring quality=5), repetitions still increment
    const cardId = uuidv4();
    await tempEnv.db.insert(schema.srsCards).values({
      id: cardId,
      userId,
      cardType: 'vocabulary',
      cardRefId: 'n5v001',
      nextReviewDate: new Date('2026-12-04'),
    });

    for (let i = 0; i < 5; i++) {
      const s = await client.req('PUT', `/api/srs/cards/${cardId}/review`, { quality: 5 });
      expect(s.status).toBe(200);
      expect(s.data.xpResult.xpGained).toBe(i === 0 ? 2 : 0);
    }
    const srsRow = await tempEnv.db.query.srsCards.findFirst({ where: eq(schema.srsCards.id, cardId) });
    expect(srsRow?.repetitions).toBe(5);

    const finalUser = await tempEnv.db.query.users.findFirst({ where: eq(schema.users.id, userId) });
    expect(finalUser?.xpPoints).toBe(10); // 8 kanji + 2 SRS
  });

  it('enforces DAILY_XP_CAP and per-user rate limit on progress endpoints', async () => {
    env.DAILY_XP_CAP = 10;
    env.PROGRESS_RATE_LIMIT_PER_MIN = 4;

    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'xp-cap@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'XPCap',
    });

    // Lesson 1: 8 XP (under 10 cap)
    const r1 = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l001',
      status: 'completed',
      score: 100,
    });
    expect(r1.status).toBe(200);
    expect(r1.data.xpResult.xpGained).toBe(8);

    // Lesson 2: capped to remaining 2 XP (total = 10)
    const r2 = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l002',
      status: 'completed',
      score: 100,
    });
    expect(r2.status).toBe(200);
    expect(r2.data.xpResult.xpGained).toBe(2);

    // Lesson 3: 0 XP (cap reached)
    const r3 = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l003',
      status: 'completed',
      score: 100,
    });
    expect(r3.status).toBe(200);
    expect(r3.data.xpResult.xpGained).toBe(0);

    // 4th progress request is allowed (limit=4), 5th hits 429 PROGRESS_RATE_LIMITED
    const r4 = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l004',
      status: 'completed',
      score: 100,
    });
    expect(r4.status).toBe(200);

    const r5 = await client.req('POST', '/api/progress/lessons', {
      lessonId: 'n5l005',
      status: 'completed',
      score: 100,
    });
    expect(r5.status).toBe(429);
    expect(r5.data.error.code).toBe('PROGRESS_RATE_LIMITED');
  });

  it('surfaces non-duplicate database errors from claimIdempotentXp instead of swallowing them', async () => {
    await expect(
      claimIdempotentXp({
        userId: 'non-existent-user-fk-violation',
        claimKey: `fk-test:${Date.now()}`,
        source: 'lesson',
        rawXp: 8,
        dayKey: '2026-12-05',
      }),
    ).rejects.toThrow();
  });

  it('enforces DAILY_XP_CAP without overshoot under concurrent distinct claims', async () => {
    env.DAILY_XP_CAP = 20;
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'xp-concurrent-cap@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'XPConcurrentCap',
    });
    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'xp-concurrent-cap@kandojapanese.cyou'),
    });
    const userId = userRow!.id;

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        claimIdempotentXp({
          userId,
          claimKey: `concurrent-cap:${userId}:item-${i}`,
          source: 'lesson',
          rawXp: 8,
          dayKey: '2026-12-05',
        }),
      ),
    );
    const totalAwarded = results.reduce((sum, r) => sum + r.awardedXp, 0);
    expect(totalAwarded).toBe(20);
  });

  it('prevents streak, XP, and weekly league point inflation via forged POST /streak, x-timezone cycling, and study-session replays', async () => {
    const client = new TestClient();
    await client.req('GET', '/api/auth/csrf');
    await client.req('POST', '/api/auth/register', {
      email: 'tamper-guard@kandojapanese.cyou',
      password: 'StrongPassword123!',
      username: 'TamperGuard',
    });
    const userRow = await tempEnv.db.query.users.findFirst({
      where: eq(schema.users.email, 'tamper-guard@kandojapanese.cyou'),
    });
    const userId = userRow!.id;

    // 1. Forging POST /api/progress/streak with x-timezone cycling cannot create streak rows or inflate streakDays
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Honolulu', 'Asia/Tokyo', 'America/Los_Angeles']) {
      const res = await client.req('POST', '/api/progress/streak', {}, { 'x-timezone': tz });
      expect(res.status).toBe(200);
      expect(res.data.streakDays).toBe(0);
    }
    const streakRowsAfterForge = await tempEnv.db.query.userStreaks.findMany({
      where: eq(schema.userStreaks.userId, userId),
    });
    expect(streakRowsAfterForge).toHaveLength(0);

    // 2. Replaying POST /api/progress/study-session 10 times for the same item awards XP only once
    for (let i = 0; i < 10; i++) {
      const ss = await client.req('POST', '/api/progress/study-session', {
        activityType: 'listening',
        level: 'N5',
        itemId: 'listen_n5_01',
        durationSeconds: 120,
        completed: true,
        score: 100,
      });
      expect(ss.status).toBe(200);
      expect(ss.data.awardedXp).toBe(i === 0 ? 15 : 0);
    }

    // 3. Replaying POST /api/progress/lessons 10 times awards 8 XP once; league weekly XP matches 15 + 8 = 23
    for (let i = 0; i < 10; i++) {
      await client.req('POST', '/api/progress/lessons', {
        lessonId: 'n5l001',
        status: 'completed',
        score: 100,
        timeSpentSeconds: 60,
      });
    }

    const updatedUser = await tempEnv.db.query.users.findFirst({ where: eq(schema.users.id, userId) });
    expect(updatedUser?.xpPoints).toBe(23);
    const xpEventRows = await tempEnv.db.query.xpEvents.findMany({
      where: eq(schema.xpEvents.userId, userId),
    });
    const totalLeagueXp = xpEventRows.reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
    expect(totalLeagueXp).toBe(23);
  });
});
