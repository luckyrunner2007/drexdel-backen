# DREXDEL — Data Protection Impact Assessment (DPIA)

**Project:** Drexdel — event ticketing + social discovery platform (native iOS/Android + web via `drexdelnative`; API + workers via `drexdel-backend`)
**DPIA owner (proposed):** Product Lead
**DPO review (proposed):** to be assigned before launch
**Document status:** Draft v0.1 — for DPO / legal review
**Date:** 2026-09-04
**Applies to:** Law No 058/2021 (Rwanda), GDPR / UK GDPR (EU/UK users), app-store privacy requirements (Apple/Google)

> **Disclaimer:** This DPIA is a working assessment grounded in the current codebase. It is NOT legal advice. Scores, lawful-basis choices, and DPA-consultation thresholds must be confirmed by qualified data-protection counsel in each operating jurisdiction before going live.

---

## PHASE 1 — High-Risk Threshold Screening

Under EDPB guidelines, **meeting two or more** criteria makes a DPIA mandatory.

| # | Criterion | Verdict | Evidence (codebase) |
|---|-----------|---------|---------------------|
| 1 | Automated decision-making (legal/significant effect, no human intervention) | ⚠️ **BORDERLINE — treat as met** | Tickets are issued/refunded automatically off payment webhooks (`PaymentController.issueTicket`, refund endpoint); gate admission is decided automatically by QR verification (`ticketSecurity.ts`). No human reviews a rejected scan. |
| 2 | Systematic profiling / behavioral analysis / tracking | ✅ **MET** | **Live location tracking** (`presenceController` heartbeat + geofence, `presence:event:{eventId}:{userId}`), "who's here now", **friend-arrival notifications**, and **friend suggestions ranked by shared events + mutual friends** (`socialController.getSuggestions`). |
| 3 | Special category data at scale (health, biometric, genetic, political, criminal) | ❌ **NOT MET** — flag adjacent | No health/biometric/genetic data; camera is used **only for QR scanning** (no facial recognition). *However:* event-attendance + location combinations can reveal sensitive inferences (religious/political gatherings, personal health events). |
| 4 | Large-scale processing (population segment / volume / geography) | ⚠️ **PLANNED** | Architecture is built for high concurrency (BullMQ, Redis, load tests at high VU, multi-provider payments). Small at launch; will cross the threshold as regional (East-African) adoption grows. |
| 5 | Vulnerable subjects (children, employees, asylum seekers, elderly) | ✅ **MET** | **NO age verification exists** — the `User` model has no DOB/minimum-age field, signup collects none (`authController.signup`), and events can be all-ages/family. Minors can register, purchase, and attend. |
| 6 | Innovative tech (AI, facial recognition, novel IoT) | ❌ **NOT MET** | No AI/ML models, no facial recognition, no IoT network in the shipped app. |
| 7 | Public monitoring of physical space | ❌ **NOT MET** | Check-in is consent-based + ticket/geofence-verified per user (`heartbeat` requires BOOKED ticket inside venue fence). |
| 8 | Data combination (merging datasets collected for different purposes) | ✅ **MET** | Drexdel merges **purchase/financial data** (payments), **social graph** (follows), **live geolocation** (presence), **chat/DM content**, **media posts**, **device/error data**, and **organizer analytics** — collected for separate purposes and combined (e.g., payment + geofence to power "who's here now"; attendance + social graph for suggestions). |

