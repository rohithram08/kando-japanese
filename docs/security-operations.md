# Checkpoint A Security & Migration Operations Runbook

## 1. Zero-Downtime `JWT_SECRET` Rotation
Access tokens are signed with `env.JWT_SECRET` (15m lifetime), while refresh tokens are opaque random secrets stored only as SHA-256 hashes in `auth_refresh_tokens` (they do **not** depend on `JWT_SECRET`).

To rotate `JWT_SECRET` **without logging users out**:
1. Copy the current `JWT_SECRET` value into **`JWT_PREVIOUS_SECRETS`** in Vercel env vars.
2. Generate a new 64+ character random secret and set it as **`JWT_SECRET`**.
3. Redeploy backend.
   - New tokens & OAuth states/CSRF cookies are signed with the new `JWT_SECRET`.
   - Active 15-minute access tokens, CSRF cookies, and in-flight OAuth handoffs signed by the old key remain valid via `getJwtVerificationSecrets()`.
   - When an access token refreshes (`POST /api/auth/refresh`) or 30 days pass (or after 30 days when old CSRF cookies cycle), old keys can safely be cleared from `JWT_PREVIOUS_SECRETS`.
   - **What if you rotate `JWT_SECRET` WITHOUT `JWT_PREVIOUS_SECRETS`?** Active access cookies fail verification -> frontend `client.ts` transparently calls `/auth/refresh` (which checks the DB-backed opaque refresh token!) and re-mints valid access + CSRF cookies seamlessly for sessions with active refresh cookies, EXCEPT any user whose browser submits a mutation before refreshing CSRF would receive a fresh CSRF cookie cleanly on retry. Keeping `JWT_PREVIOUS_SECRETS` for at least 24 hours makes rotation 100% invisible.

---

## 2. Git History Secret Purge Reference (DO NOT RUN BLINDLY)
Current 133-commit scan found **0 live leaked credentials** (all `.env*` commits in history touched only `.env.example`). Should you ever need to purge an accidentally committed credential from git history:

```powershell
# 1. Verify secret detection locally first with gitleaks:
gitleaks detect --source . --config .gitleaks.toml --verbose

# 2. Install git-filter-repo and create a fresh mirror clone backup:
git clone --mirror https://github.com/<org>/<repo>.git repo-backup.git

# 3. Purge a specific leaked file across all history:
git filter-repo --invert-paths --path <path-to-leaked-file>

# OR scrub literal secret strings via an expressions file (one secret per line):
# Create secrets-to-scrub.txt outside the repo, then run:
git filter-repo --replace-text ../secrets-to-scrub.txt

# 4. Rotate the leaked credential immediately at the provider, then force-push:
git push --force --all
git push --force --tags
```

---

## 3. Read-Only SQL Query: High Level With Near-Zero Verified Progress (DO NOT RUN ON PROD WITHOUT READ-ONLY ACCESS)
Lists accounts holding elevated `study_level` or `current_level` (`N4`–`N1`) despite minimal verified activity across lessons, kanji, vocabulary, grammar, reading stories, study sessions, and XP:

```sql
SELECT
  u.id,
  u.username,
  u.study_level,
  u.current_level,
  u.xp_points,
  u.created_at,
  COALESCE(l.lesson_cnt, 0) AS lessons_done,
  COALESCE(k.kanji_cnt, 0) AS kanji_seen,
  COALESCE(v.vocab_cnt, 0) AS vocab_seen,
  COALESCE(g.grammar_cnt, 0) AS grammar_seen,
  COALESCE(r.reading_cnt, 0) AS stories_completed,
  COALESCE(s.session_sec, 0) AS study_seconds
FROM users u
LEFT JOIN (
  SELECT user_id, COUNT(*) AS lesson_cnt
  FROM user_lesson_progress
  WHERE status = 'completed'
  GROUP BY user_id
) l ON l.user_id = u.id
LEFT JOIN (
  SELECT user_id, COUNT(*) AS kanji_cnt
  FROM user_kanji_progress
  WHERE recognition_level >= 1
  GROUP BY user_id
) k ON k.user_id = u.id
LEFT JOIN (
  SELECT user_id, COUNT(*) AS vocab_cnt
  FROM user_vocabulary_progress
  WHERE mastery_level >= 1
  GROUP BY user_id
) v ON v.user_id = u.id
LEFT JOIN (
  SELECT user_id, COUNT(*) AS grammar_cnt
  FROM user_grammar_progress
  GROUP BY user_id
) g ON g.user_id = u.id
LEFT JOIN (
  SELECT user_id, COUNT(*) AS reading_cnt
  FROM user_reading_progress
  WHERE status = 'completed'
  GROUP BY user_id
) r ON r.user_id = u.id
LEFT JOIN (
  SELECT user_id, COALESCE(SUM(duration_seconds), 0) AS session_sec
  FROM user_study_sessions
  GROUP BY user_id
) s ON s.user_id = u.id
WHERE (u.study_level IN ('N4', 'N3', 'N2', 'N1') OR u.current_level IN ('N4', 'N3', 'N2', 'N1'))
  AND u.xp_points < 250
  AND (
    COALESCE(l.lesson_cnt, 0)
    + COALESCE(k.kanji_cnt, 0)
    + COALESCE(v.vocab_cnt, 0)
    + COALESCE(g.grammar_cnt, 0)
    + COALESCE(r.reading_cnt, 0)
  ) <= 3
ORDER BY u.study_level DESC, u.xp_points ASC;
```

---

