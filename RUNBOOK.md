# Drexdel — Production Operations Runbook

This runbook covers deployment, day-to-day operations, incident response, and
the verification gates that must pass before the payment stack is considered
production-ready.

## 1. Architecture overview

| Component | Description | Port | Entrypoint |
|-----------|-------------|------|------------|
| **Backend API** (`src/app.ts`) | Express + Prisma + Socket.IO | `5050` | `npm start` |
| **Payment worker** (`src/workers/index.ts`) | BullMQ workers: payment ledger + ticket generation | — | `npm run start:worker` |
| **Mobile app** (`drexdelnative`) | Expo / React Native (`@stripe/stripe-react-native`) | — | `npm start` |

### Payment flow (end-to-end)

1. **Checkout** — Mobile POSTs `/v1/payments/checkout`. The backend validates the
   tier/inventory/amount and creates a pending `Payment` record (idempotent via
   `idempotencyKey`).
2. **Provider** —
   - **Credit Card (Stripe):** a `PaymentIntent` is created; the mobile app
     confirms it via the Stripe PaymentSheet. The webhook finalises the ticket.
   - **PayPal:** the worker calls the PayPal gateway; on success it issues the
     ticket directly.
   - **MTN MoMo / Airtel Money:** the worker requests a provider payment
     (status stays `PENDING`); the ticket is issued when the telecom webhook
     fires a `SUCCESSFUL` callback.
3. **Webhook** — `POST /v1/payments/stripe-webhook` (Stripe signature verified)
   and `POST /v1/payments/telecom-webhook` (HMAC-SHA256 verified via
   `TELECOM_WEBHOOK_SECRET`). Every webhook is de-duplicated via Redis.
4. **Ticket issuance** — `PaymentController.issueTicket()` runs an atomic
   Prisma transaction: conditional inventory decrement (anti-overbooking),
   ticket creation with a cryptographic QR signature, event revenue update,
   and a ticket-delivery job enqueued.
5. **Receipt** — the mobile app polls `/v1/payments/status/:transactionId` until
   the transaction reaches a terminal state, then renders the ticket receipt.

## 2. Environment variables

