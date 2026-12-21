# DREXDEL — PRODUCTION READINESS AUDIT

**Audit date:** 2026-09-01
**Scope:** `drexdel-backend` (API + workers) and `drexdelnative` (Expo mobile app)
**Verdict: ❌ NOT PRODUCTION READY — 5 blocker-level defects will prevent launch**

---

## 🔴 BLOCKER 1 — The backend does not boot (missing runtime dependencies)

- `authController.ts` does `import bcrypt from 'bcrypt'` but **`bcrypt` is NOT in `drexdel-backend/package.json`** (verified via `npm ls bcrypt` → empty).
- `db.ts` references `better-sqlite3` in the `FALLBACK_SQLITE` health path; **not installed**.
- `src/services/api.js` imports `axios` but **`axios` is NOT in `drexdelnative/package.json`** (verified via `npm ls axios` → empty).

**Impact:** The API process throws at module load on `authController` import → crash-loop on boot. Any screen importing `api.js` crashes the mobile bundle.
**Fix:** Add `bcrypt`/`@types/bcrypt` and `axios` to the correct `package.json`s (pin exact versions). Remove or gate the `better-sqlite3` fallback behind an optional install.

## 🔴 BLOCKER 2 — The history of the schema is not in version control (fresh deploys cannot migrate)

- Root `.gitignore` line 13: **`prisma/migrations/` is ignored** — no migration is ever committed.
- `git status` shows the original `prisma/migrations/20260615133811_init/migration.sql` is **deleted**, while all 7 replacement migrations are **untracked**.
- `git status` shows the **entire mobile app, every controller, all workers, `.github/`, `RUNBOOK.md`, `scripts/`, `k6/`, `__tests__/` are untracked** — the production codebase is effectively not committed.

**Impact:** `npm run db:migrate` (deploy) on a clean checkout has zero migration files → cannot create the schema. A single `git clean -fdx` or lost machine destroys the entire deliverable.
**Fix:** Remove `prisma/migrations/` from `.gitignore`, commit all migrations and source. Add a `git add -A` discipline + CI job that asserts `git status --porcelain` is clean after checkout.

## 🔴 BLOCKER 3 — Two payment flows are simulated or broken (money + tickets never join up)

1. **Airtel Money is a simulation.** `airtelGateway.ts` logs `"[AirtelGateway] Simulating collection for..."` and returns a fake `AIRTEL-TX-<random>` reference with `success: true` — producing `held_in_escrow` without any real provider call. It is exposed as a public payment method (`AIRTEL_MONEY`) in `checkoutSchema` and the payment worker. **Disable this method until a real gateway is implemented.**
2. **Stripe webhook cannot issue tickets.** `handleStripeWebhook` → `handleTelecomCallback`, but `handleTelecomCallback`:
   - responds `200` **before** doing work and then runs async processing;
   - checks `TELECOM_WEBHOOK_SECRET` HMAC against an `X-Webhook-Signature` header — **Stripe does not send that header** (it sends `Stripe-Signature`), and the raw body shape is lost through `req.body = {...}` reassignment;
   - its `return` statements inside `if` blocks produce an exception path that can cause an unhandled rejection.
   → Real Stripe `payment_intent.succeeded` events will **never** mint a ticket.
3. **MoMo worker loses the gateway reference.** `paymentQueue.ts` on `gatewayResult.success` does nothing — it never persists `gatewayReference` (the MTN `X-Reference-Id`) to the `Payment` row, so the telecom webhook has no way to correlate the callback to a transaction. This silently strands every MTN MoMo payment in PENDING.
4. **No webhook-miss reconciliation.** `mtnMoMoGateway.checkTransactionStatus()` exists and is never called. Any missed callback (outage, timeout) leaves the user paid but ticketless forever.
5. **No refund/dispute flow at all.** Schema has `REFUNDED`/`DISPUTED`, but no endpoint, worker, or provider-refund call exists. A launch without refunds is a legal/CS blocker.

