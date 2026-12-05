import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import * as schema from '../schema.js';
import { env } from '../../config/env.js';
import { isAccountLocked, recordFailedLogin } from '../../services/authRateLimitService.js';
import { claimIdempotentXp } from '../../services/xpIntegrityService.js';
import { submitPlacementAttempt } from '../../services/placementService.js';

const MYSQL_HOST = process.env.TEST_MYSQL_HOST || '';
const MYSQL_PORT = Number(process.env.TEST_MYSQL_PORT || 3307);
const MYSQL_USER = process.env.TEST_MYSQL_USER || 'root';
const MYSQL_PASSWORD = process.env.TEST_MYSQL_PASSWORD || 'test_root_password';

const runMysqlSuite = Boolean(MYSQL_HOST);

const dbHolder: { current: any } = { current: null };
vi.mock('../index.js', () => ({
  get db() {
    return dbHolder.current;
  },
  pool: {},
}));

describe.skipIf(!runMysqlSuite)('Real MySQL 8 Migration 0014 & Atomic Upsert Concurrency', () => {
  let pool: mysql.Pool;
  const tempDbName = `nihongo_test_${Date.now()}`;

  beforeAll(async () => {
    const admin = await mysql.createConnection({
      host: MYSQL_HOST,
      port: MYSQL_PORT,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      multipleStatements: true,
    });
    await admin.query(`CREATE DATABASE \`${tempDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
    await admin.end();

    pool = mysql.createPool({
      host: MYSQL_HOST,
      port: MYSQL_PORT,
      user: MYSQL_USER,
      password: MYSQL_PASSWORD,
      database: tempDbName,
      timezone: 'Z',
      multipleStatements: true,
    });

    // Base `users` table (prerequisite for 0014 foreign keys)
    await pool.query(`
      CREATE TABLE \`users\` (
        \`id\` varchar(36) NOT NULL PRIMARY KEY,
        \`email\` varchar(255) NOT NULL UNIQUE,
        \`username\` varchar(100) NOT NULL,
        \`password_hash\` varchar(255) NOT NULL,
        \`native_language\` varchar(50) DEFAULT 'English',
        \`current_level\` varchar(10) DEFAULT 'N5',
        \`study_level\` varchar(10) NOT NULL DEFAULT 'N5',
        \`avatar_url\` text,
        \`avatar_config\` text,
        \`league_opt_out\` boolean NOT NULL DEFAULT false,
        \`avatar_id\` varchar(100),
        \`xp_points\` int NOT NULL DEFAULT 0,
        \`streak_days\` int NOT NULL DEFAULT 0,
        \`timezone\` varchar(100) DEFAULT 'UTC',
        \`google_id\` varchar(255),
        \`created_at\` timestamp NOT NULL DEFAULT (now()),
        \`updated_at\` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP
      );
    `);

    const sql0014 = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/0014_checkpoint_a_auth_email_security.sql'),
      'utf8',
    );
    await pool.query(sql0014);

    const sql0015 = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/0015_checkpoint_b1_goals_placement.sql'),
      'utf8',
    );
    await pool.query(sql0015);

    const sql0016 = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/0016_checkpoint_b3_xp_integrity.sql'),
      'utf8',
    );
    await pool.query(sql0016);

    const sql0017 = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/0017_checkpoint_c_inbox_indexes.sql'),
      'utf8',
    );
    await pool.query(sql0017);

    const sql0018 = await fs.readFile(
      path.resolve(process.cwd(), 'src/db/migrations/0018_checkpoint_g1_koe_lab.sql'),
      'utf8',
    );
    await pool.query(sql0018);
    dbHolder.current = drizzle(pool, { schema, mode: 'default' });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP DATABASE IF EXISTS \`${tempDbName}\`;`);
      await pool.end();
    }
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM auth_rate_limits;');
  });

  it('applies migration 0014 cleanly and enforces atomic INSERT ... ON DUPLICATE KEY UPDATE under concurrency', async () => {
    const email = 'mysql-race@kandojapanese.cyou';
    await Promise.all(Array.from({ length: 8 }, () => recordFailedLogin(email)));

    const rows = await dbHolder.current.query.authRateLimits.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(8);
    expect(rows[0].lockedUntil).not.toBeNull();

    const status = await isAccountLocked(email);
    expect(status.locked).toBe(true);
    expect(status.remainingSeconds).toBeGreaterThan(0);
    expect(status.remainingSeconds).toBeLessThanOrEqual(900);
  });

  it('enforces foreign keys on auth_sessions -> users ON DELETE CASCADE in MySQL 8', async () => {
    await dbHolder.current.insert(schema.users).values({
      id: 'u-fk-1',
      email: 'fk@kandojapanese.cyou',
      username: 'FKTest',
      passwordHash: 'hash',
    });
    await dbHolder.current.insert(schema.authSessions).values({
      familyId: 'fam-fk-1',
      userId: 'u-fk-1',
    });
    await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-fk-1'));
    const remaining = await dbHolder.current.query.authSessions.findMany();
    expect(remaining).toHaveLength(0);
  });

  it('applies migration 0015 cleanly and enforces user_daily_goals / placement_attempts FKs in MySQL 8', async () => {
    await dbHolder.current.insert(schema.users).values({
      id: 'u-b1-1',
      email: 'b1-mysql@kandojapanese.cyou',
      username: 'B1MySQL',
      passwordHash: 'hash',
    });
    await dbHolder.current.insert(schema.userDailyGoals).values({
      id: 'goal-1',
      userId: 'u-b1-1',
      dayKey: '2026-12-04',
      targetsJson: JSON.stringify({ lesson: 1, review: 10, kanji: 5, chat: 1 }),
    });
    await dbHolder.current.insert(schema.placementAttempts).values({
      id: 'att-1',
      userId: 'u-b1-1',
      targetLevel: 'N4',
      localDayKey: '2026-12-04',
      questionIdsJson: '[]',
      optionOrdersJson: '[]',
      issuedAt: new Date(),
      totalQuestions: 8,
    });

    await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-b1-1'));
    const goalsLeft = await dbHolder.current.query.userDailyGoals.findMany();
    const attemptsLeft = await dbHolder.current.query.placementAttempts.findMany();
    expect(goalsLeft).toHaveLength(0);
    expect(attemptsLeft).toHaveLength(0);
  });

  it('enforces duplicate-claim idempotency, surfaces non-duplicate errors, and prevents concurrent XP-claim cap overshoot in MySQL 8', async () => {
    const prevCap = env.DAILY_XP_CAP;
    env.DAILY_XP_CAP = 20;
    try {
      await dbHolder.current.insert(schema.users).values({
        id: 'u-b3-1',
        email: 'b3-mysql@kandojapanese.cyou',
        username: 'B3MySQL',
        passwordHash: 'hash',
      });

      const first = await claimIdempotentXp({
        userId: 'u-b3-1',
        claimKey: 'lesson:u-b3-1:n5l001',
        source: 'lesson',
        rawXp: 8,
        dayKey: '2026-12-05',
      });
      const duplicate = await claimIdempotentXp({
        userId: 'u-b3-1',
        claimKey: 'lesson:u-b3-1:n5l001',
        source: 'lesson',
        rawXp: 8,
        dayKey: '2026-12-05',
      });
      expect(first).toEqual({ awardedXp: 8, duplicate: false, capped: false });
      expect(duplicate).toEqual({ awardedXp: 0, duplicate: true, capped: false });

      // Non-duplicate FK error must surface (not be swallowed as duplicate)
      await expect(
        claimIdempotentXp({
          userId: 'missing-user-fk-error',
          claimKey: 'lesson:missing:n5l001',
          source: 'lesson',
          rawXp: 8,
          dayKey: '2026-12-05',
        }),
      ).rejects.toThrow();

      // Concurrent XP-claim race near DAILY_XP_CAP=20 (8 used + 4 concurrent * 8 raw = max 12 remaining -> total 20)
      const raceResults = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          claimIdempotentXp({
            userId: 'u-b3-1',
            claimKey: `race:u-b3-1:item-${i}`,
            source: 'lesson',
            rawXp: 8,
            dayKey: '2026-12-05',
          }),
        ),
      );
      const raceSum = raceResults.reduce((sum, r) => sum + r.awardedXp, 0);
      expect(raceSum).toBe(12);

      await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-b3-1'));
    } finally {
      env.DAILY_XP_CAP = prevCap;
    }
  });

  it('prevents concurrent placement double-submit using real mysql2 affectedRows in MySQL 8', async () => {
    const prevMin = env.PLACEMENT_MIN_DURATION_SECONDS;
    const prevEnabled = env.PLACEMENT_ENABLED;
    env.PLACEMENT_MIN_DURATION_SECONDS = 0;
    env.PLACEMENT_ENABLED = true;

    try {
      await dbHolder.current.insert(schema.users).values({
        id: 'u-place-race',
        email: 'place-race@kandojapanese.cyou',
        username: 'PlaceRace',
        passwordHash: 'hash',
        studyLevel: 'N5',
      });

      const qIds: string[] = [];
      const optOrders: number[][] = [];
      for (let i = 0; i < 8; i++) {
        const qId = `q-mysql-${i}`;
        qIds.push(qId);
        optOrders.push([0, 1, 2, 3]);
        await dbHolder.current.insert(schema.placementQuestions).values({
          id: qId,
          targetLevel: 'N4',
          category: 'grammar',
          prompt: `Question ${i}`,
          optionsJson: JSON.stringify(['A', 'B', 'C', 'D']),
          correctOptionIndex: 0,
          active: true,
        });
      }

      const attemptId = 'att-mysql-race-1';
      await dbHolder.current.insert(schema.placementAttempts).values({
        id: attemptId,
        userId: 'u-place-race',
        targetLevel: 'N4',
        localDayKey: '2026-12-05',
        questionIdsJson: JSON.stringify(qIds),
        optionOrdersJson: JSON.stringify(optOrders),
        issuedAt: new Date(Date.now() - 60_000),
        totalQuestions: 8,
      });

      const answers = new Array(8).fill(0);
      const settled = await Promise.allSettled([
        submitPlacementAttempt('u-place-race', attemptId, answers),
        submitPlacementAttempt('u-place-race', attemptId, answers),
      ]);

      const fulfilled = settled.filter((s) => s.status === 'fulfilled');
      const rejected = settled.filter((s) => s.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason?.code).toBe('PLACEMENT_ALREADY_SUBMITTED');

      await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-place-race'));
      for (const qId of qIds) {
        await dbHolder.current.delete(schema.placementQuestions).where(eq(schema.placementQuestions.id, qId));
      }
    } finally {
      env.PLACEMENT_MIN_DURATION_SECONDS = prevMin;
      env.PLACEMENT_ENABLED = prevEnabled;
    }
  });

  it('applies migration 0018 cleanly and enforces user_koe_consents / user_koe_tough_words FKs in MySQL 8', async () => {
    await dbHolder.current.insert(schema.users).values({
      id: 'u-koe-1',
      email: 'koe-mysql@kandojapanese.cyou',
      username: 'KoeMySQL',
      passwordHash: 'hash',
    });
    await dbHolder.current.insert(schema.userKoeConsents).values({
      userId: 'u-koe-1',
      consentedAt: new Date(),
    });
    await dbHolder.current.insert(schema.userKoeToughWords).values({
      id: 'kw-1',
      userId: 'u-koe-1',
      wordKey: 'おばあさん',
      japanese: 'お祖母さん',
      reading: 'おばあさん',
      romaji: 'obaasan',
      meaning: 'grandmother',
      lastScore: 55,
    });

    await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-koe-1'));
    const consentsLeft = await dbHolder.current.query.userKoeConsents.findMany();
    const toughLeft = await dbHolder.current.query.userKoeToughWords.findMany();
    expect(consentsLeft).toHaveLength(0);
    expect(toughLeft).toHaveLength(0);
  });
});
