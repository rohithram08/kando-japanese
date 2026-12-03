import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pool } from '../../db/index.js';
import {
  isMissingTableError,
  withStudyTablesRecovery,
} from '../ensureStudyTables.js';

vi.mock('../../db/index.js', () => ({
  db: {},
  pool: {
    query: vi.fn().mockResolvedValue([{}]),
  },
}));

describe('ensureStudyTables recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('detects MySQL / TiDB missing table errors cleanly', () => {
    expect(isMissingTableError({ code: 'ER_NO_SUCH_TABLE' })).toBe(true);
    expect(isMissingTableError({ errno: 1146 })).toBe(true);
    expect(isMissingTableError({ message: "Table 'nihongo_master.user_listening_progress' doesn't exist" })).toBe(true);
    expect(isMissingTableError({ cause: { code: 'ER_NO_SUCH_TABLE' } })).toBe(true);
    expect(isMissingTableError({ code: 'ER_DUP_ENTRY', message: 'Duplicate' })).toBe(false);
  });

  it('auto-creates study/listening tables and retries when ER_NO_SUCH_TABLE occurs', async () => {
    let calls = 0;
    const result = await withStudyTablesRecovery(async () => {
      calls += 1;
      if (calls === 1) {
        const err: any = new Error("Table 'nihongo_master.user_study_sessions' doesn't exist");
        err.code = 'ER_NO_SUCH_TABLE';
        throw err;
      }
      return { ok: true };
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('rethrows non-missing-table errors without masking real failures', async () => {
    await expect(
      withStudyTablesRecovery(async () => {
        throw new Error('Connection lost');
      })
    ).rejects.toThrow('Connection lost');
  });
});
