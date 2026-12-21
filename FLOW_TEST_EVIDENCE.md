# Drexdel Flow Test Evidence

Run date: 2026-12-20 (local workstation)

## Executed Checks

| Check | Result | Scope |
|---|---|---|
| Backend Jest: `npm test -- --runInBand --watch=false` | 35 suites passed, 1 suite skipped; 487 tests passed, 6 skipped | Automated backend tests; most persistence/provider boundaries are mocked. |
| Mobile Jest: `npm test -- --runInBand --watch=false --silent` | 27 suites passed; 205 tests passed | React Native/Expo tests with native APIs mocked. |
| Backend TypeScript: `npm run typecheck` | Passed | Source typecheck. |
| Mobile TypeScript: `npm run typecheck` | Passed | App typecheck. |
| Focused backend readiness/metrics suite | 6/6 passed after test environment fix | Includes database readiness response and sanitized server error response. |
| Focused API client + wallet suites | 9/9 passed | Verifies GET `/users/me` unwrapping, PATCH profile envelope, logout-all route, wallet QR rotation, and read-only ticket status refresh. |
| Focused backend posts suite | 46/46 passed | Includes save count and viewer saved-state in GET `/v1/posts/:id`. |
| Focused DM screen suite | 13/13 passed after test-renderer fix | Includes DM typing indicator behavior. |
| k6 payment script inspection | Passed with vendored k6 v2.1.0 | Script/config parsed; this did not send traffic. |
| Redis multi-instance Socket.IO integration | Skipped: configured Redis endpoint unreachable; 6 tests skipped | Cross-instance delivery is not verified on this machine. |
| EAS Android production build | Attempted under `@drexdel/drexdel`; errored during “Read app config”; no archive/artifact produced | Production EAS environment has no live Stripe publishable key; the fail-closed config blocked the build. EAS assigned remote version code 2 despite the failure. |

The initial backend run exposed nondeterministic Jest setup (`NODE_ENV=development` inherited from the local shell) and test-global collisions. The initial mobile run exposed React Native `TouchableOpacity` animation behavior unsupported by the test renderer. These were repaired in the test harness and the affected suites and full suites were rerun successfully.

## Requested Flow Status

“Automated” means a local test exercised application logic. Unless called out as a real integration test, the database, provider, device, or storage boundary was mocked. It is not evidence of a live production transaction.

| Requested flow | Evidence / status |
|---|---|
| Signup → login → logout → login again | Partial automated coverage: login/token/logout contracts pass; signup validation is tested, but a successful full sequence is not exercised against persistent storage. |
| OTP request → verification → password reset | Partial automated coverage: request, verification, OTP-gated reset, and token invalidation are tested in separate mocked tests; no SMTP/SMS-delivered end-to-end sequence. |
| Password change → old token rejected | Automated token-version and revocation tests pass. |
| Account deletion → old token rejected | Automated deletion, locked-account, refresh rejection, and stale-token tests pass. |
| Cold app restart → user/session restored | SecureStore/session restore tests pass with mocked storage and API; no device process-kill/relaunch test. |
| Stripe sandbox payment → webhook → ticket | Signature, amount validation, deduplication, and ticket issuance tests pass with mocked gateway/data; no real sandbox transaction was started. |
| PayPal sandbox payment → deep link → capture → ticket | Not run. PayPal credentials are absent; worker tests cover only the buyer-approval handoff behavior. |
| MTN sandbox payment → callback → ticket | Gateway/worker and signed callback tests pass with mocked provider/data; required MTN subscription/API credentials and public callback setup are incomplete. |
| Duplicate and delayed webhook delivery | Duplicate/idempotent webhook behavior is tested; delayed provider delivery was not tested against a live provider. |
| Refund → ticket invalidated | Automated refund tests verify ticket status and inventory/revenue reversal with mocked persistence. |
| Dispute → account/operator state updated | Admin dispute queue/filter behavior has automated coverage; no live provider dispute event or end-to-end account-state transition was exercised. |
| QR refresh → gate scan → ticket checked in | Automated tests cover fresh QR credentials and atomic gate redemption. |
| Second scan → rejected | Automated test confirms an already-used ticket is rejected. |
| Camera permission denied/granted | Not tested on hardware; camera permission behavior remains device validation. |
| Push notification | Automated notification service/worker behavior is covered; no real device token or push delivery receipt was verified. |
| Foreground/background/terminated states | Not tested on a device. |
| SMTP delivery and failure | Mocked delivery tests pass; SMTP configuration is absent, so no message was sent. |
| SMS delivery and failure | Mocked delivery tests pass; Twilio configuration is absent, so no message was sent. |
| Media upload/download/delete | Controller/API tests pass with storage mocked; no live object-storage transfer or deletion was performed. |
| Chat across two devices | Local socket/chat behavior is covered by automated tests; no two-device session was run. |
| Multi-instance chat through Redis adapter | Not verified: the explicit suite skipped all 6 tests because the configured Redis endpoint was unreachable. |
| WebRTC call across separate networks | Call signaling tests pass; no separate-network device call was run and no TURN relay is configured. |
| Presence consent/opt-out | Automated visibility, purge, and privacy tests pass. |
| Redis outage | Degradation behavior is covered with test doubles; no controlled live Redis outage/recovery was run. |
| Database outage | Health/error handling is covered with test doubles; no controlled live database outage/recovery was run. |
| Worker restart during payment | Queue retry/reconciliation behavior is covered with fakes; no live worker termination/restart during a payment was performed. |
| Backup → wipe → restore → verify | Not run. No local PostgreSQL/`psql`/`pg_dump` is available; the restore script creates and drops databases, so it was not pointed at the configured hosted database. |
| k6 event-day load test | Script inspection passes; the load was not run because no staging API URL/auth token was supplied and the local API is not running. |
| Android physical-device test | Not run: ADB reports no connected devices. An Android AVD is installed but was not used as a substitute for physical-device evidence. |
| iOS physical-device test | Not run: no iOS device is attached, and the workstation is Windows. |
| EAS production build | Not run: the local EAS Android build is unsupported on Windows and the Expo project is not configured for cloud builds. The production EAS profile currently selects a Stripe test publishable key, which must be replaced with the production key before release. |
| Store submission dry run | Not run: the installed EAS Submit CLI exposes no dry-run option, and no configured EAS project/build exists. No submission was attempted. |

