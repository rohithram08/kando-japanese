# Checkpoint C: Performance & Capacity Audit

## 1. Audit Findings (Code & Architecture)
- **SSE (`EventSource` / `text/event-stream`)**: None present in frontend or backend (no Vercel Serverless function timeout risk from long-lived SSE streams).
- **Polling & Request Storms**:
  - `src/hooks/useAlertInbox.js`: Previously polled `/api/users/alerts/inbox` every `60s` (`setInterval`) AND triggered an unthrottled pull on every `focus` and `visibilitychange` event with no exponential backoff on errors and hardcoded English strings (`"sent you a note"`, `"View profile"`).
  - `src/hooks/useLeague.js`: Previously polled `/api/league` every `60s` with `refetchOnWindowFocus: true` and `staleTime: 30s`.
  - `src/store/authStore.ts` (`refreshProfile`): Previously had no in-flight promise deduplication or `staleTime`, so parallel callers (`ProfilePage.jsx`) fired duplicate `GET /api/auth/me` requests.
- **Inbox Queries & Pagination**:
  - `backend/src/services/alertService.ts` (`getInbox`): Previously had no cursor pagination (`limit = 30`, no `before` cursor) and lacked a dedicated `(recipient_id, created_at)` index on `user_alerts`. Runs **2 DB queries** per request (paginated `INNER JOIN users` + unread count).
- **Serverless Temp/In-Memory Storage**:
  - `backend/src/routes/upload.ts`: Already fails closed (`501 UPLOAD_UNAVAILABLE`) when `process.env.VERCEL` is set so ephemeral disk writes are never faked as persistent.
  - `backend/src/services/emailService.ts`: `EMAIL_OUTBOX_DIR` is dev/test-only; production uses Resend/Brevo + TiDB `email_delivery_logs`.
  - `backend/src/middleware/rateLimit.ts`: `generalLimiter`, `aiLimiter`, `socialLimiter`, `progressUserLimiter` use `express-rate-limit` `MemoryStore` (per warm serverless instance; `authRateLimitService.ts` is durable in TiDB).

---

## 2. Repeatable Before/After Measurements (Simulated-Timer Measurements)
> **Note**: The `requests/min` and request-count numbers below are **simulated-timer measurements** from unit tests (`src/hooks/__tests__/checkpointC.perf.test.ts` using Vitest fake timers and `backend/src/routes/__tests__/checkpointC.test.ts` using SQLite), not real browser or production traffic data.

| Scenario (Simulated 60s Window — Fake Timers) | Before | After Checkpoint C |
| --- | --- | --- |
| `useAlertInbox`: initial mount + 5 focus & 5 visibility switches in 60s | **12 requests/min** (1 initial + 10 focus/vis + 1 interval) | **2 requests/min** (1 initial + 0 throttled focus/vis + 1 timer; **-83.3%**) |
| `useAlertInbox` on server error (`500`/`429`) over 3 minutes | **3 requests** (flat `60s` retry) | **Exponential backoff** (`60s -> 120s -> 240s -> 300s` cap) |
| `useLeague` background + focus switches (5 focus events in 2 min) | **7 requests** (`60s` poll + focus refetches) | **1–2 requests** (`120s` visible-only poll, `refetchOnWindowFocus: false`) |
| `refreshProfile()` 3 simultaneous + 1 follow-up call within 15s | **4 `GET /api/auth/me` requests** | **1 `GET /api/auth/me` request** (**-75%**) |
| `GET /api/users/alerts/inbox` DB queries per page | **3 queries** (1 auth session + 2 unpaginated inbox queries, max 100) | **3 queries** (1 auth session + 2 cursor-paginated queries, `limit` capped at `50` + `0017` `(recipient_id, created_at)` index) |