**Fix:** Implement provider-specific webhook handlers (Stripe signature for Stripe; HMAC for telecom), persist `gatewayReference` on worker success, add a reconciliation cron that polls MTN for PENDING payments, and add an admin/refund flow before accepting live payments.

## 🔴 BLOCKER 4 — Ticket QR security is broken and forgeable

- **Backend:** `ticketSecurity.ts` hardcodes `TICKET_SYSTEM_SALT = 'DREXDEL_CORE_SYSTEM_SALT'` in source. Anyone with source access (or an app binary) knows the salt; combined with the per-ticket `secretSeed` stored in the DB and returned to the client (`cryptographicToken`), an attacker can mint valid-looking signatures.
- **Mobile:** `qrCryptoSigner.ts` implements a **32-bit non-cryptographic rolling hash** (`(hash << 5) - hash + charCode`), uses a **different salt** (`DREXDEL_CORE_SYSTEM_SECURE_SALT_2026`), and produces a **different envelope** (no ticketId embedded) than the backend `generateTicketSignature`. A QR rendered from mobile cannot be verified by `verifyTicketSignature`, and vice versa.
- **Envelope mismatch:** backend envelope is `DREXDEL_SECURE_AUTH_<hash>_<tierId>_<ticketId>`; mobile is `DREXDEL_SECURE_AUTH_<hash>_<tierId>` (no ticketId) → `parseTicketIdFromQr` fails.

**Impact:** Gate scanning is broken end-to-end; anything that does validate is forgeable.
**Fix:** Move the salt to `TICKET_SYSTEM_SALT` env (and a mobile analogue under `EXPO_PUBLIC_`, opaque), share one canonical signing implementation across backend+mobile (JS library), and never return `cryptographicToken`/`secretSeed` to the client.

## 🔴 BLOCKER 5 — Password reset can be hijacked (no OTP gate on reset)

`resetPassword()` in `authController.ts`:
- looks up the user by email/phone; checks only password strength in the schema;
- **does not require the OTP to have been verified**, does not check any pre-auth flag.
Anyone who knows a victim's email/phone can POST `/v1/auth/reset-password` and set a new password. The OTP is optional — `verifyOtp` just deletes the stored code.
Also: `requestAccountRescueOtp` returns `destinationType: 'email' | 'sms'` in the response → **account enumeration**.

**Fix:** Issue a short-lived signed reset token only after OTP verification (store `otp:verified:<userId>` in Redis), require it in `resetPassword`, remove `destinationType`, and rate-limit OTP attempts (currently unbounded brute-force on 6-digit codes stored in Redis with no attempt counter).

---

## 🟠 HIGH — Security & abuse

| # | Finding | Location |
|---|---------|----------|
| H1 | In-memory rate limiting only; no Redis store → bypassed on multi-instance; no `trust proxy` → all clients share one IP behind a LB | `app.ts` L48–60 |
| H2 | `checkRateLimit` returns `true` (pass) whenever Redis is unavailable → abuse protection silently disabled | `authController.ts` L79–96 |
| H3 | JWT consumed token blacklist via Redis; when Redis is down `cacheGet` returns `null` → revoked tokens still work | `middleware/auth.ts` L73 |
| H4 | Socket.IO auth uses `jwt.verify(token, secret)` with no algorithms whitelist and no JWKS path | `chatBroker.ts` L64–71 |
| H5 | No Socket.IO rate limiting; `send_message`/`send_dm` hit the DB per event → a few hundred bots can saturate the DB | `chatBroker.ts` |
| H6 | `verifyRoomAccess` only checks `status: 'BOOKED'` — doesn't verify the event is PUBLISHED/not CANCELLED or that the event time hasn't passed | `chatBroker.ts` L401–412 |
| H7 | Realtime sessions map is in-memory per process; with Redis adapter off, multi-instance rooms don't share sessions (typing/calls break) | `chatBroker.ts` |
| H8 | `transactionId = 'tx_'+Date.now()+randomUUID().slice(0,8)` — timestamp-guessable + ~4B collision space; no catch on `@unique` conflict → 500s | `paymentController.ts` L128 |
| H9 | `getPaymentStatus` reveals any payment to any STAFF/ADMIN with no audit trail | `paymentController.ts` L255 |
| H10 | No pagination upper-bound on many list endpoints (chat history `take: 50` fixed is fine, but conversation/message listing in controllers should be checked) | controllers |
| H11 | No request-size limit on webhook raw body endpoints (express.raw unbounded) → memory DoS | `app.ts` L82, L139 |
| H12 | `SENTRY_DSN` documented + wired but `@sentry/node` is **not installed** → monitoring is a no-op | `package.json` vs `monitoring.ts` |