## Changes Made During Verification

- Set Jest's `NODE_ENV` to `test` in `drexdel-backend/jest.env.cjs`, preventing local developer environment settings from changing readiness/error-handler test behavior.
- Added module scope to payment and worker test files to prevent TypeScript/Jest global declaration collisions.
- Replaced the DM test's animated `TouchableOpacity` with a test-only non-animated host component so the React Native test renderer can exercise press/disabled behavior.
- Replaced ineffective k6 iteration-tag thresholds with explicit checkout and webhook attempt counters.
- Repaired `drexdelnative/src/services/api/client.ts` by removing its malformed encoded tail while retaining the valid API client, then normalized the `{ user }` response from GET `/users/me` and corrected the PATCH `/users/me` response type.
- Restored the ticket wallet with ticket selection, rotating QR credentials, retry/empty states, and a read-only ticket-status check. The wallet does not call the staff-only gate redemption endpoint.
- Fixed the self-profile JSX comment and report-delivery result handling; corrected the receipt label to “Transaction ID”.
- Added `savesCount` and `isSaved` to the post-detail API response and covered both fields in the GET-post test.
- Linked the native app to the existing `@drexdel/drexdel` EAS project and configured production builds to take API/Stripe values from EAS environment variables. Production config rejects non-HTTPS API URLs and non-live Stripe keys.

## Blocking Prerequisites

- Use a disposable staging database, Redis instance, and storage bucket for live integration, payment, and restore tests. Do not run destructive restore tests against the configured hosted database.
- Configure complete sandbox credentials for PayPal, MTN, SMTP, SMS, and TURN; register test devices/tokens for push and camera/call checks.
- Add `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY` (a `pk_live_` key) to the EAS `production` environment before retrying the build. Configure/confirm EAS Android signing credentials; the failed attempt produced no artifact. The next remote auto-incremented version code may advance from the failed build's assigned value of 2.
- Local EAS Android builds are unsupported on this Windows host; use the linked EAS cloud build after the production environment is configured.
- Provide a staging base URL, test event/tier, and staging auth token before running the 500-VU k6 profile.
- Connect Android and iOS physical devices for the requested permission, app lifecycle, push, camera, and call tests.

Security note: local environment files contain credentials. Treat them as exposed, rotate the database/Redis/storage/JWT/provider credentials, and keep replacements in a secret manager or protected environment configuration. No credential values are recorded in this report.