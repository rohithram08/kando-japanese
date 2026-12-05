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

  if (/^SELECT\b/i.test(sql) && /\bFOR\s+UPDATE\s*$/i.test(sql)) {
    sql = sql.replace(/\bFOR\s+UPDATE\s*$/i, '').trim();
  }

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

  if (/INSERT INTO\s+`?user_koe_consents`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const isGrant = /VALUES\s*\(\?,\s*\?,\s*NULL/i.test(sql);
    if (isGrant) {
      const [userId, nowVal] = params;
      return {
        sql: `
          INSERT INTO user_koe_consents (user_id, consented_at, revoked_at, updated_at)
          VALUES (?, ?, NULL, ?)
          ON CONFLICT(user_id) DO UPDATE SET consented_at = ?, revoked_at = NULL, updated_at = ?
        `,
        params: [userId, nowVal, nowVal, nowVal, nowVal],
      };
    }
    const [userId, nowVal] = params;
    return {
      sql: `
        INSERT INTO user_koe_consents (user_id, consented_at, revoked_at, updated_at)
        VALUES (?, NULL, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET consented_at = NULL, revoked_at = ?, updated_at = ?
      `,
      params: [userId, nowVal, nowVal, nowVal, nowVal],
    };
  }

  if (/INSERT INTO\s+`?koe_ai_quotas`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const [quotaKey, scope, dayKey, nowVal] = params;
    return {
      sql: `
        INSERT INTO koe_ai_quotas (quota_key, scope, day_key, used_count, updated_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(quota_key) DO UPDATE SET used_count = koe_ai_quotas.used_count + 1, updated_at = ?
      `,
      params: [quotaKey, scope, dayKey, nowVal, nowVal],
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

  // Handle placement_questions ON DUPLICATE KEY UPDATE in SQLite test shim
  if (/INSERT INTO\s+`?placement_questions`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    return {
      sql: `${insertPart} ON CONFLICT(id) DO UPDATE SET target_level=excluded.target_level, category=excluded.category, question=excluded.question, question_romaji=excluded.question_romaji, options_json=excluded.options_json, correct_option_index=excluded.correct_option_index, explanation=excluded.explanation, is_active=excluded.is_active`,
      params: params.slice(0, 9),
    };
  }

  if (/INSERT INTO\s+`?user_lesson_progress`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    const qCount = (insertPart.match(/\?/g) || []).length;
    return {
      sql: `${insertPart} ON CONFLICT(user_id, lesson_id) DO UPDATE SET status=excluded.status, score=excluded.score, time_spent_seconds=user_lesson_progress.time_spent_seconds + excluded.time_spent_seconds, last_accessed_at=datetime('now'), completed_at=COALESCE(user_lesson_progress.completed_at, excluded.completed_at)`,
      params: params.slice(0, qCount),
    };
  }

  if (/INSERT INTO\s+`?user_kanji_progress`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    const qCount = (insertPart.match(/\?/g) || []).length;
    return {
      sql: `${insertPart} ON CONFLICT(user_id, kanji_id) DO UPDATE SET recognition_level=excluded.recognition_level, mastered=excluded.mastered, review_count=user_kanji_progress.review_count + 1, last_reviewed_at=datetime('now')`,
      params: params.slice(0, qCount),
    };
  }

  if (/INSERT INTO\s+`?user_vocabulary_progress`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    const qCount = (insertPart.match(/\?/g) || []).length;
    return {
      sql: `${insertPart} ON CONFLICT(user_id, vocabulary_id) DO UPDATE SET mastery_level=excluded.mastery_level, mastered=excluded.mastered, review_count=user_vocabulary_progress.review_count + 1, last_reviewed_at=datetime('now')`,
      params: params.slice(0, qCount),
    };
  }

  if (/INSERT INTO\s+`?user_grammar_progress`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    const qCount = (insertPart.match(/\?/g) || []).length;
    return {
      sql: `${insertPart} ON CONFLICT(user_id, grammar_id) DO UPDATE SET status=excluded.status, mastered=excluded.mastered, study_count=user_grammar_progress.study_count + 1, last_studied_at=datetime('now')`,
      params: params.slice(0, qCount),
    };
  }

  if (/INSERT INTO\s+`?user_streaks`?/i.test(sql) && /ON DUPLICATE KEY UPDATE/i.test(sql)) {
    const idx = sql.search(/ON DUPLICATE KEY UPDATE/i);
    const insertPart = sql.slice(0, idx).trim();
    const qCount = (insertPart.match(/\?/g) || []).length;
    return {
      sql: `${insertPart} ON CONFLICT(user_id, date) DO UPDATE SET lessons_completed=user_streaks.lessons_completed + excluded.lessons_completed, minutes_studied=user_streaks.minutes_studied + excluded.minutes_studied, xp=user_streaks.xp + excluded.xp`,
      params: params.slice(0, qCount),
    };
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
      timezone_user_set INTEGER NOT NULL DEFAULT 0,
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

    CREATE TABLE user_lesson_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      lesson_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'in_progress',
      score INTEGER DEFAULT 0,
      time_spent_seconds INTEGER DEFAULT 0,
      last_accessed_at TEXT DEFAULT (datetime('now')),
      completed_at TEXT,
      PRIMARY KEY (user_id, lesson_id)
    );

    CREATE TABLE user_kanji_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kanji_id TEXT NOT NULL,
      recognition_level INTEGER NOT NULL DEFAULT 0,
      mastered INTEGER DEFAULT 0,
      review_count INTEGER DEFAULT 0,
      last_reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, kanji_id)
    );

    CREATE TABLE learning_attempts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      correct INTEGER NOT NULL,
      quality INTEGER,
      response_ms INTEGER,
      modality TEXT NOT NULL DEFAULT 'recall',
      local_hour INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE sensei_conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      intent TEXT,
      emotion TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE user_daily_goals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day_key TEXT NOT NULL,
      targets_json TEXT NOT NULL,
      dismissed_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, day_key)
    );

    CREATE TABLE placement_questions (
      id TEXT PRIMARY KEY,
      target_level TEXT NOT NULL,
      category TEXT NOT NULL,
      question TEXT NOT NULL,
      question_romaji TEXT,
      options_json TEXT NOT NULL,
      correct_option_index INTEGER NOT NULL,
      explanation TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE placement_attempts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_level TEXT NOT NULL,
      local_day_key TEXT NOT NULL,
      question_ids_json TEXT NOT NULL,
      option_orders_json TEXT NOT NULL,
      answers_json TEXT,
      issued_at TEXT NOT NULL,
      submitted_at TEXT,
      score INTEGER,
      total_questions INTEGER NOT NULL,
      passed INTEGER
    );

    CREATE TABLE xp_award_claims (
      claim_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      xp_awarded INTEGER NOT NULL,
      day_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE user_vocabulary_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      vocabulary_id TEXT NOT NULL,
      mastery_level INTEGER NOT NULL DEFAULT 0,
      mastered INTEGER DEFAULT 0,
      review_count INTEGER DEFAULT 0,
      last_reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, vocabulary_id)
    );

    CREATE TABLE user_grammar_progress (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      grammar_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'studied',
      mastered INTEGER NOT NULL DEFAULT 0,
      study_count INTEGER NOT NULL DEFAULT 1,
      last_studied_at TEXT DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, grammar_id)
    );

    CREATE TABLE user_badges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      badge_type TEXT NOT NULL,
      badge_name TEXT,
      awarded_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, badge_type)
    );

    CREATE TABLE user_alerts (
      id TEXT PRIMARY KEY,
      recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      alert_type TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      read_at TEXT
    );
    CREATE INDEX user_alerts_recipient_created_idx ON user_alerts (recipient_id, created_at);

    CREATE TABLE user_reading_progress (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      story_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'in_progress',
      last_sentence_index INTEGER NOT NULL DEFAULT 0,
      quiz_score INTEGER DEFAULT 0,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, story_id)
    );

    CREATE TABLE xp_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL,
      source TEXT NOT NULL,
      ref_id TEXT,
      minutes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE user_streaks (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      lessons_completed INTEGER DEFAULT 0,
      minutes_studied INTEGER DEFAULT 0,
      xp INTEGER DEFAULT 0,
      PRIMARY KEY (user_id, date)
    );

    CREATE TABLE srs_cards (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      card_type TEXT NOT NULL,
      card_ref_id TEXT NOT NULL,
      ease_factor REAL NOT NULL DEFAULT 2.5,
      interval_days INTEGER NOT NULL DEFAULT 0,
      repetitions INTEGER NOT NULL DEFAULT 0,
      next_review_date TEXT NOT NULL,
      last_review_date TEXT,
      is_mastered INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, card_type, card_ref_id)
    );

    CREATE TABLE user_study_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      activity_type TEXT NOT NULL,
      level TEXT NOT NULL,
      item_id TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      score INTEGER,
      metadata TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE user_listening_progress (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scenario_id TEXT NOT NULL,
      level TEXT NOT NULL,
      listened_count INTEGER NOT NULL DEFAULT 1,
      best_score INTEGER,
      total_seconds INTEGER NOT NULL DEFAULT 0,
      last_listened_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, scenario_id)
    );

    CREATE TABLE user_koe_consents (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      consented_at TEXT,
      revoked_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE koe_ai_quotas (
      quota_key TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      day_key TEXT NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE user_koe_tough_words (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      word_key TEXT NOT NULL,
      japanese TEXT NOT NULL,
      reading TEXT NOT NULL,
      romaji TEXT NOT NULL DEFAULT '',
      meaning TEXT NOT NULL DEFAULT '',
      last_score INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 1,
      mastered INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, word_key)
    );
  `);

  let txQueue: Promise<void> = Promise.resolve();
  let txRelease: (() => void) | null = null;

  const poolShim: any = {
    async query(queryOrSql: string | { sql: string; rowsAsArray?: boolean }, rawParams: unknown[] = []) {
      const sqlStr = typeof queryOrSql === 'string' ? queryOrSql : queryOrSql.sql;
      const trimmed = sqlStr.trim();

      if (/^(BEGIN|START\s+TRANSACTION)\b/i.test(trimmed)) {
        const prev = txQueue;
        let release!: () => void;
        txQueue = new Promise<void>((res) => {
          release = res;
        });
        await prev;
        txRelease = release;
        const stmt = sqlite.prepare('BEGIN');
        stmt.run();
        return [{ affectedRows: 0, insertId: 0 }, []];
      }

      if (/^(COMMIT|ROLLBACK)\b/i.test(trimmed)) {
        try {
          const stmt = sqlite.prepare(trimmed.toUpperCase().startsWith('COMMIT') ? 'COMMIT' : 'ROLLBACK');
          stmt.run();
          return [{ affectedRows: 0, insertId: 0 }, []];
        } finally {
          const rel = txRelease;
          txRelease = null;
          rel?.();
        }
      }

      const rowsAsArray = typeof queryOrSql === 'object' && Boolean(queryOrSql.rowsAsArray);
      const translated = translateMysqlToSqlite(sqlStr, rawParams);
      const stmt = sqlite.prepare(translated.sql);

      if (/^\s*SELECT/i.test(translated.sql)) {
        if (!rowsAsArray) {
          return [stmt.all(...translated.params), []];
        }
        stmt.setReturnArrays(true);
        return [stmt.all(...translated.params), []];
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
        DELETE FROM user_koe_tough_words;
        DELETE FROM koe_ai_quotas;
        DELETE FROM user_koe_consents;
        DELETE FROM user_listening_progress;
        DELETE FROM user_study_sessions;
        DELETE FROM user_alerts;
        DELETE FROM user_reading_progress;
        DELETE FROM user_badges;
        DELETE FROM user_grammar_progress;
        DELETE FROM user_vocabulary_progress;
        DELETE FROM xp_award_claims;
        DELETE FROM xp_events;
        DELETE FROM user_streaks;
        DELETE FROM srs_cards;
        DELETE FROM placement_attempts;
        DELETE FROM placement_questions;
        DELETE FROM user_daily_goals;
        DELETE FROM sensei_conversations;
        DELETE FROM learning_attempts;
        DELETE FROM user_kanji_progress;
        DELETE FROM user_lesson_progress;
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
