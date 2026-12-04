# Checkpoint A Staging Verification Checklist

Run every check below against your **staging URL** (e.g. `https://staging.kandojapanese.cyou` or an allowlisted staging `*.vercel.app` host) backed by the **staging TiDB database** (`nihongo_staging`). Never run these checks against production.

---

## 1. Registration
1. Open `/register` in a clean private/incognito window.
2. Attempt registration with a short password (under 10 characters).
   - **Expected:** Client and server reject with `400` validation error requiring >= 10 characters.
3. Register a new test account (e.g. `staging-test+<timestamp>@example.com`) with a >= 10 character password.
   - **Expected:** `201` response, no `token`/`accessToken`/`refreshToken` in the JSON body, user lands on `/dashboard`, and DevTools **Application -> Local Storage** contains no auth tokens.

## 2. Login
1. Log out, then open `/login`.
2. Try logging in with an unknown email, then with the real email + wrong password.
   - **Expected:** Both return `401` with the **identical** generic error message (`Invalid email or password`).
3. Log in with the real credentials.
   - **Expected:** `200` response, no tokens in JSON body, redirected to `/dashboard`.

## 3. Cookie Attributes
1. Open browser DevTools -> **Application -> Cookies -> `<staging-origin>`**.
2. Inspect `__Host-kando_access`, `__Host-kando_refresh`, and `__Host-kando_csrf`.
   - **Expected:**
     - `__Host-kando_access`: `HttpOnly = true`, `Secure = true`, `SameSite = Lax`, `Path = /`, `Domain` empty (host-only).
     - `__Host-kando_refresh`: `HttpOnly = true`, `Secure = true`, `SameSite = Lax`, `Path = /`, `Domain` empty (host-only).
     - `__Host-kando_csrf`: `HttpOnly = false` (readable by same-origin JS), `Secure = true`, `SameSite = Lax`, `Path = /`, `Domain` empty.
     - Legacy `token` cookie: absent, and sending an old `Cookie: token=<jwt>` manually returns `401`.

## 4. Refresh Rotation & Reuse Detection
1. Copy the current `__Host-kando_refresh` cookie value (Cookie `R1`) from DevTools.
2. Trigger a refresh (`POST /api/auth/refresh` from DevTools console or wait for expiry / reload with expired access cookie).
   - **Expected:** `200` response; `Set-Cookie` issues a **new** `__Host-kando_refresh` value (`R2 != R1`) and a new `__Host-kando_access`.
3. Replay the old `R1` cookie against `POST /api/auth/refresh` (with valid Origin and `X-CSRF-Token`).
   - **Expected:** `401` (`REFRESH_REUSE_DETECTED`), and the entire session family is revoked — subsequent requests using `R2` also fail with `401` and clear cookies.

## 5. Logout-All
1. Sign in with the same account in two separate browser profiles/incognito windows (Session A and Session B).
2. In Session A, click **Log out of all devices** (or call `POST /api/auth/logout-all` with CSRF header).
   - **Expected:** `200` response, Session A cookies cleared.
3. In Session B, call `POST /api/auth/refresh` or reload once access expires.
   - **Expected:** `401` — Session B's refresh family is revoked and cannot mint a new access token.

## 6. Password Reset Email End-to-End
1. On `/forgot-password`, submit your staging test email.
   - **Expected:** Generic `200` confirmation message (identical whether email exists or not); `email_delivery_logs` in staging DB records `status = 'sent'` (or queued -> sent via cron) with `encrypted_payload = NULL`.
2. Open the received reset link (`/reset-password?token=...`).
   - **Expected:** Response/document enforces `Referrer-Policy: no-referrer`; token is not logged to server logs or analytics.
3. Submit a new >= 10 character password.
   - **Expected:** `200` confirmation; existing sessions/refresh families are revoked; reusing the same reset link fails with `400/401`; logging in with the **new** password succeeds.

## 7. CSRF & Origin Rejection
1. While signed in on staging, run in DevTools console:
   ```js
   fetch('/api/users/profile', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' })
   ```
   (omitting `X-CSRF-Token`).
   - **Expected:** `403` (`CSRF_TOKEN_INVALID`).
2. From `curl`, send a `POST /api/auth/logout` with a valid CSRF cookie/header but `Origin: https://evil.example`.
   - **Expected:** `403` (`CSRF_ORIGIN_DENIED`).
3. Send `POST /api/internal/cron/retry-emails` with `Authorization: Bearer wrong-secret` (no Origin/CSRF).
   - **Expected:** `403` (`CSRF_ORIGIN_DENIED`); with the real `CRON_SECRET`, it returns `200` without Origin/CSRF.

## 8. Public Profile Fields (`GET /api/users/:userId`)
1. **Unauthenticated** (`curl https://<staging-host>/api/users/<target-user-id>`):
   - **Expected:** Returns ONLY `{ id, username, currentLevel, avatarUrl, avatarId, avatarConfig, followersCount, followingCount }`. No `xpPoints`, `streakDays`, `verifiedStudyHours`, or `nativeLanguage`.
2. **Authenticated as another user**:
   - **Expected:** Adds `{ xpPoints, streakDays, lessonsCount, kanjiCount, vocabCount, createdAt, isFollowing, isSelf: false }`. Still no `verifiedStudyHours` or `nativeLanguage`.
3. **Authenticated as self**:
   - **Expected:** Adds `verifiedStudyHours` and `isSelf: true`.
4. **Opted-out user (`leagueOptOut = true`)** viewed by non-self:
   - **Expected:** `404` (`USER_NOT_FOUND`), identical to a non-existent user ID.

## 9. Placement Unavailable Notice
1. Visit `/profile`, `/settings`, and the level selector / `LevelProgressCard`, and open the placement modal (`LevelPlacementModal`).
   - **Expected:** All four locations display the in-app `"Placement test temporarily unavailable"` notice cleanly with no crashes or dead buttons.
2. Send `POST /api/users/qualify-placement` with `{ "targetLevel": "N3", "score": 100, "passed": true }` (with valid session + CSRF).
   - **Expected:** `503` (`PLACEMENT_TEMPORARILY_UNAVAILABLE`), and `users.currentLevel` / `studyLevel` remain unchanged.
