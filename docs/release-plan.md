# Kando Japanese — Release & Rollback Plan

## 1. Exact Branch Merge Order (Into `main`)
Merge strictly in stacked order after staging verification passes:
1. `security/checkpoint-a` (`A` — auth cookies, rotating refresh tokens, CSRF/Origin, Argon2id, durable rate limits, email failover, `GET /api/users/:userId` split, staging isolation)
2. `feature/checkpoint-b` (`B1` — server-side daily goals in `users.timezone`, guarded browser timezone sync, server-graded placement + CLI importer)
3. `feature/checkpoint-b2` (`B2` — removed duplicated `stories.json`, lazy-loaded versioned `public/data/reading/v1/` with immutable CDN headers)
4. `feature/checkpoint-b3` (`B3` — atomic `xp_award_claims`, `DAILY_XP_CAP`, server-flat XP rewards, `progressUserLimiter`)
5. `feature/checkpoint-c` (`C` — `docs/perf-audit.md`, `0017` inbox index, paginated inbox, `useAlertInbox` dedupe/backoff, `useLeague` 120s visible-only poll, `refreshProfile` dedupe)
6. `feature/checkpoint-d` (`D` — hardened mic error classification, track/`AudioContext` release on unmount, text-only fallback, `docs/audio-test-matrix.md`)
7. `feature/checkpoint-e` (`E` — release plan, full CI with MySQL 8 + frontend + gitleaks, updated security ops)
8. `feature/checkpoint-f-hardening` (`F` — B3/streak/XP-cap concurrency hardening, injected test seam, `(created_at, id)` inbox cursor, C/B2 UI & tree-shaking follow-ups, expanded `mysqlReal.test.ts`)
9. `feature/checkpoint-g1` (`G1` — Koe Lab (声ラボ) AI pronunciation studio, migration `0018`, deterministic mora diff + Tamil/EN curated tips, revocable consent, durable daily quotas, `My Tough Words`, `0.65x` slow-mo)

---

## 2. Database Migration Order (Staging First, Then Production)
1. Take a pre-migration TiDB Cloud snapshot / logical backup (`mysqldump` or TiDB Cloud Console snapshot).
2. Apply migrations in order:
   1. `backend/src/db/migrations/0014_checkpoint_a_auth_email_security.sql`
   2. `backend/src/db/migrations/0015_checkpoint_b1_goals_placement.sql`
   3. `backend/src/db/migrations/0016_checkpoint_b3_xp_integrity.sql`
   4. `backend/src/db/migrations/0017_checkpoint_c_inbox_indexes.sql`
3. After `0015`, import your authored placement question bank (`>= 24` active questions per level `N4`–`N1`) via local CLI:
   ```powershell
   npm --prefix backend run import:placement -- <path-to-questions.json|csv>
   ```

---

## 3. Backup & Rollback Steps Per Migration
Every migration is additive and includes a rollback block at the bottom of its `.sql` file:
- **0017 rollback**: `DROP INDEX user_alerts_recipient_created_idx ON user_alerts;`
- **0016 rollback**: `DROP TABLE IF EXISTS xp_award_claims;`
- **0015 rollback**:
  ```sql
  DROP TABLE IF EXISTS placement_attempts;
  DROP TABLE IF EXISTS placement_questions;
  DROP TABLE IF EXISTS user_daily_goals;
  ALTER TABLE users DROP COLUMN timezone_user_set;
  ```
- **0014 rollback**:
  ```sql
  DROP TABLE IF EXISTS email_delivery_logs;
  DROP TABLE IF EXISTS auth_rate_limits;
  DROP TABLE IF EXISTS password_reset_tokens;
  DROP TABLE IF EXISTS auth_refresh_tokens;
  DROP TABLE IF EXISTS auth_sessions;
  ```

---

## 4. Environment Variable Diff (Staging vs Production)