### Screening result
**Meets or conditionally meets 4–5 criteria (#1, #2, #4, #5, #8)** → **A DPIA is MANDATORY** before launch. Proceed to Phase 2.

---

## PHASE 2 — DPIA

### 1. Processing Context & Data Flow

#### 1.1 Data inventory

| Data field | Where stored | Category | Retention (as designed) |
|---|---|---|---|
| Name, email, phone, username, bio, avatar, role | `User` (Postgres) | Standard PII | Account lifetime |
| `passwordHash` (bcrypt, 12 rounds) | `User` | Credential — never stored/logged in clear | Until password change |
| `devicePushToken` | `User` | Device identifier | Until token replaced |
| `escrowBalance`, failed login counters, lock state | `User` | Security/account | Account lifetime |
| `emailVerifiedAt` / `phoneVerifiedAt` | `User` | Verification state | Account lifetime |
| Ticket data incl. `cryptographicToken`, `qrCodeString` | `Ticket` | Access credential (signed, 30 s rotating HMAC) | Refund/attendance records retained for legal/tax |
| Payment amount, currency, method, provider, gateway ref, status, webhook payload | `Payment` | **Financial** | Retained (tax/compliance); anonymized on account deletion |
| Refund/dispute audit (reason, by-user, timestamps) | `Payment` | Financial/legal | Retained |
| Attendance (`UserAttendedEvent`, checked-in-by) | Postgres | Attendance | Retained |
| Chat/DM content, reactions, polls, call data | `Message`, `Conversation` | Communications content | Account lifetime (until user deletes) |
| Media posts, comments, likes, shares, saves, reports | `Post`, `Comment`, `Like`, `Share`, `SavedPost`, `*Report` | User-generated content | Account lifetime |
| Follow/block relationships | `UserFollow` | Social graph | Account lifetime |
| Event + tier + staff-code data | `Event`, `TicketTier`, `StaffCode` | Organizer config | Event lifetime |
| **Live presence location** (`lat/lng` + eventId) | **Redis** `presence:event:{eventId}:{userId}` | **Sensitive — location** | **Short TTL — auto-expires on leave**; arrival feed capped (50) |
| OTP codes, verification flags, token blacklist, webhook dedup | Redis | Transient auth state | 10 min (OTP) / 24 h (blacklist) / 30 d (verify flags) |
| Error reports: message, stack, `deviceInfo`, `userAgent`, platform, version | `ErrorReport` | Device data (minimized server-side by `sanitizeDeviceInfo`) | Retained for triage; ADMIN-only read |

#### 1.2 Third-party processors & cross-border transfers

| Processor | Data shared | Role | Safeguard |
|---|---|---|---|
| **Stripe** (card payments) | Card entry happens in Stripe-hosted PaymentSheet — **Drexdel never sees/stores card numbers or CVV** (PCI SAQ-A scope) | Processor | DPA + webhook signature verification |
| **PayPal** | Email + order amount; server captures | Processor | DPA |
| **MTN MoMo** | Phone number, RWF amount (USSD push); callbacks to our webhook | Processor | HMAC-SHA256 signed callbacks |
| **Twilio** (SMS OTP) | Phone number, OTP | Processor | DPA |
| **SMTP relay** (email/OTP/receipts) | Email address, OTP/receipt | Processor | TLS + DPA |
| **Supabase Storage** | Media uploads (user-generated) | Sub-processor | DPA |
| **Expo push** (`expo-updates`/notifications) | Push token, ticket-ready notification | Processor | DPA |
| **Sentry** (optional DSN) | Error events — **scrubbed** (`beforeSend` redacts authorization/cookies/card data) | Processor | DPA |

*Cross-border note:* host + processor locations (e.g., US/EU providers) vs. Rwanda/East-Africa users require documented transfer basis (SCCs or adequacy) per GDPR if EU users are served.



#### 1.3 Data-flow summary

```
signup/OTP ─► API ─► Postgres + Redis (10-min OTP) ─► Twilio/SMTP
checkout ─► API ─► Stripe/PayPal/MTN ─► webhook (signed) ─► atomic ticket issue (Postgres)
ticket wallet/gate ─► GET /tickets/:id/qr (signed 30-s QR) ─► gate scan verify (server)
presence ─► heartbeat (ticket + geofence check) ─► Redis TTL key ─► friends see "Live at X"
chat/media/social ─► WebSocket/BullMQ + Supabase storage
crash report ─► ErrorReport (sanitized device info) ─► ADMIN triage
account deletion ─► anonymize + purge (userController) ─► payments retained anonymized
```

### 2. Necessity & Proportionality

#### 2.1 Lawful basis per processing purpose (to confirm in final policy)

| Purpose | Lawful basis (Art. 6 UK/EU; equivalent under Law 058/2021) |
|---|---|
| Account creation, ticket purchase, payment | **Contractual necessity** |
| Event check-in, ticket validation | Contract + **legitimate interest** (venue security) |
| Presence/location sharing ("who's here now") | **Consent** (per-user `presenceVisibility`: PUBLIC / FRIENDS_ONLY default / HIDDEN) — must be granular, revocable, and documented |
| Push notifications (ticket ready) | Consent / contract |
| Payment + attendance retention for tax/legal | **Legal obligation** |
| Friend suggestions, analytics for organizers | **Legitimate interest** — needs balancing test (documented below) |
| Error reporting (`deviceInfo`) | Legitimate interest — **default-opt-in in app** recommended |

#### 2.2 Data minimization (already implemented ✅ / recommended ➕)

- ✅ Card data tokenized by Stripe; Drexdel never stores PAN/CVV (SAQ-A).
- ✅ Passwords hashed (bcrypt-12), never logged; pino redaction + Sentry scrubbing.

- ✅ Presence keys self-expire via Redis TTL (no historical location warehouse).
- ✅ `ErrorReport.deviceInfo` sanitized server-side; bounded length/fields.

- ✅ QR is a signed, time-rotating nonce — no identity embedded beyond ticket ref.
- ✅ Webhook bodies bounded (10 kb/256 kb); raw card/OTP values not stored in webhook payload.
- ➕ **Add DOB/min-age or age-band at signup** (vulnerable-subjects mitigation) or enforce organizer 18+ flags on event tiers.
- ➕ Consider *pseudonymizing* `Payment.customerEmail/Phone` after checkout completes (retain only for refunds/tax with access control).
- ➕ Add explicit retention windows + purge job for: OTP keys (exists), token blacklist (exists), **error reports (proposed 90 days)**, presence-derived "arrivals" (cap exists — add cron purge).

#### 2.3 Subject rights (Art. 15–17 + Law 058/2021 Arts.)

- **Access:** API returns user profile, tickets, payments, messages, posts (by owner). ➕ Need a machine-readable "download my data" export endpoint.
- **Rectification:** `PATCH /v1/users/me` (name, bio, avatar, presenceVisibility). ✅
- **Erasure:** `DELETE` account flow implemented (`userController.deleteMyAccount`): purges posts/comments/likes/shares/follows/conversations/saved/reports/attendance and anonymizes the user + payments. ✅ (GDPR Art. 17 path).
- **Portability:** ➕ Add a structured JSON export (Art. 20).
- **Response window:** target 30 days (GDPR) / per Rwanda Law 058/2021 — operationalize a support queue SLA.

### 3. Threat & Risk Identification Matrix

Scores: Impact 1–5, Likelihood 1–5, **Inherent Risk = Impact × Likelihood** (≥12 High, 6–11 Medium, ≤5 Low.



| # | Threat scenario | Impact | Likelihood | Inherent risk |
|---|---|---|---|---|
| R1 | **Payment/transaction data breach** (bulk exfil) | 5 |  ​3 | **15 High** |
| R2 | **Ticket-QR forgery / gate fraud** (stolen or minted passes) |  ​4 |  ​3 | **12 High** |
| R3 | **Location-presence misuse** (stalking via "who's here now"/arrival alerts) |  ​4 |  ​3 | **12 High** |
| R4 | **Account takeover** (OTP bypass, token theft, weak reset) |  ​4 |  ​2 | 8 Medium |
| R5 | **IDOR / unauthorized read** of tickets, payments, DMs, groups |  ​4 |  ​2 | 8 Medium |
| R6 | **Chat/media exposure** (abusive/illegal content, harassment) |  ​4 |  ​3 | **12 High** |
| R7 | **Function creep** (location/attendance reused for marketing/insurers) |  ​3 |  ​2 | 6 Medium |
| R8 | **Algorithmic bias** in friend suggestions / organizer analytics |  ​2 |  ​1 | 2 Low |
| R9 | **SDK/supply-chain compromise** (package with data exfil) |  ​4 |  ​2 |  ​8 Medium |
| R10 | **Minors purchasing/attending age-restricted events** (no age gate) |  ​4 |  ​3 | **12 High** |
| R11 | **Cross-border transfer lacking basis** (Rwanda ↔ EU/US processors) |  ​4 |  ​3 |  ​12 High |
| R12 | **Non-compliance with Law 058/2021 registration/consent rules** | 4 |  ​2 |  ​8 Medium |
### 4. Mitigation & Action Plan

#### 4.1 Technical safeguards — status against codebase

| # | Mitigation | Status |
|---|---|---|---|
| R1 | TLS/HSTS+preload, DB backups + restore scripts, pino redaction, Sentry scrub, RBAC (CASUAL/ORGANISER/STAFF/ADMIN), audit log of privileged payment access | ✅ built |
| R1 | Encryption at rest for DB (managed at provider), VPC/secret manager, least-privilege DB roles, MFA for staff consoles | ➕ pre-launch |
| R2 | HMAC-SHA256 signed, 30 s rotating QR + constant-time verify; ticket voided on refund | ✅ built |
| R3 | Presence default **FRIENDS_ONLY**, HIDDEN option, TTL auto-expiry, consent at heartbeat | ✅ built |
| R3 | Add visible "You are visible to N friends at this event" + in-event opt-out | ➕ |
| R4 | bcrypt-12, OTP-gated reset (single-use), rate-limited OTP attempts, token blacklist, account lockout | ✅ built |
| R5 | Ownership checks on payments/tickets/DMs/groups; 403 for cross-account; privileged-access audit log | ✅ built |
| R6 | Reports (user/post), block/unblock, soft-delete, admin moderation API | ✅ built |
| R7 | Policy guardrail: no secondary use of location/attendance without fresh consent; review hooks | ➕ |
| R9 | Lockfiles committed, `npm ci` in CI, pinned versions (remove remaining `^`/`~`), `npm audit` gate in CI | ➕/partial |
| R10 | **Add minimum-age/DOB at signup + 18+ flags on event tiers** (or organizer age-verification terms) | ➕ **blocker before broad launch** |
| R11 | Complete DPAs with Stripe/PayPal/MTN/Twilio/Supabase/Expo/Sentry; document transfer basis; choose hosting region with lawful controller registration | ➕ pre-launch |
| R12 | NCSA (Rwanda) controller registration + data-processing register; local counsel review | ➕ pre-launch |

#### 4.2 Organizational controls

- Vendor DPAs signed before live payments (Stripe/PayPal/MTN/Twilio/Supabase/Expo/Sentry).
- Access-log reviews (privileged payment/error-report reads already audited — add scheduled review cadence).
- Staff privacy training + incident-response playbook (RUNBOOK exists; add privacy incident annex).
- Named DPO + register of processing activities (Art. 30 style) before launch.



#### 4.3 Residual risk after mitigation

| # | Inherent | Key mitigations in place | **Residual** |
|---|---|---|---|
| R1 | 15 High | TLS, backups, redaction, RBAC, audit, (added) at-rest encryption + secret mgmt | **Medium** |
| R2 | 12 High | signed rotating QR, verify, void-on-refund | **Low** |
| R3 | 12 High | default FRIENDS_ONLY / HIDDEN / TTL + (added) in-event opt-out + policy | **Low–Medium** |
| R6 | 12 High | reports / block / moderation + (added) content-review SLA | **Medium** |
| R10 |  ​12 High | **(added) age gate + 18+ event flags** | **Medium** (until minors fully handled: parental-consent flow if scaling to minors) |
| R11 |  ​12 High | DPAs + transfer basis + registration | **Low–Medium** |
| Others | ≤9 | as above | **Low** |

> **Note:** If after this plan any residual risk remains **High** (e.g., R1 without at-rest encryption, or R10 without an age gate), **consultation with the supervisory authority (NCSA; or ICO/DPA for EU/UK) is mandatory before launch.**

---

### 5. Approval & Maintenance

**DPO recommendation (draft):**
- [ ] Approved
- [x] **Approved with conditions** — conditions: (1) age-verification pathway (R10), (2) at-rest encryption + secret management (R1), (3) DPAs/transfer basis + NCSA registration (R11/R12), (4) documented consent wording for presence/notifications, (5) data-export endpoint (portability), (6) error-report retention window.

- [ ] Escalated to DPA

**Re-evaluation schedule:**
- **Annual** review.
- **Immediately upon:** adding any AI/ML or biometric feature, entering a new jurisdiction, changing payment/processor, storing location historically, or crossing large-scale threshold (≥ meaningful population segment), or a breach under Art. 33/34.



---

*Prepared from the current Drexdel codebase. Follow-up artifacts available on request: Privacy Policy + Terms + Refund Policy (for `app/legal/`), record of processing activities, processor DPA list, DPIA for the presence feature.*