| Variable | Required | Notes |
|----------|----------|-------|
| `DATABASE_URL` | yes | PostgreSQL connection string. |
| `JWT_SECRET` | yes | HMAC signing key (>32 chars). |
| `REDIS_URL` / `REDIS_HOST` + `REDIS_PORT` | yes | Redis for queues & webhook de-dup. |
| `STRIPE_SECRET_KEY` | prod | Stripe secret key (live or test). |
| `STRIPE_WEBHOOK_SECRET` | prod | Stripe webhook signing secret. |
| `TELECOM_WEBHOOK_SECRET` | prod | HMAC secret for telecom/MoMo callbacks. |
| `MTN_MOMO_CONSUMER_KEY` / `MTN_MOMO_CONSUMER_SECRET` | prod | MTN MoMo OAuth2 client credentials (app identity). |
| `MTN_MOMO_SUBSCRIPTION_KEY` | prod | MTN Ocp-Apim-Subscription-Key from the portal. |
| `MTN_MOMO_CALLBACK_URL` | prod | Public HTTPS URL MTN posts payer results to (`/v1/payments/telecom-webhook`). |
| `MTN_MOMO_BASE_URL` | optional | Override MTN base URL (default: sandbox/production). |
| `PAYPAL_CLIENT_ID` / `PAYPAL_SECRET` / `PAYPAL_MODE` | optional | PayPal integration. |
| `SENTRY_DSN` | optional | Error monitoring (falls back to logs if unset). |
| `ALLOWED_ORIGINS` | optional | Comma-separated CORS allow-list. |
| `SKIP_DB_HEALTH` | optional | Set `true` for local health checks without a DB. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | prod* | Email OTP transport (any SMTP relay: SendGrid, SES, Resend, Mailgun…). |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM_NUMBER` | prod* | SMS OTP transport (verification + password-reset codes). |
| `REQUIRE_OTP_DELIVERERS` | optional | Set `false` to boot in production with NO OTP channel (deliberate opt-out only). |

### Mobile build env (EAS, `drexdelnative/`)

| Variable | Required | Notes |
|----------|----------|-------|
| `EXPO_PUBLIC_API_BASE_URL` | yes | Backend base URL incl. `/v1`. |
| `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY` | yes | Publishable (pk*) key — `pk_live_…` for the production profile. |
| `GOOGLE_MAPS_API_KEY` | Android builds | Maps SDK for Android key. Injected by `app.config.js` into `android.config.googleMaps.apiKey` → `com.google.android.geo.API_KEY` manifest entry. **Without it the Location Radar MapView renders blank tiles on physical Android devices** (iOS uses Apple Maps and needs no key). Enable "Maps SDK for Android" on the key in Google Cloud Console and restrict it to the Android package `com.drexdel.nativeapp` + SHA-1. |
| `EXPO_PUBLIC_TURN_URL` / `_USERNAME` / `_CREDENTIAL` | Voice/video | TURN relay for WebRTC. **Required for calls to connect behind symmetric NAT** - STUN alone fails. Deploy per `drexdelnative/turn/README.md`; placeholder values are ignored at runtime, so an unset value degrades to STUN-only instead of dialling a dead relay. |

\* Production boot gate: the server refuses to start with **zero** OTP channels
configured — account recovery would be impossible (see below).

### Android emulator against this local backend

The emulator reaches the host through `10.0.2.2`, and because the guest opens a
**fresh** connection, the `Origin` it sends is the *API* origin — not the Metro
origin. `ALLOWED_ORIGINS` must therefore list the **backend port** as well:
`http://10.0.2.2:5050` for the emulator and `http://<LAN-IP>:5050` for a physical
device — listing only the `:8081` Metro origins is not enough. `Socket.IO` matches
this list by exact string (`src/websocket/chatBroker.ts`), so a missing entry shows
up as `[Chat Socket] connect_error` / `websocket error` **while REST keeps working**
(native `fetch` does not enforce CORS). Restart the server after editing: `npm run
dev` is plain `ts-node`, with no file watcher. A correct handshake instead fails with
`Authentication required` when no session token is attached — that response proves
the origin was accepted.

Build and run the debug APK against this server:

```bat
set "EXPO_PUBLIC_API_BASE_URL=http://10.0.2.2:5050/v1"
gradlew assembleDebug --console=plain --max-workers=2 -PreactNativeArchitectures=x86_64
```

Set that variable for the **Metro** process too: a debug build loads its JS bundle
from Metro, not from the APK, so the URL inlined into the bundle — not the one baked
into `BuildConfig` — is what the app actually calls.

Two native-toolchain pins that are easy to undo by accident:

- **Gradle 8.14.x** (`android/gradle/wrapper/gradle-wrapper.properties`). Gradle 9.x
  breaks `expo-updates-gradle-plugin` with a `FileAnalysisException`.
- `MainApplication.kt` must use the `ReactNativeHostWrapper` +
  `ExpoReactHostFactory.createFromReactNativeHost` pairing that matches the installed
  `expo`. `android/` is committed rather than regenerated by `expo prebuild`, so this
  drifts when `expo` is upgraded: the older `ExpoReactHostFactory.getDefaultReactHost`
  signature fails `:app:compileDebugKotlin` with an unresolved reference, and the
  `ReactApplication` contract additionally requires overriding `reactNativeHost`.


### 5.1 Event discovery (GET /v1/events)

