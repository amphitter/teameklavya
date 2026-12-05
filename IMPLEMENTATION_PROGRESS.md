# EventHub — Implementation Progress

Working log for the upgrade programme defined in `IMPLEMENTATION_ROADMAP.md`.
Update after every stage: what changed, what was verified, what is next.
Status vocabulary: `DONE`, `IN PROGRESS`, `BLOCKED`, `NOT STARTED`.

## Environment constraints (read before resuming)

- Sandbox: Node 22, no MongoDB binary (`mongodb-memory-server` cannot download
  one), no Redis, no third-party credentials.
- Therefore: database-backed suites (`*.e2e.js`, most `*.selftest.js`)
  **cannot run here**. New logic is written as pure modules with a no-database
  selftest so it can be verified; integration coverage is added for CI.
- A browser **can** run here: `playwright-core` plus `@sparticuz/chromium`
  give a headless Chromium with no download. Inflate `bin/al2023.tar.br` from
  the package and put its `lib` on `LD_LIBRARY_PATH` (the package only does
  that itself on Amazon Linux), use `.default` on the import, pass only
  `["--no-sandbox", "--disable-dev-shm-usage"]` and never the package's own
  `args` (they disable the web security the checks are about). The scripts are
  in `frontend/tests/browser/`; see the README there.
- A production build needs `NEXT_FONT_GOOGLE_MOCKED_RESPONSES` pointing at a
  file with at least one real `@font-face` rule, or next/font tries to download
  Inter and the build fails offline.
- Branch: `arena/a0710278-teameklavya` (from `main` `4eab3e6`). Commit and push
  only to this branch.

## Stage A — Discovery and audit

| ID | Task | Status | Notes |
| --- | --- | --- | --- |
| A1 | Audit documents | DONE | `PROJECT_AUDIT.md`, `ARCHITECTURE.md`, `FEATURE_STATUS.md`, `SECURITY_AUDIT.md`, `DEPLOYMENT_READINESS.md` |
| A2 | Roadmap and progress log | DONE | `IMPLEMENTATION_ROADMAP.md`, this file |

Verified during the audit: 305 endpoints, 68 pages, 47 models, 38 services, 56
backend test files, 8 frontend test files, 0 CI workflows; `npm audit` backend
21 (3 critical) / frontend 14 (2 critical).

## Stage B — Critical security