| Variable | Staging / Preview | Production |
| --- | --- | --- |
| `NODE_ENV` | `production` | `production` |
| `DATABASE_HOST` / `NAME` | Staging TiDB branch (`nihongo_staging`) | Production TiDB cluster (`nihongo_master`) |
| `JWT_SECRET` / `EMAIL_ENVELOPE_KEY` / `CRON_SECRET` | Unique staging 64+ char secrets | Unique production 64+ char secrets |
| `FRONTEND_URL` | `https://staging.kandojapanese.cyou` | `https://kandojapanese.cyou` |
| `CORS_ORIGINS` | Staging domain + exact allowlisted staging `*.vercel.app` hosts | `https://kandojapanese.cyou,https://www.kandojapanese.cyou` |
| `EMAIL_PROVIDER` | `outbox` (or `auto` with staging Resend test key) | `auto` (Resend primary + Brevo fallback) |
| `PLACEMENT_ENABLED` | `true` (after importing `>= 24` questions/level) | `true` (after importing `>= 24` questions/level) |
| `DAILY_XP_CAP` | `500` | `500` |
| `PROGRESS_RATE_LIMIT_PER_MIN` | `60` | `60` |

---

## 5. Feature Flags / Kill Switches (No Redeploy Required)
Change the environment variable in Vercel Project Settings -> Environment Variables (and redeploy/restart functions if Vercel requires env refresh — no code change needed):
- **Disable JLPT Placement**: `PLACEMENT_ENABLED=false` (returns `503 PLACEMENT_DISABLED` immediately).
- **Adjust Placement Thresholds/Limits**: `PLACEMENT_QUESTIONS_PER_ATTEMPT`, `PLACEMENT_PASS_SCORE`, `PLACEMENT_MIN_POOL_PER_LEVEL`, `PLACEMENT_COOLDOWN_MINUTES`, `PLACEMENT_DAILY_CAP`, `PLACEMENT_MIN_DURATION_SECONDS`, `PLACEMENT_ATTEMPT_EXPIRY_MINUTES`.
- **Halt Outbound Emails**: `EMAIL_PROVIDER=outbox` or `EMAIL_DAILY_CAP=0`.
- **Tighten XP / Progress Caps**: lower `DAILY_XP_CAP` or `PROGRESS_RATE_LIMIT_PER_MIN`.

---

## 6. Consolidated Staging Verification Checklist (A–D)
1. **Checkpoint A**: Complete [docs/staging-test-checklist.md](./staging-test-checklist.md) (register, login, `__Host-` cookie flags, refresh rotation + reuse revocation, logout-all, password reset email end-to-end, CSRF/Origin `403`, `GET /api/users/:userId` privacy split).
2. **Checkpoint B1**: Confirm `users.timezone` auto-syncs once from browser, manual `UTC` in Settings is never overwritten, `<DailyGoal />` counts server-recorded rows and persists dismissals across devices, and server-graded placement enforces `8` questions, `>= 7` pass, `>= 30s` min duration, `15m` cooldown, `3/day` cap, no answer-key leak, and no level downgrade.
3. **Checkpoint B2**: Confirm Network tab on `/reading` loads only `/data/reading/v1/n5_stories.json` (or unlocked level) with `Cache-Control: public, max-age=31536000, immutable`.
4. **Checkpoint B3**: Replay `POST /api/progress/lessons` and `PUT /api/srs/cards/:id/review` -> confirm XP awards once, repeat practice still saves, and `429 PROGRESS_RATE_LIMITED` triggers above `PROGRESS_RATE_LIMIT_PER_MIN`.
5. **Checkpoint C**: Confirm `GET /api/users/alerts/inbox?limit=20` returns `nextCursor` and tab switching does not trigger rapid `/alerts/inbox` or `/auth/me` storms.
6. **Checkpoint D**: Verify [docs/audio-test-matrix.md](./audio-test-matrix.md) on real Chrome/Safari/Android devices and with Zoom/Meet active.