| Param | Effect |
|---|---|
| *(none)* | Public feed — defaults to `status: PUBLISHED`, `order: upcoming` (date asc). DRAFT/CANCELLED/COMPLETED are never exposed unless explicitly requested. |
| `category` | Exact-match category filter. |
| `status` | Override `DRAFT | PENDING_REVIEW | PUBLISHED | CANCELLED | COMPLETED` (validated; anything else -> 400). Omitted, it defaults the feed to PUBLISHED only, so DRAFT/CANCELLED/COMPLETED/PENDING_REVIEW stay hidden unless named explicitly.
| `q` | Case-insensitive free-text search over title + description (`contains`, `mode: insensitive`). |
| `order` | `upcoming` (date asc, default) or `trending` (tickets-sold desc, then date asc). |
| `lat` + `lng` + `radiusKm` | Approx bounding-box geo filter (PostGIS recommended at scale). Validates lat ∈ [-90, 90], lng ∈ [-180, 180]. Uses `Number.isFinite` so the equator (0,0) and prime meridian work. |
| `fromDate` / `toDate` | ISO-8601 **datetime** range (`gte` / `lte`). A date-only value such as `2026-01-01` is rejected with 400, so always send full timestamps. An inverted range (toDate before fromDate) is not rejected - it simply matches nothing.
| `page` / `limit` | Pagination. `page` must be an integer >= 1, `limit` an integer 1-100. Out-of-range values are **rejected with 400**, not clamped. A page past the end returns 0 rows but still reports the true `total`/`totalPages`. Response includes `total`, `totalPages`, `hasMore`.

Listing and single-event results are cached in Redis for 5 minutes, keyed by every filter dimension. **Creating an event invalidates all list caches** (`DEL events:list:*`). `GET /v1/events/:id` is status-gated to PUBLISHED/COMPLETED (leaked draft links → 404).

#### Latitude/longitude semantics (Kigali-centric)
Near Kigali (lat ≈ -1.94, lng ≈ 30.06), a 50 km radius yields ~±0.45°. Valid coordinates include the equator (0,0) and the prime meridian — validated via `Number.isFinite`, not truthiness.

### 2.1 OTP provider delivery verification

OTP codes (password reset, email/phone verification) are delivered by real
providers — Nodemailer/SMTP for email, Twilio for SMS. "Configured but broken"
is the classic silent failure, so delivery is **verified at two levels**:

1. **Boot verification (non-blocking).** Right after startup the API checks the
   live providers — SMTP: authenticated connection check (`transporter.verify`);
   Twilio: account fetch with the configured SID/token. Neither sends a message.
   Log lines to key off:
   - `OTP email provider verified: SMTP connection + auth OK`
   - `OTP SMS provider verified: Twilio credentials OK`
   - `OTP email provider verification FAILED …` / `OTP SMS provider verification FAILED …` → **page an operator**
   - `OTP … delivery DISABLED: …` → channel unconfigured; codes are log-only
   A failed production verification is also reported to Sentry via `captureError`.

2. **Per-send surfacing.** Every OTP send returns a delivery result
   (`delivered`, `via`, `reason: not-configured | send-failed`, `messageId`).
   Controllers log `OTP NOT delivered` at **error** level when a send fails;
   responses stay enumeration-safe (no change for the caller). In production a
   log-only fallback NEVER logs the OTP code itself (dev does, for testability).

Verification results are cached for 10 minutes (or until the provider config
changes) so repeated sends never re-verify.

**Manual smoke test (post-deploy):** `curl -X POST https://…/v1/auth/forgot-password -H 'Content-Type: application/json' -d '{"identity":"a-real-test-account@example.com"}'` → expect the code to arrive in the test inbox/phone and `OTP … provider verified` in the boot logs.

### 2.2 Session & token revocation model (M8)

Revocation is layered so no event can leave a usable stolen credential:

| Event | What is revoked |
|---|---|
| Single-device logout | That access token blacklisted (`token:blacklist:<token>`, fail-closed check) + Redis session + that device's refresh token. Other devices keep working. |
| Password change (`/v1/auth/change-password`) | **`tokenVersion` bumped** → every 24h access token issued before this moment is rejected on ANY device; refresh token revoked; Redis session cleared. |
| Password reset (OTP-gated `/v1/auth/reset-password`) | Same as password change — account-takeover recovery ends ALL sessions. |
| Account deletion (`DELETE /v1/me`) | `tokenVersion` bumped inside the anonymization update + account locked. |

