import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import * as schema from '../schema.js';
import { isAccountLocked, recordFailedLogin } from '../../services/authRateLimitService.js';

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

  it('applies migration 0016 and enforces atomic INSERT IGNORE idempotency on xp_award_claims in MySQL 8', async () => {
    await dbHolder.current.insert(schema.users).values({
      id: 'u-b3-1',
      email: 'b3-mysql@kandojapanese.cyou',
      username: 'B3MySQL',
      passwordHash: 'hash',
    });
    const [r1] = await pool.query(
      `INSERT IGNORE INTO xp_award_claims (claim_key, user_id, source, xp_awarded, day_key) VALUES (?, ?, ?, ?, ?)`,
      ['lesson:u-b3-1:n5-l1', 'u-b3-1', 'lesson', 25, '2026-12-04'],
    );
    const [r2] = await pool.query(
      `INSERT IGNORE INTO xp_award_claims (claim_key, user_id, source, xp_awarded, day_key) VALUES (?, ?, ?, ?, ?)`,
      ['lesson:u-b3-1:n5-l1', 'u-b3-1', 'lesson', 25, '2026-12-04'],
    );
    expect((r1 as any).affectedRows).toBe(1);
    expect((r2 as any).affectedRows).toBe(0);
    await dbHolder.current.delete(schema.users).where(eq(schema.users.id, 'u-b3-1'));
  });
});
