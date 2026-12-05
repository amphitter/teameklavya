# EventHub — Implementation Roadmap

Dependency-aware plan derived from `PROJECT_AUDIT.md`, `FEATURE_STATUS.md` and
`SECURITY_AUDIT.md`. Each task lists what it depends on and how it is verified.
Live status is in `IMPLEMENTATION_PROGRESS.md`.

Verification legend: **S** = static/unit check that runs without a database ·
**D** = database-backed suite (needs CI or a dev machine) · **B** = browser
(needs Playwright browsers) · **M** = manual production step.

## Stage A — Discovery and audit

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| A1 | Project, architecture, feature, security, deployment audits | — | S |
| A2 | Dependency-aware roadmap and progress log | A1 | S |

## Stage B — Critical security (release gate)

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| B1 | Patch dependency advisories without breaking changes; record the rest | A1 | S, D |
| B2 | Argon2id password hashing with transparent bcrypt upgrade on login | A1 | S |
| B3 | Sessions: 15-minute access token, rotating refresh token in an HttpOnly cookie, reuse detection, per-device revocation, logout-all, CSRF origin check; frontend keeps the access token in memory | B2 | S, B |
| B4 | OTP attempt limits and lockout, hashed OTP/reset/verification tokens, one-time use, session revocation on reset, password policy on reset, no PII in logs | B3 | S, D |
| B5 | TOTP MFA with backup codes; enforced for super admins; recovery script | B3 | S, D |
| B6 | Per-account login throttling and new-device sign-in alert | B3 | S, D |
| B7 | Frontend security headers, OAuth `state`, block `RATE_LIMIT_DISABLED` in production, EXIF stripping, IPv6 rate-limit key | B1 | S, B |
| B8 | CI: install, type check, parse gate, unit tests, build, `npm audit`, secret scan, migration syntax | B1 | S (workflow), CI |
| B9 | Object-level authorization regression tests | B3 | S, D |

## Stage C — UI/UX

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| C1 | Design system pass: tokens for type, spacing, radius, colour; table, tooltip, select, textarea, toast patterns; focus rings; AA contrast | A1 | S, B |
| C2 | Shared states: skeleton, empty, error, retry, error boundaries, offline/connection indicator | C1 | S, B |
| C3 | Global command bar (⌘K) with keyboard navigation and quick actions | C2 | B |
| C4 | Participant home: personalised dashboard, recommended/trending/recently viewed/saved events, tickets shortcut, profile completion, onboarding checklist | C2 | B |
| C5 | Organizer studio: collapsible sidebar, participant management, event settings, certificates tab | C2, E4 | B |
| C6 | Admin: security alerts, audit log viewer, job status, system health | C2, F4 | B |

## Stage D — Existing feature quality

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| D1 | Fix the selftests that already fail on `main` (phase5, phase12, scale, recovery) | A1 | S |
| D2 | Per-page metadata, event structured data, 404/410 handling | C1 | S, B |
| D3 | Search suggestions, history, filters; privacy-aware | C3 | S, D |
| D4 | PWA: offline fallback, update flow, optional push | C2 | B |

## Stage E — New product features

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| E1 | Registration: deadline, capacity, waitlist with automatic promotion, cancellation, modification, duplicate prevention | B3 | S, D |
| E2 | Event lifecycle: registration open/closed, cancellation, postponement, notifications, audit history | E1 | S, D |
| E3 | Ticket categories, early-bird, coupons, transfer, cancellation | E1 | S, D |
| E4 | Certificates: templates, PDF, unique ids, bulk generation, e-mail, public verification, revocation | E2, F2 | S, D |
| E5 | Event templates, cloning, recurring series with time-zone handling | E2 | S, D |
| E6 | Social: sharing, hashtag following, collections, edit history, mute topics, media gallery, configurable feed ranking | C2 | S, D |
| E7 | Live: sequence ids, idempotent handling, backoff, connection health, team competitions, activity scheduling | F3 | S, D |
| E8 | AI assistant (optional, permission-aware, quota-limited, disable switch) | B3, F4 | S, M |
| E9 | Payments (sandbox-first): orders, signed webhooks, idempotency, refunds, reconciliation | E3, B3 | S, M |

## Stage F — Performance and reliability

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| F1 | Index review against real query patterns; N+1 sweep; connection pool settings | A1 | D |
| F2 | Durable job queue with retries, backoff, dead-letter, deduplication, monitoring | B1 | S, D |
| F3 | Socket.IO Redis adapter and stateless live state for multi-instance | F1 | D |
| F4 | Observability: structured logs, error monitoring, readiness/liveness, dependency checks, alert thresholds | B8 | S, M |
| F5 | Caching review: explicit invalidation, never cache private data | F1 | D |

## Stage G — Testing

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| G1 | Backend suites for auth, authorization, registration, tickets, payments, jobs | B, E | D |
| G2 | Frontend component tests for login, onboarding, discovery, registration, tickets, organizer flows, error states | C | S, B |
| G3 | Playwright end-to-end for the nine critical flows | C, E | B |
| G4 | Load profile at 100 / 500 / 1,000 simulated participants; report measured numbers | F | load |
| G5 | Accessibility audit (WCAG 2.2 AA) | C | B |

## Stage H — Deployment

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| H1 | Staging environment and seed data | B8 | M |
| H2 | Production environment variables, secrets, domain and TLS | B | M |
| H3 | Migration procedure (backward compatible, never destructive automatically) and rollback | F1 | D, M |
| H4 | Backup and restore verification | H1 | M |
| H5 | Release tagging, health checks, deployment logs | H2 | M |

## Stage I — Final verification

| ID | Task | Depends on | Verify |
| --- | --- | --- | --- |
| I1 | Documentation set (13 documents) | all | S |
| I2 | Re-run every check; production readiness report with accurate statuses | all | S, D, B, M |

## Explicit non-goals for this cycle

- Replacing MongoDB with PostgreSQL or changing hosting providers.
- A second UI framework or a global state library.
- A dedicated search engine before scale justifies it.
- Making AI a dependency of any core flow.