Mechanics: every JWT carries `jti` (unique id) and `ver` (the user's
`tokenVersion` at issuance). `requireAuth` compares `ver` to the CURRENT
`User.tokenVersion` (durable DB column — migration
`20260903000000_user_token_version`); a mismatch → `401 Session revoked`.
Tokens issued without `ver` (pre-deploy) count as version 0, so existing
sessions survive a deploy until natural expiry — no forced mass re-login.
Refresh-token rotation is single-active-per-user, so re-login after a bump
transparently re-establishes the whole chain.

## 2.3 Ticket seat holds (checkout concurrency)

`src/services/ticketHold.ts` protects the window between the pre-checkout
availability call and payment confirmation. Two buyers must never both be told
the last seat is theirs.

### Key layout (Redis)

| Key | Meaning | TTL |
| --- | --- | --- |
| `hold:{tierId}:busy` | aggregate seats currently held for the tier | 600 s |
| `hold:{tierId}:{userId}` | seats held by ONE buyer (their releaseable slice) | 600 s |

### How it stays correct under load

The aggregate is mutated with **atomic** Redis `INCRBY`/`DECRBY`
(`cacheIncrBy` / `cacheDecrBy` in `src/config/redis.ts`) — never read-modify-write,
which is what let the previous implementation oversell (two buyers both read
"0 held" and both succeeded; the new `eventReservation.test.ts` proves the old
algorithm sells 10 tickets for 1 seat). The counter is incremented **before**
the capacity check and rolled back on overflow, so it is only ever left holding
a total that fits availability.

Re-reserving by the same buyer replaces their slice and adds only the
difference, so a double-tap cannot dead-lock inventory for the TTL.

### When holds are released

| Event | Mechanism |
| --- | --- |
| Ticket issued (Stripe / telecom webhook → `issueTicket`) | `releaseHold(tierId, userId)` after the transaction commits |
| Issuance fails (e.g. inventory exhausted) | `releaseHold` in the `catch` |
| Buyer abandons checkout | `POST /v1/events/:id/release` — mobile checkout calls this on unmount |
| Nothing else | TTL expiry (10 min) |

Release is idempotent, and a release failure can **never** fail a payment
(`releaseHold` is fail-soft and returns 0).

### Degradation and alerting

Redis being down degrades *throughput, not correctness*: `acquireHold` fails
open (reservation proceeds without a hold, logged as
`Ticket hold skipped: Redis unavailable` / `Seat hold degraded`) and the
conditional `ticketsSold < totalAllocation` update inside `issueTicket`
remains the authoritative oversell guard.

Operators should alert on:
- repeated `Ticket hold skipped: Redis unavailable` (Redis degraded)
- `Ticket hold release failed` (cache hiccup — seats self-heal at TTL)
- a `busy` counter persistently above 0 long after sales ended (stale holds)

### Endpoints

| Route | Purpose |
| --- | --- |
| `POST /v1/events/:id/reserve` | availability pre-check + hold (auth required; PUBLISHED events only) |
| `POST /v1/events/:id/release` | abandon checkout; frees only the caller's own seats (idempotent) |

## 3. Deployment

### Prerequisites
- Node.js 20+ (`.nvmrc` pins the version).
- PostgreSQL 15+ with `pgcrypto` extension.
- Redis 7+ (for BullMQ queues and webhook de-duplication).
- For card payments: Stripe account with `STRIPE_SECRET_KEY` and
  `STRIPE_WEBHOOK_SECRET` (point the webhook at `/v1/payments/stripe-webhook`).

### Deploy backend
```bash
# 1. Provision env (DATABASE_URL, JWT_SECRET, REDIS_URL, payment credentials, SENTRY_DSN)
# 2. Install pinned dependencies (reproducible via npm ci)
npm ci
# 3. Migrate the database in production
npm run db:migrate         # prisma migrate deploy
# 4. Generate the Prisma client
npm run db:generate
# 5. Start the API
npm start
# 6. Start workers (separate process / container)
npm run start:worker
```

### Deploy mobile app
```bash
npm ci
eas build --platform all   # or: npm run build  (web export)
```