## 🟠 HIGH — Operations & reliability

- **O1** `redisUnavailable` is latched `true` forever after the first Redis error → app permanently degrades (no blacklist, no rate-limit, no dedup) even after Redis recovers — `redis.ts` L26/L34.
- **O2** BullMQ connections lack `maxRetriesPerRequest: null` → under backpressure, jobs can wedge (`getRedisConnection`, `paymentQueue.ts`).
- **O3** `gracefulShutdown` does not flush/close Redis or Socket.IO; HTTP `server.close` has no timeout on active connections — drains forever or force-exits at 30s.
- **O4** `chatBroker.initialize(server).catch(...)` — the server starts even when WebSocket init fails; no `ready` gate on realtime.
- **O5** Workers start with no `maxRetriesPerRequest`, no per-worker Redis health gate; `paymentLedgerWorker` fatals on BullMQ reconnect with defaults.
- **O6** `ticketWorker` concurrency 100 issues a push per ticket with no Expo receipts cleanup → dead-token churn.
- **O7** `FALLBACK_SQLITE=true` + `SKIP_DB_HEALTH=true` let `/health` and `/ready` return healthy while Postgres is down → orchestrators won't restart; alerting blind.
- **O8** 13 `console.*` calls remain in production code paths (payment webhook, workers, Airtel sim) — bypasses pino redaction and structured logging.
- **O9** No request-level structured logging middleware (pino-http) — no per-route latency/latency percentiles.
- **O10** `/metrics` returns JSON, not Prometheus text exposition; no route-level RED metrics; no alert rules defined (only prose guidance in RUNBOOK).
- **O11** Production runs TS via `ts-node` (`start: node -r ts-node/register src/app.ts`) → no `tsc` build artifact, slower cold start, extra CPU/memory.
- **O12** No Dockerfile / docker-compose / K8s manifest / ECS task anywhere.
- **O13** CI is typecheck+unit only: no EAS build, no deploy job, no migration verification, no integration DB tests (PostgreSQL/Redis), mobile **tests are not run in CI** despite 93 tests claimed green locally, no worker lifecycle tests.
- **O14** `ENV: BACKEND_PORT` mismatch — `.env.example` says 3000; `env.ts` defaults 5050; mobile default base URL is `https://drexdel.com` which is not configured anywhere.
- **O15** EAS build has no `env` map, no `channel` (dev/preview/prod), no `expo-updates` dependency; app.json has no `extra.apiBaseUrl`, no update URL; Android `versionCode: 1` / iOS `buildNumber: 1.0.0` never touch the EAS `autoIncrement` because appVersionSource is remote-only.
- **O16** `package.json` claims pinned deps, but `^` ranges remain in both projects (`@supabase/supabase-js`, `nodemailer`, `twilio`, `@types/nodemailer`, and most of mobile).
- **O17** No backup verification of the restore path in CI; `db:backup` uses `bash` scripts — Windows/unix portability issue.
- **O18** Repository hygiene: `drexdel-backend (2).zip`, `drexdel-backend.zip`, `.bak` files, `jest_out*.txt`, `_combined_out.txt`, `.lnk` shortcuts, `test-db.js`, `strip_bom.py` — all committed/untracked clutter.

## 🟡 MEDIUM — Data & schema