| ID | Task | Status | Notes |
| --- | --- | --- | --- |
| B1 | Dependency advisories | DONE | backend 21 → 0; frontend 14 → 1 (`tar`, install-time, accepted at the time; pinned to 8.1.3 in B8, now 0). nodemailer 10.6.3, ws 8.23.1, Next 15.5.29, sharp 0.35.6. New `tests/email-smtp.selftest.js` (4 checks) proves the SMTP path and recipient-injection fix |
| B2 | Argon2id | DONE | `utils/password.js` (Argon2id 19 MiB / t=2 / p=1; bcrypt verified and re-hashed on sign-in; unknown e-mail burns time). `tests/password-hash.selftest.js` 7/0. Commit `007ea98` |
| B3 | Sessions, refresh rotation, cookies, CSRF | DONE | Backend session service + routes; frontend migrated off `localStorage["token"]`. `tests/session-security.selftest.js` 19/0, `frontend/tests/session.test.js` 27/0, `tsc` 0, parse gate 225, `next build` OK. **Not verified:** database-backed integration and a real HTTP/browser run (sandbox limits) |
| B4 | OTP / reset / verification hardening | DONE | Codes, reset tokens and verification tokens stored as keyed digests; 5 guesses per code (atomic); 60 s resend cooldown; generic answers; single-use reset token; a reset revokes every session and notifies the owner. `tests/account-recovery.selftest.js` 20/0, `tests/auth-recovery-flow.selftest.js` 17/0 (real routes, in-memory doubles). **Not verified:** against MongoDB |
| B5 | MFA (TOTP) | DONE | RFC 6238 second factor: sealed secret, single-use codes, 10 recovery codes, five-guess sign-in challenge, enrolment ends other sessions, privileged-access gate (admin API, moderation, event management, registration export, live controls over HTTP and Socket.IO), Google sign-in cannot bypass it, admin reset + CLI break-glass. Opt-in until `MFA_REQUIRE_PRIVILEGED=1`. `tests/mfa.selftest.js` 33/0, `tests/mfa-flow.selftest.js` 29/0. Frontend: settings section, login code step, OAuth callback. **Not verified:** against MongoDB, or in a browser |
| B6 | Account throttling, sign-in alerts | DONE | Sign-in counted per account (hash of the address; 8 failures / 15 min; a success clears it; identical answer for an unknown address) and reset codes capped per account (5/hour). New-device e-mail alert with a 3/hour budget; only the network of an address is stored. `tests/login-security.selftest.js` 17/0, `tests/login-security-flow.selftest.js` 14/0. **Not verified:** against MongoDB or Redis, or in a browser |
| B7 | Headers, OAuth state, rate-limit switch, EXIF, IPv6 key | DONE | Enforced nonce CSP + HSTS/frame/referrer/permissions headers on the frontend, `default-src 'none'` on the API; Google `state` + a dedicated audience for the exchange code; `RATE_LIMIT_DISABLED` ignored in production; lossless EXIF/XMP stripping; one IPv6-safe network key for every limiter, socket cap and restriction. `tests/image-metadata.selftest.js` 25/0, `tests/oauth-state.selftest.js` 16/0, `tests/edge-security.selftest.js` 14/0, `frontend/tests/security-headers.test.js` 16/0. **Not verified:** in a real browser, against MongoDB or Redis |
| B8 | CI pipeline | DONE | `.github/workflows/ci.yml` on every push to `main` and every pull request, no secrets. Blocking: backend secret scan, parse gate (306 files), 18 no-database suites, `npm audit` at high and above; frontend `tsc`, parse gate (228 files), six unit suites, production build, audit. Report-only until green: legacy gates (phase5, phase12) and the database suites. Frontend `tar` pinned to 8.1.3, so `npm audit` is 0 / 0 |
| B9 | Authorization regression tests | DONE | `tests/authorization.selftest.js` 59/0 and `tests/helpers/memory-model.js` (an in-memory store built from the real schemas). The map: 317 endpoints with their guards, three reviewed lists checked exactly (67 public, 23 event-managed, 31 admin). The gates: the four auth guards and the ticket, activity and registration controllers over real HTTP; every refusal checked to have changed nothing. Found and fixed on the way: the cron endpoints ran without a secret in production (SEC-18). |

## Stage C — UI/UX

| ID | Task | Status | Notes |
| --- | --- | --- | --- |
| C1 | Design system pass | DONE | One toast entry point (71 files), one Skeleton, one focus ring, select/textarea/table/tooltip primitives, AA contrast fixed on 18 routes in both themes. The 39 hand-rolled native `<select>`/`<textarea>` call sites were **not** rewritten one by one — see below. |
| C2 | Shared states | DONE | `global-error.tsx`, `(app)/error.tsx`, `(app)/loading.tsx`, offline banner, `toast.run` + `errorMessage` (44 checks) |
| C3 | Command bar (⌘K) | DONE | `shell/command-bar.tsx`: keyboard navigation, grouped results, recents; a floating button on phones, where there is no ⌘K |
| C4 | Participant home | DONE | `/dashboard`: next ticket, stats, onboarding checklist, profile completion, For you, trending, recently viewed. "Saved events" is **not** there: the product has saved *posts*, not saved events. |
| C5 | Organizer studio | NOT STARTED | Needs E4 (certificates) |
| C6 | Admin | DONE | `/admin/observability`: security alerts, system health, captured errors, audit log viewer (both trails, filterable, paged), job status. 36 browser checks |

## Stage D — Existing feature quality

| ID | Task | Status |
| --- | --- | --- |
| D1 | Failing selftests (phase5, phase12, scale, recovery) | DONE for phase5 and phase12; scale and recovery now run in CI |
| D2–D4 | SEO, search, PWA | NOT STARTED |

## Stage E — New product features

| ID | Task | Status |
| --- | --- | --- |
| E1–E9 | Registration, lifecycle, tickets, certificates, templates, social, live, AI, payments | NOT STARTED |

## Stage F — Performance and reliability

| ID | Task | Status | Notes |
| --- | --- | --- | --- |
| F1 | Indexes, N+1 sweep, connection pool | NOT STARTED | |
| F2 | Durable job queue | NOT STARTED | The external cron endpoints are the interim; `/admin/observability/jobs` says so |
| F3 | Socket.IO Redis adapter | NOT STARTED | |
| F4 | Observability | DONE | Structured logger, error monitor, liveness + readiness, admin reads. 96 checks, no database needed |
| F5 | Caching review | NOT STARTED | |

