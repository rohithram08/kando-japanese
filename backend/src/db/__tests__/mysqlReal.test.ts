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
});
