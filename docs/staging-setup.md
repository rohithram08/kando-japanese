# Staging & Preview Environment Isolation Guide

This setup ensures Vercel **Preview** and **Staging** deployments never send requests to the production API (`kando-japanese-api.vercel.app`) or touch the production TiDB database.

---

## 1. Host-Scoped Frontend Rewrites (`vercel.json`)
[vercel.json](../vercel.json) isolates API traffic by exact incoming `Host` header:
- **Production hosts** (`kandojapanese.cyou`, `www.kandojapanese.cyou`) -> `https://kando-japanese-api.vercel.app/api/:path*`
- **Explicit Staging hosts** (`staging.kandojapanese.cyou`, `kando-japanese-staging.vercel.app`, `kando-japanese-git-security-checkpoint-a.vercel.app`) -> `https://kando-japanese-api-staging.vercel.app/api/:path*`

Assumed staging hostnames:
- `staging.kandojapanese.cyou` (custom staging domain)
- `kando-japanese-staging.vercel.app` (dedicated Vercel staging project domain)
- `kando-japanese-git-security-checkpoint-a.vercel.app` (branch preview URL for `security/checkpoint-a`)

**Production isolation guarantee:** Real users cannot reach production through any `*.vercel.app` address (neither the explicit staging `*.vercel.app` hostnames, which route only to `kando-japanese-api-staging.vercel.app`, nor any other `*.vercel.app` preview URL, which does not match either API rewrite and therefore cannot proxy to `kando-japanese-api.vercel.app`). If your Vercel branch preview uses a different exact `*.vercel.app` hostname, add that exact hostname to the staging `has` regex in `vercel.json` and to staging `CORS_ORIGINS` rather than using a wildcard `*.vercel.app`.

*(Optional override: setting `VITE_API_URL` in Vercel **Preview** environment variables overrides `/api` at build time if you deploy a custom staging backend hostname.)*

To run the real MySQL 8 integration test (`mysqlReal.test.ts`) locally with Docker: `docker compose -f docker-compose.test.yml up -d && npm --prefix backend run test:mysql` (CI also runs it automatically on every push and pull request via `.github/workflows/backend-tests.yml`).

---

## 2. Separate Staging Backend Project & TiDB Branch
1. **Create a Staging TiDB Database / Branch:**
   - In TiDB Cloud Console, create a **branch** (or dedicated Starter cluster) named `nihongo_staging` separate from production.
   - Never share production `DATABASE_HOST`, `DATABASE_USER`, or `DATABASE_PASSWORD` with Preview/Staging environments.
2. **Create a Dedicated Staging Backend Project on Vercel (`kando-japanese-api-staging`):**
   - Root Directory: `backend`
   - Production branch: `security/checkpoint-a` (or `staging`)
   - Configure **Preview / Staging-only Environment Variables** (distinct from Production):
     ```env
     NODE_ENV=production
     DATABASE_HOST=<staging-tidb-host>
     DATABASE_PORT=4000
     DATABASE_USER=<staging-tidb-user>
     DATABASE_PASSWORD=<staging-tidb-password>
     DATABASE_NAME=nihongo_staging
     DATABASE_SSL=true

     JWT_SECRET=<unique-staging-64-char-secret>
     EMAIL_ENVELOPE_KEY=<unique-staging-64-char-secret>
     CRON_SECRET=<unique-staging-cron-secret>

     FRONTEND_URL=https://staging.kandojapanese.cyou
     CORS_ORIGINS=https://staging.kandojapanese.cyou,https://<your-preview-url>.vercel.app

     EMAIL_PROVIDER=outbox
     # Or test Resend with a staging-only test key & non-prod recipient allowlist
     ```
3. **Add Preview Origins to Staging `CORS_ORIGINS`:**
   - Include your staging custom domain (`https://staging.kandojapanese.cyou`) and the exact Vercel Preview URL (`https://<branch-hash>.vercel.app`) in the staging backend's `CORS_ORIGINS` so CORS and CSRF `Origin`/`Referer` checks pass on staging without opening production.

---

## 3. Staging Migration & Verification Order
1. Run migration `0014` against **staging only**:
   ```powershell
   cd backend
   # Ensure .env points ONLY to staging DB
   npm run db:migrate
   ```
2. Verify register, login, refresh rotation, reuse detection, CSRF denial, and password reset on the staging/preview URL.
3. Confirm production database row counts and tables remain completely unchanged.