## Stage G — Testing

| ID | Task | Status |
| --- | --- | --- |
| G1–G5 | Backend, frontend, end-to-end, load, accessibility | NOT STARTED |

## Stage H — Deployment

| ID | Task | Status |
| --- | --- | --- |
| H1–H5 | Staging, production config, migrations, backups, release | NOT STARTED |

## Stage I — Final verification

| ID | Task | Status |
| --- | --- | --- |
| I1–I2 | Documentation set, readiness report | NOT STARTED |

## Decisions taken

- Keep MongoDB, Next.js + Tailwind + Radix, and the current hosting. The
  brief's PostgreSQL references do not apply to this codebase.
- New domain logic goes into pure modules with no-database selftests, so it can
  be verified in this environment.
- Cookie-based sessions are viable because the frontend and API share the
  registrable domain `aynam.in` (same-site), and on localhost in development.

### B3 — what changed (sessions)

Backend (all `node --check` clean):

- `utils/tokens.js` — access tokens (default `15m`, issuer `eventhub`, audience
  `eventhub-web`, `purpose=auth`, `typ=access`, `sid`, `tokenVersion`); opaque
  32-byte refresh tokens stored only as SHA-256.
- `utils/cookies.js` — `eh_refresh` cookie (HttpOnly, Secure in production,
  SameSite=Lax, path `/api/auth`), parser, `requireSameOrigin` CSRF guard.
- `models/session.model.js`, `models/usedCode.model.js`,
  `services/session.service.js` — issue / rotate / resume / revoke / list,
  per-session activity check, one-time-code burn.
- `auth.middleware.js`, `socket-auth.middleware.js` — `verifyAccessToken` plus
  `isSessionActive`; no ad-hoc `jwt.verify`.
- `auth.controller.js`, `auth.routes.js`, `google.routes.js` — `POST /refresh`,
  `POST /logout`, `POST /logout-all`, `GET /sessions`, `DELETE /sessions/:id`;
  the OAuth exchange burns its code and issues a session.
- `config/rate-limits.js` — `AUTH_REFRESH`: 30/min keyed by the refresh token
  (so one campus NAT cannot exhaust it); cookie-less callers fall through to the
  global `/api` bucket.

Frontend:

- `utils/api-base.js`, `utils/session.ts`, `utils/api.js` — token in memory,
  cookie refresh on load and on 401 (shared in-flight, single replay), CSRF
  header and `withCredentials` on every call, `same-origin` API mode.
- `lib/socket.ts` — the handshake token is supplied by a function, so it is
  renewed before the first connect and every reconnect (the old
  `reconnect_attempt` listener was on the Socket and never fired); a rejected
  handshake forces one rotation, then reconnects or discards the singleton.
- 18 files that read `localStorage["token"]` now use the session module;
  `user`/`role` stay in storage as display hints only.
- A transient failure (offline, 5xx, 429) never signs the user out; only an
  explicit refusal does. Two tabs refreshing at once no longer log each other
  out (server resumes the successor session; client retries once on `409`).

Environment: `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL_DAYS`,
`REFRESH_ROTATION_GRACE_MS`, `COOKIE_SAMESITE`, `AUTH_ALLOW_LEGACY_TOKENS`
(documented in `backend/.env.example`); `NEXT_PUBLIC_API_URL=same-origin` +
`BACKEND_PROXY_URL` in `frontend/.env.example`.

### B4 — what changed (account recovery)

- `utils/secret-hash.js` — HMAC-SHA256 digests (`d1:` prefix) for short-lived
  secrets, constant-time comparison, and a fallback that still accepts a value
  written in the clear by the previous release.
- `services/account-recovery.service.js` — the policy as pure functions: issue,
  evaluate, burn, cooldown, single-use reset token, verification token.
- `controllers/auth.controller.js` — every flow goes through the policy; the
  guess counter is an atomic `$inc` whose returned value decides the verdict;
  the reset token is spent before the password is hashed; a completed reset
  bumps `tokenVersion`, calls `revokeAllForUser(…, 'password_reset')` and sends
  a "password was changed" e-mail; no address, token or password length is
  logged.
- `routes/auth.routes.js` — the reset inputs are validated (six numeric digits;
  the same password rule as signup, now stated explicitly including the symbol
  express-validator has always required). The signup and reset forms show that
  symbol in their checklists; they did not before.