- **M1** Missing DB indexes on hot query paths: `Payment.userId`, `Payment.eventId`, `Payment.status`, `Ticket.userId`, `Ticket.eventId`, `Ticket.status`, `Message.roomId`, `Message.conversationId`, `Event.organizerId`, `Event.date/status`, `Post.eventId` — all rely on implicit relation indexes in Postgres FKs for some, but status/date filters will seq-scan.
- **M2** No DB-level CHECK constraints (e.g., `ticketsSold <= totalAllocation`) — only the application conditional `updateMany` guards oversell; a multi-request race is theoretically covered (conditional update) but a DB constraint is the backstop.
- **M3** `escrowBalance` on User is never used; `IdempotencyKey` model is never used (the `payment.idempotencyKey @unique` column is the only idempotency guard).
- **M4** `UserAttendedEvent.ticketId` has no relation to `Ticket`; no `@unique` on it; no "checked in by" audit.
- **M5** `Payment` lacks `refundedByUserId`, `refundReason`, `disputeReason` — insufficient audit for chargebacks.
- **M6** No `emailVerified`/`phoneVerified` columns — verification lives in Redis with 30-day TTL and is **lost on Redis restart/eviction**; verified state is not durable.
- **M7** `Ticket` has no index on `(eventId, status)` which is the gate-scan hot path via `findFirst`.

## 🟡 MEDIUM — Mobile

- **m1** Two competing API clients (`api.js` axios AND `api/client.ts` custom fetch). `api.js` is the one importing missing axios. Pick ONE canonical client and delete the other.
- **m2** `CheckoutButton.jsx` posts `{ amount, phoneNumber, reference }` — the backend `checkoutSchema` expects `{ eventId, tierId, quantity, amount, currency, paymentMethod, ... }` → 400 on every click. Legacy UI component still on disk (and possibly in screens).
- **m3** No auth-token refresh in `client.ts`; a 401 does not clear the session or re-login — UX dead-end.
- **m4** `executeWithRetry` retries **network and 5xx only** — it also retries 401/400/404/409/422 because it only throws on 429/503 (fine) but the outer `catch` re-invokes on ANY thrown error including 4xx → misuse of retry budget.
- **m5** Default `EXPO_PUBLIC_API_BASE_URL` = `https://drexdel.com` — hardcoded unknown host; should be empty and required.
- **m6** No `expo-updates` — OTA hotfixes impossible; a store-shipped bug requires a full resubmit.
- **m7** Stripe test key placeholder in `.env.example` for mobile; no `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY` validation at startup.
- **m8** No push-notification permission handling tested on iOS; no deep-link handling tests for `drexdel://paypal/success|cancel`.

## 🟡 MEDIUM — Compliance & product (launch blockers for real sales)

- **C1** No Terms of Service / Privacy Policy / Refund Policy surfaced in-app or in `app.json`.
- **C2** No account-deletion / data-erasure endpoint (GDPR/CCPA Art. 17) — only user-report tables exist.
- **C3** No admin console for CS: refunds, disputes, content moderation, user bans.
- **C4** No pricing/display of fees+taxes; no receipt email on successful payment (Stripe receipt_email set, but no `invoice.`/`charge.succeeded` handler to send the Drexdel branded receipt).
- **C5** No currency-lock: `checkoutSchema` allows RWF/USD/EUR but MTN MoMo is only RWF — mixed-currency flows will confuse providers.
- **C6** `maxPerUser` on `TicketTier` is never enforced in code (checkout caps quantity at 1 anyway, but the field is dead).

---

## What must be done before launch (prioritized)

### Phase 0 — Stop-the-bleed (hours)
1. Add missing deps: `bcrypt`, `@types/bcrypt` (backend), `axios` (mobile) — exact-pinned.
2. Remove `prisma/migrations/` from `.gitignore`; commit all migrations + source (controllers, workers, mobile, `.github`).
3. Disable `AIRTEL_MONEY` from `checkoutSchema` (or ship a real Airtel Money integration).
4. Gate `resetPassword` behind verified-OTP token; remove `destinationType` enumeration.
5. Replace the mobile QR signer with the backend's canonical HMAC implementation (share a lib); move both salts to env.
6. Add `prisma migrate deploy` + a startup assertion for migrations to CI.