The Stripe publishable key is injected via `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY`
(configured in `app.json` `extra` or the `.env`).

## 4. CI / release gates

GitHub Actions (`.github/workflows/ci.yml`) runs on every push/PR to `main`:
- **Backend:** `npm ci` → `prisma generate` → `npm run typecheck` → `npm test`.
- **Mobile:** `npm ci` → `npm run typecheck`.

`npm ci` is used (not `npm install`) so the committed `package-lock.json` is the
single source of truth for reproducible builds.

## 5. Observability

### Logs
Structured JSON via pino. Sensitive fields (`password`, `token`,
`authorization`, `cardNumber`, `cryptographicToken`, etc.) are **redacted**
automatically (see `src/config/logger.ts`).

### Error monitoring
When `SENTRY_DSN` is set, unhandled exceptions and Express errors are captured
to Sentry. When unset, errors still go to structured logs — monitoring never
breaks the request path.

### Health checks
- `GET /health` — liveness probe (`? SKIP_DB_HEALTH=true` bypasses the DB ping).
- `GET /ready` — Kubernetes-style readiness probe.
- `GET /metrics` — process + request/error counters (Prometheus-compatible
  structure: `process`, `memory`, `requests`).

### Alerts (operators should configure)
- 5xx error rate > 1% over 5 minutes.
- Webhook failure rate / `issueTicket` failure count rising.
- Payment ledger queue backlog > 1000 jobs for > 2 minutes.
- `/health` returns 503.
- Worker process down (SIGTERM without a clean `process.exit(0)`).

## 6. Database backups & restore

### Backup
```bash
npm run db:backup     # writes ./backups/dump-<db>-<timestamp>.sql.gz
```

### Restore
```bash
npm run db:restore ./backups/dump-drexdel-<timestamp>.sql.gz
```
> **Production note:** take a fresh backup before restoring. `restore-db.sh`
> uses `--single-transaction` and `--clean` to minimise downtime.

### Restore test (run in a safe/throwaway environment)
```bash
# Requires a reachable PostgreSQL via POSTGRES_URL
npm run db:restore:test
```
This creates a disposable database, dumps it, drops it, restores into a new DB,
and verifies the schema survives. It exits non-zero on failure.

## 7. Incident response

| Symptom | Action |
|---------|--------|
| Webhook signatures failing | Verify `STRIPE_WEBHOOK_SECRET` / `TELECOM_WEBHOOK_SECRET` haven't rotated. Check provider dashboard for signing secret. |
| Inventory mismatch / overselling | Inspect the conditional `updateMany` guard in `issueTicket`. Check Redis queue for stuck `drexdel-payment-ledger` jobs. |
| Ticket not issued after successful payment | Check the Stripe webhook reached `/v1/payments/stripe-webhook`; verify the `transactionId` metadata matches a `Payment` record. Re-run `issueTicket` or re-trigger the webhook. |
| Worker down | Check `npm run start:worker` logs; restart the worker process. BullMQ jobs retry automatically (3 attempts, exponential backoff). |
| 502 / queue unavailable at checkout | Redis connectivity; verify workers and Redis are healthy. |
| IDOR / unauthorized transaction view | Confirmed fixed: `getPaymentStatus` enforces ownership; only the payer or STAFF/ADMIN can view. |

## 8. Release checklist

- [x] Steps 1–5 verified in staging (canonical client, mobile build, workers, end-to-end payment, data lock-down).
- [x] Step 6 complete (pinned deps, `npm ci`, CI typecheck+tests, Prisma migrations).
- [ ] Step 7 complete (this runbook; structured/redacted logs; error monitoring; metrics; backups + restore test).
- [ ] Step 8 complete (integration tests with Postgres/Redis, webhook verification, worker tests, mobile smoke tests).
- [ ] Step 9 complete (staging rehearsal: load test, payment/refund/support flows, security review).

> **Release gate:** Do not accept live payments until steps 2–5 are complete and
> verified in staging. Do not launch publicly until steps 6–9 are complete.