- `models/user.model.js` — `resetOtpAttempts`, `resetOtpIssuedAt`;
  `scripts/retention-sweeper.js` clears them with an expired code.
- Environment: `OTP_MAX_ATTEMPTS`, `OTP_RESEND_COOLDOWN_SECONDS`,
  `RESET_TOKEN_TTL_MINUTES`, `EMAIL_VERIFY_TTL_HOURS`, `AUTH_TOKEN_SECRET`
  (all optional; documented in `backend/.env.example`).

Residual: the verification link is a `GET` whose token is in the query string,
as before. It is single-use, lives 24 hours, and the backend logs `req.path`
without the query string.

### B5 — what changed (multi-factor authentication)

- `utils/totp.js` — TOTP/HOTP and base32, written against the RFC's test
  vectors rather than pulled in as a dependency. `utils/secret-box.js` seals
  the shared secret with AES-256-GCM under `MFA_ENCRYPTION_KEY`
  (`AUTH_TOKEN_SECRET`, then `JWT_SECRET`, as fallbacks).
- `services/mfa.service.js` — enrolment (pending until a code proves it),
  verification with single-use steps, recovery codes as keyed digests,
  disable, and the sign-in challenge. `models/mfaChallenge.model.js` is a row
  rather than a token: a JWT could not be counted or revoked.
- `services/privileged-access.service.js` — one rule, shared by every caller:
  an account with MFA acts only from a session that answered the second
  factor; with `MFA_REQUIRE_PRIVILEGED=1` a privileged account must enrol.
  `session.mfaVerifiedAt` is the authority; the `amr` claim in the access
  token is informational and survives rotation.
- The gate is mounted on the admin API, the moderation actions, event
  deletion, `requireEventManager` (so every event-management route, including
  the registration export) and every organizer control in the realtime engine.
- `controllers/auth.controller.js` — `login` returns a challenge instead of a
  session for an enrolled account; `/auth/mfa/{login,status,setup,verify,
  disable,backup-codes}`. `routes/google.routes.js` does the same for Google.