## 4. What Checkpoint B Needs for Server-Graded Placement
1. Move `src/data/placementTests.ts` question prompts, options, and **correct answers** into `backend/src/services/placementService.ts` (never sending `correctAnswer` indexes to the browser).
2. `POST /api/users/placement/start`: issues a short-lived signed/DB attempt (`placement_attempts` table with `attemptId`, `userId`, `targetLevel`, `questionIds`, `expiresAt`, cooldown timestamp).
3. `POST /api/users/qualify-placement`: accepts ONLY `{ attemptId, answers: { [questionId]: chosenIndex } }`, verifies attempt ownership/expiry/single-use atomically, grades strictly on the server, and promotes `studyLevel` only if server score >= passing threshold (80%).

---

## 5. Benchmarking `@node-rs/argon2` on Vercel Preview Deployment
Local Windows Node `v24.13.0` benchmark (`memoryCost=19456 KiB` [19 MiB OWASP min], `timeCost=3`, `parallelism=1`):
- Hash: **~48–75ms** (`19 MiB, t=2`: `48.0ms`, `verify`: `38.2ms`; `32 MiB, t=3`: `109.6ms`).

To verify `@node-rs/argon2` NAPI-RS Linux binary loading & measure actual serverless CPU timing on Vercel Preview:
1. Push branch `security/checkpoint-a` to GitHub (Vercel creates a Preview deployment automatically for the branch, or run `vercel` without `--prod`).
2. Point Preview env vars at your **staging** TiDB branch/database (`DATABASE_*`, `JWT_SECRET`, `CORS_ORIGINS=<preview-url>`).
3. Register a throwaway test user on the Preview URL (`POST /api/auth/register` or `/login`) and measure end-to-end TTFB (`Measure-Command` / browser DevTools Timing tab), plus confirm zero `No native build found` runtime errors in Vercel Preview Function Logs.
4. *(If `/register` cold + Argon2id exceeds 500ms on Vercel Hobby vCPU, keep `memoryCost: 19456` and adjust `timeCost` between `2` and `3` per OWASP Cheat Sheet.)*

---

## 6. TiDB Cloud Starter Backup & Safe Migration Steps
Before applying `backend/src/db/migrations/0014_checkpoint_a_auth_email_security.sql` to staging or production:

### Step 1: Take a TiDB Backup Snapshot / Export
1. Open **TiDB Cloud Console -> My TiDB -> Select Cluster -> Data -> Backup**.
   - On TiDB Cloud Starter (Free), check the latest daily snapshot under **Data -> Backup**.
2. Create an immediate manual export before schema changes:
   - Navigate to **Data -> Import** (Exports are located under Import/Export view) -> **Export Data to -> Local File** (or S3/GCS) -> format **SQL** + **Gzip**.
   - Or via `ticloud` CLI:
     ```bash
     ticloud serverless export create -c <cluster-id> --filter "<database_name>.*"
     ```
3. Download and verify the SQL archive locally before proceeding.

### Step 2: Review & Run on Staging First
1. Inspect `backend/src/db/migrations/0014_checkpoint_a_auth_email_security.sql` carefully (creates 5 additive tables: `auth_sessions`, `auth_refresh_tokens`, `password_reset_tokens`, `auth_rate_limits`, `email_delivery_logs`; makes zero destructive changes to existing tables).
2. Run migration on **staging** `.env` (`cd backend && npm run db:migrate`), then verify smoke login, refresh, logout-all, and password reset on Preview.

### Step 3: Rollback Note
If reverting Checkpoint A after migration `0014`, deploy previous code revision first (ensuring traffic stops referencing the new tables), then execute:
```sql
DROP TABLE IF EXISTS `email_delivery_logs`;
DROP TABLE IF EXISTS `auth_rate_limits`;
DROP TABLE IF EXISTS `password_reset_tokens`;
DROP TABLE IF EXISTS `auth_refresh_tokens`;
DROP TABLE IF EXISTS `auth_sessions`;
```
Remove `0014_checkpoint_a_auth_email_security` from `__drizzle_migrations` if tracking manually.

---

## 7. Checkpoint B1–E Operational Controls & CI Gates
- **CI Gates (Every Push & PR)**:
  - `.github/workflows/backend-tests.yml`: runs backend `tsc --noEmit`, `npm run build`, and `vitest run` against a real `mysql:8.0` service container (testing migrations `0014`–`0017`).
  - `.github/workflows/ci-quality.yml`: runs frontend `vite build`, full frontend `vitest run`, and `gitleaks/gitleaks-action@v2` (`fetch-depth: 0`) against `.gitleaks.toml`.
- **Placement Security (`B1`)**: Answer keys live strictly in `placement_questions` (imported only via local CLI `npm --prefix backend run import:placement -- <file>`); `PLACEMENT_ENABLED=false` disables placement without a code redeploy.
- **XP & League Integrity (`B3` / `F`)**: `xp_award_claims` (`0016`) + `SELECT ... FOR UPDATE` on the user row enforces atomic idempotency and `DAILY_XP_CAP` (default `500`) across concurrent replays; `xp_award_claims` + `DAILY_XP_CAP` is the real, durable control.
- **Best-Effort Per-Instance Rate Limiting (`progressUserLimiter`, etc.)**: `progressUserLimiter` (`PROGRESS_RATE_LIMIT_PER_MIN`, default `60`), `generalLimiter`, `aiLimiter`, and `socialLimiter` use Express `MemoryStore` (best-effort per warm Vercel function instance; not shared across cold starts/instances). Durable abuse controls live in TiDB (`authRateLimitService.ts`, `xp_award_claims` + `DAILY_XP_CAP`, `placement_attempts`).
- **Release & Rollback Sequence**: Follow [docs/release-plan.md](./release-plan.md) for stacked merge order (`A -> B1 -> B2 -> B3 -> C -> D -> E`) and `0014 -> 0017` migration/rollback steps.