### Phase 1 — Payment correctness (days)
7. Provider-specific webhook handlers (Stripe `Stripe-Signature`; telecom HMAC) with correct raw-body handling; never respond 200 before processing completes for Stripe (let Stripe retry on 400).
8. Persist `gatewayReference` in the payment worker on success (MTN `X-Reference-Id`); add reconciliation worker/cron using `checkTransactionStatus`.
9. Add webhook payload validation against the ORIGINAL Payment (amount/currency done; add provider reference match).
10. Implement refund + dispute endpoints with audit fields and provider calls (Stripe Refund API, MTN reversal).
11. Use a collision-proof `transactionId` (cuid/uuid) and handle the `@unique` conflict gracefully.

### Phase 2 — Security hardening (week)
12. Redis-backed rate limiting + `trust proxy` + per-route limits; fail-closed (if Redis down, reject or explicit error) instead of fail-open.
13. JWT: enforce `algorithms: ['HS256']`/`['RS256']` explicitly; token versioning (`jti`) for logout instead of unbounded blacklist growth.
14. Socket.IO: rate limit, explicit `jwt.verify` algorithms, JWT-only transport (drop query-string token) + Redis-backed sessions with `USE_REDIS_ADAPTER=true` required in prod.
15. Fix Redis latching: reconnect with backoff; expose `redisHealthy` in `/ready`.
16. Bound `express.raw` webhook body size; validate content-type.
17. Add DB CHECK constraints (`ticketsSold <= totalAllocation`, positive amounts); add the missing indexes.
18. Move email-verified/phone-verified to DB columns; keep Redis only as a cache.

### Phase 3 — Operability (week)
19. `tsc` build step (`dist/`) + `node dist/app.js` for prod; Dockerfile + compose/K8s; remove `FALLBACK_SQLITE`/`SKIP_DB_HEALTH` from prod path.
20. Structured request logging (pino-http) + Prometheus-text `/metrics`; define alert rules.
21. Replace all remaining `console.*` with the logger; remove pino `level` override ability in prod (or clamp).
22. Complete graceful shutdown: close Redis, Socket.IO, drain BullMQ workers with a hard timeout inside the loop.
23. CI: run mobile tests, add PostgreSQL/Redis integration job, worker tests, migration-apply test, EAS build on tag; add CD deploy step.
24. Install `@sentry/node` and wire DSN; push a test event in staging.
25. Fix port mismatch everywhere; centralize env docs.

### Phase 4 — Product/legal for launch (days)
26. Terms / Privacy / Refund policies; account deletion endpoint; admin CS console for refunds/moderation.
27. Receipt emails on success; reconcile Stripe receipts with Drexdel branded mail.
28. `expo-updates` OTA; EAS env maps per channel; bump versionCode/buildNumber properly; configure `extra.apiBaseUrl` and require `EXPO_PUBLIC_API_BASE_URL`.
29. Remove duplicate/broken mobile checkout component; unify API client.
30. Mobile E2E (Maestro/Detox): purchase → ticket → scan at gate happy path with sandbox Stripe + sandbox MoMo.

### Phase 5 — Rehearsal
31. K6 load test with realistic traffic (the existing `k6/load-test.js` at 10k VUs is a start) against staging with real Postgres/Redis.
32. Run a full "event-day" simulation: concurrent purchases, gate scans, chat, push storms; verify ticket issuance + scans under load.
33. Security review pass (the signing + rate-limit items above) + penetration test of auth/payment endpoints.
34. Restore drill: backup DB → wipe → restore → verify data.

---

## Bottom line

Drexdel has a solid architecture skeleton (queue-based payments, shared atomic ticket issuance, multi-provider gateways, socket chat, structured logging), but it is **not launchable in its current state**. The 5 blockers alone — uninstalled `bcrypt`/`axios` (won't boot), uncommitted migrations/source (can't deploy), simulated Airtel + broken Stripe/MoMo correlation (can't take money safely), forgeable/broken QR (can't scan at the gate), and OTP-less password reset (account takeover) — are all stop-ship issues. A realistic timeline to a safe soft-launch is **2–3 weeks** of focused work on Phases 0–4, followed by the Phase 5 rehearsal.