- Break-glass: `POST /api/admin/users/:id/mfa-reset` (audited, ends that
  account's sessions, e-mails the owner) and `scripts/reset-mfa.js` for the
  case where the only admin is the locked-out one.
- Frontend: a two-factor section in Settings (QR, manual key, recovery codes
  shown once, regenerate, turn off), a code step on the login screen, the
  OAuth callback handing its challenge to that step, and `api.js` ending a
  session that is refused a privileged action for want of the second factor.

### B6 — what changed (per-account throttling, sign-in alerts)

- `services/account-throttle.service.js` — counts by account, not by address,
  on the same sliding window as the HTTP limiters. The key is a SHA-256 of
  the address. It is counted before the password is verified (a throttled
  account costs no Argon2 time) and for addresses that do not exist (so the
  refusal is not an enumeration oracle). A correct password clears the count.
- `services/signin-alert.service.js` + `models/knownDevice.model.js` — the
  first time a browser signs in to an account, the owner is e-mailed the
  device, the address and the time. A session row was not enough to decide
  "have we seen this device?": sessions expire after 30 days and `logout-all`
  leaves nothing to compare against. Three alerts an hour per account at most.
- `services/emailTemplates.js` — `newSignIn`. The login screen counts down the
  server's `Retry-After` instead of inviting another attempt.
- Environment: `LOGIN_ACCOUNT_MAX_FAILURES`, `LOGIN_ACCOUNT_WINDOW_MINUTES`,
  `RESET_ACCOUNT_MAX_REQUESTS`, `RESET_ACCOUNT_WINDOW_MINUTES`,
  `SIGNIN_ALERT_MAX_PER_HOUR`, `SIGNIN_ALERT_ON_NEW_IP`.

### B7 — what changed (headers, OAuth state, the limiter switch, EXIF, IPv6)

- `frontend/src/lib/security-headers.ts`, `src/middleware.ts`, `next.config.ts`,
  `src/app/layout.tsx` — a Content-Security-Policy enforced with a per-request
  nonce, plus HSTS, `nosniff`, referrer and permissions policies and frame
  protection. `CSP_MODE=report-only|off` and `ALLOW_FRAMING=1` are the
  escape hatches. Enforcing a nonce means pages are rendered per request.
- `backend/config/security-headers.js` — the API origin allows nothing to run.
- `routes/google.routes.js`, `utils/tokens.js`, `config/passport.js` — OAuth
  `state`, a dedicated audience for the exchange code, verified addresses only.
- `config/rate-limits.js` — `RATE_LIMIT_DISABLED` cannot switch the limiters
  off in production.
- `utils/image-metadata.js` — EXIF/XMP/comments removed from every upload
  without re-encoding; `ALLOW_LOCAL_UPLOADS=1` to keep the disk fallback.
- `utils/ip-key.js` — the /56 network key, used by every limiter, socket cap
  and IP restriction.

### B8 — what changed (continuous integration)

- `.github/workflows/ci.yml` — four jobs, no secrets required. The two that
  block a pull request are the backend gate (secret scan, every file parses,
  18 no-database suites, `npm audit` at high and above) and the frontend gate
  (types, parse gate, six unit suites, a production build, audit).
- `backend/scripts/syntax-check.js` — `node --check` over all 306 backend
  files. A file that does not parse takes the server down at require() time;
  this catches it before any suite runs and needs nothing but Node.
- `backend/scripts/run-suites.js` — runs suites one after another and prints
  one line each; with `--keep-going` it runs all of them and exits non-zero if
  any failed. `npm run test:legacy` (phase5, phase12 — 6 and 3 failures that
  already exist on `main`) and `npm run test:db` (five suites that boot the
  real server against an in-memory MongoDB) use it. Both run in CI as
  `continue-on-error` jobs, so a new failure is visible without turning every
  pull request red until the suites are green. Stage G makes them blocking.
- `frontend/package.json` — `tar` 8.1.3 via an override. It is reached only
  through `@tailwindcss/oxide` at install time, and the advisories concern
  untrusted archives, so the earlier decision was to accept it; but the fix
  is a major that `@tailwindcss/oxide` does not depend on, the pinned tree
  installs from a clean lockfile, the frontend build is unchanged, and
  `npm audit` is now 0 for both projects. The accepted-risk entry is removed.
- `npm run test:ci` in both packages is exactly what CI runs, so it can be
  reproduced with one command.

### B9 — what changed (who may touch what)

- `tests/helpers/memory-model.js` — an in-memory stand-in for a Mongoose
  model, built from each model's own schema (references, hidden fields and
  all) and replacing all 48 model modules for the duration of a test. Filters
  are evaluated as written, so a test fails when a query stops being scoped to
  the caller — which a canned double cannot detect. Aggregation, transactions
  and `$expr` throw by name rather than returning nothing.
- `tests/authorization.selftest.js` — two halves. The map reads every router
  the server mounts and checks three hand-reviewed lists for exact equality:
  the 67 endpoints reachable without a session, the 23 that are event-scoped
  management and must carry `requireEventManager`, and the 31 under `/api/admin`
  that must carry an admin gate. The gates drive `requireAuth`, `requireAdmin`,
  `requireSuperAdmin`, `requireEventManager` and the ticket, activity and
  registration controllers through real HTTP, and check that a refusal changed
  nothing.
- `routes/cron.routes.js` — `CRON_SECRET` is now required in production. It
  was the one endpoint family that ran with no credential at all when its
  secret was missing (SEC-18).

### B7 in a real browser

The enforced Content-Security-Policy had been checked by reading responses,
never by a browser. A headless Chromium (from an npm package — no system
browser is needed) now loads five routes of the production build and reports:

- the policy carries a nonce and every executable inline script carries it;
- React hydrates and the service worker registers;
- an injected inline script, an inline event handler, a script from another
  origin and a `javascript:` URL are each refused;
- the app's own code triggers no violation.

It found a real defect: the service-worker registration was an inline script
that waited for the window `load` event, and `next/script` injects it after
hydration — on a fast page, after `load` had already fired. The listener was
added too late, so the worker never registered and offline QR tickets did not
work. It is now an effect in a client component, which has no such race and
needs no nonce. The WebSite JSON-LD is server-rendered for the same reason
(crawlers that do not run JavaScript can now see it).

To run it here: `npm install playwright-core @sparticuz/chromium` in a scratch
directory, inflate `al2023.tar.br` from the package and put its `lib` on
`LD_LIBRARY_PATH` — the package only does that automatically on Amazon Linux.
The check itself belongs in Stage G3 with the rest of the browser tests.

### D1 — the selftests that failed on `main`

