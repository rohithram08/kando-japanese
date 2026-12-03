import { pool } from '../db/index.js';

let ensurePromise: Promise<void> | null = null;

export function isMissingTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; errno?: number; message?: string; cause?: unknown };
  const msg = String(e.message || '');
  if (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146 || msg.includes("doesn't exist")) {
    return true;
  }
  return Boolean(e.cause && isMissingTableError(e.cause));
}

export async function ensureStudyAndListeningTables(): Promise<void> {
  if (!pool || typeof pool.query !== 'function') return;
  if (!ensurePromise) {
    ensurePromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_study_sessions (
          id varchar(36) NOT NULL PRIMARY KEY,
          user_id varchar(36) NOT NULL,
          activity_type varchar(32) NOT NULL,
          level varchar(10) NOT NULL,
          item_id varchar(128) NOT NULL,
          duration_seconds int NOT NULL DEFAULT 0,
          completed boolean NOT NULL DEFAULT false,
          score int NULL,
          metadata text NULL,
          created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX study_sessions_user_created_idx (user_id, created_at),
          INDEX study_sessions_user_activity_idx (user_id, activity_type, created_at)
        )
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_listening_progress (
          id varchar(36) NOT NULL PRIMARY KEY,
          user_id varchar(36) NOT NULL,
          scenario_id varchar(64) NOT NULL,
          level varchar(10) NOT NULL,
          listened_count int NOT NULL DEFAULT 1,
          best_score int NULL,
          total_seconds int NOT NULL DEFAULT 0,
          last_listened_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE INDEX listening_progress_user_scenario_unique (user_id, scenario_id),
          INDEX listening_progress_user_level_idx (user_id, level)
        )
      `);
    })().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

/**
 * Executes a DB operation that touches study-sessions / listening-progress tables.
 * If production DB is missing migration 0013 tables, creates them idempotently once
 * and retries so the endpoint never fails with HTTP 500.
 */
export async function withStudyTablesRecovery<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    await ensureStudyAndListeningTables();
    return operation();
  }
}
