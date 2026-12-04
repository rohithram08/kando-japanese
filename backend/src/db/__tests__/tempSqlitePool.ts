import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/mysql2';
import * as schema from '../schema.js';

const require = createRequire(import.meta.url);
// Node 24 built-in SQLite (used exclusively in temporary test harness to back Drizzle mysql2 with a real temp SQL file)
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (location: string) => any;
};

function toSqliteValue(val: unknown): unknown {
  if (val === undefined) return null;
  if (val instanceof Date) {
    // Format as 'YYYY-MM-DD HH:MM:SS.SSS' UTC so Drizzle's MySqlDateTime/Timestamp parser reads exact ms
    return val.toISOString().slice(0, 23).replace('T', ' ');
  }
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

function formatNowUtc(): string {
  return new Date().toISOString().slice(0, 23).replace('T', ' ');
}

function translateMysqlToSqlite(rawSql: string, rawParams: unknown[]): { sql: string; params: unknown[] } {
  const params = rawParams.map(toSqliteValue);
  let sql = rawSql.trim();

  // Handle atomic upsert used in authRateLimitService.ts cleanly via SQLite ON CONFLICT DO UPDATE
  if (/INSERT INTO\s+`?auth_rate_limits`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const isLoginAcct = /'login_account'/i.test(sql);
    if (isLoginAcct) {
      // Original mysql bind order:
      // [0:bucketKey, 1:now, 2:now, 3:cutoff, 4:cutoff, 5:threshold, 6:now, 7:maxSec, 8:baseSec, 9:cutoff, 10:threshold, 11:cutoff, 12:now, 13:now]
      const [bucketKey, nowVal, , cutoff, , threshold, , maxSec, baseSec] = params;
      return {
        sql: `
          INSERT INTO auth_rate_limits (bucket_key, scope, attempts, window_started_at, locked_until, updated_at)
          VALUES (?, 'login_account', 1, ?, NULL, ?)
          ON CONFLICT(bucket_key) DO UPDATE SET
            attempts = CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END,
            locked_until = CASE
              WHEN (CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END) >= ?
              THEN DATETIME(
                ?,
                '+' || CAST(MIN(?, ? * CAST(POW(2, MIN(10, (CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END) - ?)) AS INTEGER)) AS TEXT) || ' seconds'
              )
              ELSE NULL
            END,
            window_started_at = CASE WHEN auth_rate_limits.window_started_at < ? THEN ? ELSE auth_rate_limits.window_started_at END,
            updated_at = ?
        `,
        params: [
          bucketKey, nowVal, nowVal,
          cutoff,
          cutoff, threshold,
          nowVal, maxSec, baseSec, cutoff, threshold,
          cutoff, nowVal,
          nowVal,
        ],
      };
    }

    // consumeAuthRateLimit bind order:
    // [0:bucketKey, 1:scope, 2:now, 3:now, 4:cutoff, 5:cutoff, 6:maxAttempts, 7:now, 8:maxSec, 9:baseSec, 10:cutoff, 11:maxAttempts, 12:cutoff, 13:now, 14:now]
    const [bucketKey, scope, nowVal, , cutoff, , maxAttempts, , maxSec, baseSec] = params;
    return {
      sql: `
        INSERT INTO auth_rate_limits (bucket_key, scope, attempts, window_started_at, locked_until, updated_at)
        VALUES (?, ?, 1, ?, NULL, ?)
        ON CONFLICT(bucket_key) DO UPDATE SET
          attempts = CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END,
          locked_until = CASE
            WHEN (CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END) > ?
            THEN DATETIME(
              ?,
              '+' || CAST(MIN(?, ? * CAST(POW(2, MIN(10, (CASE WHEN auth_rate_limits.window_started_at < ? THEN 1 ELSE auth_rate_limits.attempts + 1 END) - ? - 1)) AS INTEGER)) AS TEXT) || ' seconds'
            )
            ELSE NULL
          END,
          window_started_at = CASE WHEN auth_rate_limits.window_started_at < ? THEN ? ELSE auth_rate_limits.window_started_at END,
          updated_at = ?
      `,
      params: [
        bucketKey, scope, nowVal, nowVal,
        cutoff,
        cutoff, maxAttempts,
        nowVal, maxSec, baseSec, cutoff, maxAttempts,
        cutoff, nowVal,
        nowVal,
      ],
    };
  }

  // Drizzle MySQL emits `VALUES (?, default, ?)` for columns with schema defaults; SQLite applies
  // schema DEFAULT automatically when the column is omitted from INSERT.
  if (/^INSERT\s+INTO\b/i.test(sql) && /\bdefault\b/i.test(sql)) {
    const m = /^(INSERT\s+INTO\s+`?[^`\s(]+`?)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)(.*)$/is.exec(sql);
    if (m) {
      const prefix = m[1];
      const cols = m[2].split(',').map((c) => c.trim());
      const vals = m[3].split(',').map((v) => v.trim());
      const rest = m[4] || '';
      if (cols.length === vals.length) {
        const keptCols: string[] = [];
        const keptVals: string[] = [];
        for (let i = 0; i < cols.length; i++) {
          if (/^default$/i.test(vals[i])) continue;
          keptCols.push(cols[i]);
          keptVals.push(vals[i]);
        }
        sql = `${prefix} (${keptCols.join(', ')}) VALUES (${keptVals.join(', ')})${rest}`;
      }
    }
  }

  return { sql, params };
}

export interface TempTestEnvironment {
  tempDir: string;
  dbPath: string;
  outboxDir: string;
  sqlite: any;
  db: ReturnType<typeof drizzle<typeof schema>>;
  cleanup: () => Promise<void>;
  resetData: () => void;
}

export async function createTempTestEnv(): Promise<TempTestEnvironment> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kando-checkpoint-a-'));
  const dbPath = path.join(tempDir, 'test.sqlite');
  const outboxDir = path.join(tempDir, 'email-outbox');
  await fs.mkdir(outboxDir, { recursive: true });

  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('PRAGMA journal_mode = WAL;');

  sqlite.function('NOW', () => formatNowUtc());
  sqlite.function('POW', (a: number, b: number) => Math.pow(Number(a), Number(b)));
  sqlite.function('LEAST', (...args: number[]) => Math.min(...args.map(Number)));

  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      native_language TEXT DEFAULT 'English',
      current_level TEXT DEFAULT 'N5',
      study_level TEXT NOT NULL DEFAULT 'N5',
      avatar_url TEXT,
      avatar_config TEXT,
      league_opt_out INTEGER NOT NULL DEFAULT 0,
      avatar_id TEXT,
      xp_points INTEGER NOT NULL DEFAULT 0,
      streak_days INTEGER NOT NULL DEFAULT 0,
      timezone TEXT DEFAULT 'UTC',
      google_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE auth_sessions (
      family_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      revoked_at TEXT,
      revoke_reason TEXT,
      user_agent TEXT,
      ip_hash TEXT,
      last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE auth_refresh_tokens (
      id TEXT PRIMARY KEY,
      family_id TEXT NOT NULL REFERENCES auth_sessions(family_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      replaced_by_id TEXT,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      invalidated_at TEXT,
      invalidated_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE auth_rate_limits (
      bucket_key TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      window_started_at TEXT NOT NULL,
      locked_until TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE email_delivery_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      recipient_hash TEXT NOT NULL,
      category TEXT NOT NULL,
      day_key TEXT NOT NULL,
      subject TEXT NOT NULL,
      provider TEXT,
      provider_message_id TEXT,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      last_error TEXT,
      encrypted_payload TEXT,
      expires_at TEXT,
      next_retry_at TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const poolShim: any = {
    async query(queryOrSql: string | { sql: string; rowsAsArray?: boolean }, rawParams: unknown[] = []) {
      const sqlStr = typeof queryOrSql === 'string' ? queryOrSql : queryOrSql.sql;
      const rowsAsArray = typeof queryOrSql === 'object' && Boolean(queryOrSql.rowsAsArray);
      const translated = translateMysqlToSqlite(sqlStr, rawParams);
      const stmt = sqlite.prepare(translated.sql);

      if (/^\s*SELECT/i.test(translated.sql)) {
        const objects = stmt.all(...translated.params) as Array<Record<string, unknown>>;
        if (!rowsAsArray) return [objects, []];
        const cols = stmt.columns().map((c: any) => c.name);
        const arrays = objects.map((row) => cols.map((col: string) => row[col]));
        return [arrays, []];
      }

      const info = stmt.run(...translated.params);
      return [{ affectedRows: Number(info.changes ?? 0), insertId: Number(info.lastInsertRowid ?? 0) }, []];
    },
    async execute(sqlStr: string, rawParams: unknown[] = []) {
      return poolShim.query(sqlStr, rawParams);
    },
    async end() {
      sqlite.close();
    },
  };

  const db = drizzle(poolShim, { schema, mode: 'default' });

  return {
    tempDir,
    dbPath,
    outboxDir,
    sqlite,
    db,
    resetData() {
      sqlite.exec(`
        DELETE FROM email_delivery_logs;
        DELETE FROM auth_rate_limits;
        DELETE FROM password_reset_tokens;
        DELETE FROM auth_refresh_tokens;
        DELETE FROM auth_sessions;
        DELETE FROM users;
      `);
    },
    async cleanup() {
      try {
        sqlite.close();
      } catch {
        // Already closed
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    },
  };
}