`phase5` (64 passed / 6 failed) and `phase12` (228 / 3) are now 70 / 0 and
231 / 0, and the CI job that runs them blocks again. Each failure was a real
defect or a test that had stopped describing the product:

- **429 was never retried** (`phase5`). Two suites disagreed: one said a 429 is
  retryable, the other that it must never be auto-retried. The second was
  right about the reason — retrying on the ordinary backoff amplifies the load
  that got the client limited — and wrong about the conclusion. A 429 is now
  retried only as RFC 6585 allows: after the delay in `Retry-After`, and not at
  all when that delay is longer than 15 s, so the rate-limit state is shown
  instead of a request being held open. Tested in
  `frontend/tests/query-mutation.test.js` (34 checks).
- **Two polling loops the architecture had moved past** (`phase5`). The unread
  badge and the inbox are driven by the realtime socket, so there was no poll
  — and none is added while the socket is up. What was missing was the case
  where the socket cannot connect at all (a proxy that drops upgrades, a
  captive portal): nothing would ever move again. Both now re-read on an
  adaptive poll (20–30 s stretching to two minutes, paused in a hidden tab)
  only while the socket is not online.
- **A fixed one-minute timer for "Last seen 5m ago"** (`phase5`). Replaced
  with one timer set for the moment the label actually changes.
- **The meeting link was not on the event page** (`phase12`). An online or
  hybrid event's join link was only in the registration e-mail. It is now a
  "Join online" button for registered attendees — sanitised at the sink, and
  not shown to the public, who could otherwise share it.
- **Two unsanitised URL sinks** (`phase12`). A partner's website went straight
  into an `href`; a map embed went straight into an `<iframe src>`. Both are
  sanitised now, the iframe to the two map origins the policy already frames.
- **A missing `rel` on a `target="_blank"` link** (`phase12`).
- **A rate-limit bucket defined inside a controller** (`phase12`). It is in
  `config/rate-limits.js` with every other bucket.
- **The error taxonomy** had grown to thirteen codes while `phase13` still
  asserted ten.
- **`phase3`'s query counts** could include a background `createIndex` that
  landed inside the measured window, and asserted a filter shape that had
  since gained a moderation clause.

The two suites that need a database and had never run in CI — `part7-scale`
(two real server processes against one Mongo) and `part7-recovery` (restore a
backup and prove it) — now run in the database job, report-only.

### Stage C — what changed and how it was checked

**C1 — design system.**

- `src/lib/toast.ts` is now the only module that imports sonner. 71 files
  import `toast` from it. It adds `toast.run(promise, …)` (loading → success
  or error, and it always re-throws) and `errorMessage(error, fallback)`,
  which prefers the server's sentence and otherwise turns the status into one a
  person can act on — never "Request failed with status code 500".
- One Skeleton. `components/states.tsx` re-exports `components/ui/skeleton`
  instead of defining its own, so the message list and the story rail shimmer
  like everything else.
- One focus ring: a `:where(…)` rule in `@layer base`, so it loses to any
  component that defines its own.
- New primitives: `ui/select`, `ui/textarea`, `ui/table`, `ui/tooltip`. The
  fifteen hand-rolled `<select>`s and twenty-four `<textarea>`s still carry
  their own classes and were not migrated one at a time — a blind rewrite
  changes layout in ways a build cannot catch. What they get instead is the
  base-layer default (16px, so iOS does not zoom on focus) and the shared
  focus ring. Migrating them is cosmetic work that can be done screen by
  screen.
- Contrast. An axe-core sweep of 18 routes found 28 serious or critical
  violations in light mode and 5 in dark; all are fixed and both sweeps are
  clean. The substantive ones: secondary text was 4.16–4.39:1 on every tinted
  surface it sits on (`--color-on-surface-variant` #64709a → #5c6891); brand
  blue on a 10% brand tint was 4.24:1 (13 chips → #1D4ED8 in light mode);
  white on #3b82f6 was 3.67:1 (a new `--color-primary-solid` token, which
  deepens to #2563EB in dark mode where primary itself brightens); and several
  controls announced a name that did not contain their visible text or had no
  name at all (the account and profile buttons, the avatar button, three
  password toggles, an unlabelled select).

**C2 — shared states.** Route-level `error.tsx` for the shell and
`global-error.tsx` for the root; `loading.tsx` for the `(app)` group; an
offline banner that appears and clears with the connection. `SignInRequired`,
`EmptyState`, `ErrorState` and `EventCardSkeleton` were already in
`components/states.tsx` and are now used by the dashboard.

**C3 — command bar.** ⌘K / Ctrl+K from any route, or the "Jump to…" trigger in
the desktop header. A combobox with `aria-activedescendant`, arrow/Home/End
navigation, groups (actions, destinations, recents, events, people,
organizations, communities, search), 250 ms debounce, results from
`GET /search`. On a phone there is no ⌘K, so a 44×44 floating button opens the
same bar, hidden inside an open conversation where the composer owns the
bottom edge.

**C4 — participant home.** `/dashboard` reads tickets, registrations and
upcoming events in parallel and degrades one section at a time. "For you" is a
filter over the same request — events in a category the person picked, not
already listed, not already ticketed — so it needs no second round trip and no
ranking model. "Recently viewed" is device-local
(`src/lib/recently-viewed.ts`, eight entries, only the fields a card draws),
recorded by the event page.

**C6 — admin observability** (`/admin/observability`, on top of F4). Five
panels: security alerts (a required dependency down, a budget at HIGH or
CRITICAL, high-impact moderation actions and MFA resets in the last 24 hours,
a monitor that has stopped receiving errors), system health (the readiness
checks, with latency and reason), captured errors (grouped by fingerprint,
stack behind a disclosure), the audit log (ownership and moderation trails,
filterable by action, target and date, paged, with a merged view) and job
status. It uses the new `Table` and `Select` primitives.

Two more contrast fixes came out of building it: the success and warning
tokens were only 3.0–3.2:1 as text — on white and on their own light tints,
which is where status badges use them (`--color-success` #16a34a → #15803d,
`--color-warning` #d97706 → #b45309).

**Verification.** `tsc --noEmit`, `test:ci` (now 26 / 15 / 38 / 34 / 44 / 27 /
16), `next build`, `verify:csp` all exit 0. In a real headless Chromium
against the production build: 33 checks over the command bar, the dashboard,
the offline banner and the phone layout (`stage-c.js`), 36 over the admin page
(`admin-observability.js`), and the axe sweeps of 18 routes in both themes —
`frontend/tests/browser/`. The API is mocked in all of them, so they check the
interface, not the server.

### F4 — observability

- **Structured logs.** `utils/logger.js`: one JSON line per event on stdout or
  stderr by level, `LOG_LEVEL`, request-scoped children, and redaction that
  does not depend on the caller — secret-named keys are replaced, e-mail
  addresses and token-shaped strings are masked inside free text, values are
  capped in length, depth and count, and circular references are marked. The
  access log (`middleware/request-context.js`) now goes through it. A 24-digit
  Mongo id is deliberately *not* masked: it identifies a record.
- **Error monitoring.** `services/error-monitor.service.js` captures every
  5xx and unhandled rejection with request id, operation, user id and status —
  and nothing else. It keeps the last 200 in a ring buffer, fingerprints them
  so a loop is one row rather than five hundred, and forwards to
  `ERROR_MONITOR_WEBHOOK_URL` when set, behind a timeout and a circuit breaker
  so a failing monitor cannot slow a request down or receive a retry storm.
  There is no vendor SDK; the webhook is the transport.
- **Liveness and readiness.** `/api/health` answers "is the process able to
  serve" and touches no dependency (a database blip must not cause a restart
  loop). `/api/health/ready` checks the dependencies and answers 503 only when
  a *required* one is down; Redis is optional by design and can only degrade
  the answer. Neither is cached, and neither leaks a connection string.
- **Admin reads** at `/api/admin/observability` — `overview`, `errors`,
  `audit` (ownership and moderation trails, filterable and paged, with a
  merged view), `jobs` — behind the same guard as the rest of `/api/admin`
  (auth + role + MFA). Read-only.
- `tests/observability.selftest.js`: 96 checks. Backend gates green: parse
  315 files, secret scan clean, `test:ci` exit 0, `test:legacy` exit 0
  (phase5 70/0, phase12 231/0).

Also fixed: the report-only database job had failed on one stale assertion in
`part7-scale.selftest.js`, which looked for the shared rate-limit backend in
`config/rate-limits.js` when it has lived in `providers/redis/sliding-window.store.js`
(`RATE_LIMIT_PROVIDER=upstash`) since Part 6. The check now reads both files.

## Next step

**E4** (certificates), which unblocks C5 (organizer studio) — the last open
item in Stage C. D2–D4 depend on neither.
