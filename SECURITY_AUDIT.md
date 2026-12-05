# EventHub — Security Audit

Date: 2026-12-05 · Base `8792ef0` · Scope: backend, frontend, configuration,
dependencies, CI. Method: source inspection, `npm audit`, and the project's own
static selftests. No penetration test and no browser were available.

Severity: **High** = exploitable now with meaningful impact · **Medium** =
needs a precondition or adds material risk · **Low** = hardening.

## 1. Findings

| ID | Severity | Finding | Evidence | Fix |
| --- | --- | --- | --- | --- |
| SEC-01 | High | Access token is a 7-day JWT stored in `localStorage`; no refresh tokens, no rotation, no per-device revocation. XSS steals a week-long session. | `auth.controller.js:12-18`; 18 frontend files read `localStorage["token"]` | **Fixed in B3** — 15-minute access token in memory, rotating HttpOnly refresh cookie, per-device sessions (see §4) |
| SEC-02 | High | Passwords hashed with bcrypt (cost 10) rather than Argon2id. | `auth.controller.js:34`, `scripts/create-admin.js`, `admin.js` | **Fixed in B2** — Argon2id with transparent bcrypt upgrade (see §4) |
| SEC-03 | High | No multi-factor authentication for administrators or organizers. | `user.model.js` had no MFA fields | **Fixed in B5** — TOTP (RFC 6238) with sealed secret, single-use codes, recovery codes, and a gate that stops an enrolled admin or organizer from acting on a password-only session. Enrolment is opt-in until `MFA_REQUIRE_PRIVILEGED=1` (see §4 and §6) |
| SEC-04 | High | Password-reset OTP (6 digits, 10 min) has no attempt limit, is stored and queried in clear text, and a successful reset leaves existing sessions valid. | `auth.controller.js:290-309`, `352-364` | **Fixed in B4** — five guesses per code, counted atomically; the code and token are stored as keyed digests; a completed reset revokes every session (see §4) |
| SEC-05 | High | Dependency advisories: backend 21 (3 critical, 15 high) incl. Mongoose `$nor` sanitisation bypass (NoSQL injection), `proxy-addr` IP spoofing, Engine.IO/ws DoS; frontend 14 (2 critical, 11 high) incl. Next.js image-optimizer DoS. | `npm audit` 2026-12-05 | **Fixed in B1** — backend 0 advisories; frontend 1 (`tar`, install-time only, see §5) |
| SEC-06 | Medium | No CSRF defence. Not needed while auth is a Bearer header, but mandatory once cookies carry sessions. | — | **Fixed in B3** — `SameSite` cookie + `requireSameOrigin` on the cookie-authenticated routes (see §4) |
| SEC-07 | Medium | Rate limits are per IP only. Password spraying and credential stuffing from many addresses are not throttled per account. | `config/rate-limits.js` | **Fixed in B6** — sign-in and password-reset requests are counted per account (a hash of the address, counted for addresses that do not exist too), on the same sliding window as the HTTP limiters; a correct password clears the count (see §4) |
| SEC-08 | Medium | Frontend sends no security headers (no CSP, HSTS, frame or referrer policy). | `frontend/next.config.ts` has no `headers()` | B7 |
| SEC-09 | Medium | Google OAuth starts without a `state` parameter (login CSRF); the exchange code's audience is not checked. | `routes/google.routes.js:22`, `config/passport.js:40-44` | B7 |
| SEC-10 | Medium | `RATE_LIMIT_DISABLED=1` disables every limiter, in production too. | `config/rate-limits.js:77` | B7 |
| SEC-11 | Medium | No CI: no secret scanning, dependency scanning, tests or build gate on pull requests. | no `.github` directory | B8 |
| SEC-12 | Low | E-mail verification and password-reset tokens are stored in clear text; a database read yields working tokens. | `user.model.js:171-181` | **Fixed in B4** — keyed digests for the verification token, the reset code and the reset token (see §4) |
| SEC-13 | Low | Reset flow logs e-mail addresses and token presence. | `auth.controller.js:321-327` | **Fixed in B4** — the recovery and signup mail paths log outcomes only (see §4) |
| SEC-14 | Low | Signup answers `409 Email already registered`, which confirms account existence. | `auth.controller.js:31` | accepted, rate-limited |
| SEC-15 | Low | No notification on sign-in from a new device or location. | — | **Fixed in B6** — the owner is e-mailed the first time a browser signs in to the account (device, address, time, and what to do if it was not them); three alerts an hour per account at most (see §4) |
| SEC-16 | Low | Uploaded images keep their EXIF metadata; the local-disk fallback is served as public static files. | `storage.provider.js:312-317`, `server.js:190-192` | B7 |
| SEC-17 | Medium | No regression tests for object-level authorization (IDOR) on sensitive routes. | — | B9 |

## 2. What is already sound

- **Uploads**: magic-byte validation, per-folder size ceilings, decompression
  bomb guard, memory storage, orphan sweeper; nothing is executed from disk.
- **Authorization is server-side**: `requireAuth` re-reads the user (suspension,
  ban, `tokenVersion`); admin, super-admin and event-manager checks are
  independent of the frontend.
- **CORS**: `FRONTEND_URL` is normalised and must be `http(s)`; a wildcard is
  rejected by construction; each origin is paired with its `www.` form.
- **Helmet** on the API; JSON body limit 1 MB, urlencoded 2 MB.
- **Secrets**: none committed; `scripts/scan-secrets.js` is clean on `main`.
- **Search** filters private authors and restricted content server-side.
- **QR check-in** rejects a second scan of the same ticket.
- **Error handling**: normalised taxonomy; stack traces are not returned.

## 3. Threat model (abbreviated)

| Asset | Threat | Current control | Residual risk |
| --- | --- | --- | --- |
| User sessions | XSS token theft | access token is memory-only and lasts 15 minutes; the refresh token is an HttpOnly cookie that script cannot read; rotation, reuse detection, per-device revocation | low — script running in the page can still act as the user while it is open |
| Admin accounts | credential stuffing, phishing | password policy, IP rate limit, TOTP second factor with a privileged-access gate | low for enrolled accounts; medium for an admin who has not enrolled — enrolment becomes mandatory with `MFA_REQUIRE_PRIVILEGED=1` |
| Participant PII | IDOR on registrations, exports | `requireEventManager` | medium; needs regression tests |
| Uploaded files | disguised malware, bombs | magic bytes, size, bomb guard | low; no AV scanning |
| Payments | forged success | not applicable yet | must verify webhooks when added |
| Secrets | leaked in repo or logs | `.env`, scan script | medium until CI enforces it |
| Availability | DoS on API or sockets | rate limits, body limits | medium; ws/engine.io advisories |

## 4. Fix log

| ID | Fix | Verified by |
| --- | --- | --- |
| SEC-02 | `utils/password.js`: Argon2id (19 MiB, t=2, p=1) for every new hash; an existing bcrypt hash is verified and re-hashed on the next successful sign-in; an unknown e-mail burns comparable time. `admin.js`, `scripts/create-admin.js`, `scripts/seed-demo.js` use the same helper. | `tests/password-hash.selftest.js` (7 checks); `node --check` on every changed file |
| SEC-01 | Backend: `utils/tokens.js`, `utils/cookies.js`, `models/session.model.js`, `models/usedCode.model.js`, `services/session.service.js`; `auth.middleware.js`, `socket-auth.middleware.js`, `auth.controller.js`, `auth.routes.js`, `google.routes.js` — short-lived access tokens bound to a session, rotating refresh tokens with reuse detection, `eh_refresh` HttpOnly cookie, `POST /auth/refresh`, `/logout`, `/logout-all`, `GET /auth/sessions`, `DELETE /auth/sessions/:id`, one-time OAuth code. Frontend: `utils/session.ts`, `utils/api-base.js`, `utils/api.js`, `lib/socket.ts` and the 18 token readers — no token in `localStorage`; 401 refresh-and-replay; socket handshake renews the token per attempt. | `tests/session-security.selftest.js` (19 checks, no database); `frontend/tests/session.test.js` (27 checks, no browser); `tsc --noEmit`; parse gate (225 files); `next build` |
| SEC-06 | `requireSameOrigin` (`X-Requested-With` + allow-listed `Origin`) on `/auth/refresh` and `/auth/logout`; cookie `SameSite=Lax`, `HttpOnly`, `Secure` in production, path `/api/auth`. The frontend sends the header and `withCredentials` on every call. | `tests/session-security.selftest.js` (cookie attributes, origin/header matrix); `frontend/tests/session.test.js` (headers on every request) |
| SEC-07 | `services/account-throttle.service.js` — eight failed sign-ins per account per 15 minutes and five reset-code requests per account per hour, keyed by a SHA-256 of the address, on the shared sliding-window backend (cluster-wide with Redis). The counter runs before the password is checked, so a throttled account costs no Argon2 time, and it runs for addresses that do not exist, so the refusal cannot be used to find out who has an account. A correct password clears it. | `tests/login-security.selftest.js` (17 checks); `tests/login-security-flow.selftest.js` (14 checks over real HTTP: the ninth attempt is refused with a body identical for a known and an unknown address, a success clears the count, one account's failures do not touch another) |
| SEC-15 | `services/signin-alert.service.js`, `models/knownDevice.model.js`, `services/emailTemplates.js` (`newSignIn`). "New" means a user-agent the account has not used before — a known browser on another network is not news, because phones change networks constantly and a mail that arrives for no reason is a mail people learn to ignore (`SIGNIN_ALERT_ON_NEW_IP=true` opts in). A new account's first sign-in is not reported. Only the network of an address is stored (IPv4 /24, IPv6 /48), never the address. The alert never blocks a sign-in. | `tests/login-security.selftest.js` (user-agent naming, network reduction, alert budget); `tests/login-security-flow.selftest.js` (first browser alerts, the same browser does not, a different one does, six new devices produce three mails, a failed sign-in records nothing) |
| SEC-03 | `utils/totp.js` (RFC 6238, checked against the published vectors), `utils/secret-box.js` (AES-256-GCM for the shared secret), `services/mfa.service.js`, `services/privileged-access.service.js`, `models/mfaChallenge.model.js`, `models/user.model.js` (`mfa.*`), `models/session.model.js` (`mfaVerifiedAt`), `utils/tokens.js` (`amr`), `services/session.service.js`, `middleware/auth.middleware.js`, `middleware/socket-auth.middleware.js`, `services/realtime.service.js`, `controllers/auth.controller.js`, `controllers/admin.controller.js`, `controllers/live.controller.js`, `routes/auth.routes.js`, `routes/google.routes.js`, `routes/admin.routes.js`, `routes/moderation.routes.js`, `routes/event.routes.js`, `routes/organization.routes.js`, `scripts/reset-mfa.js`. Frontend: `components/settings/two-factor-section.tsx`, `components/auth/login-form.tsx`, `app/oauth-callback/OAuthCallback.tsx`, `utils/api.js`. A correct password is no longer a session on an enrolled account — the sign-in returns a five-minute challenge, and Google sign-in does the same. The secret is sealed with a key from the environment, so a database dump yields neither it nor the recovery codes (keyed digests). A TOTP code is single-use: the accepted time step is claimed with one atomic update, so ten parallel answers produce one session. A challenge allows five guesses and is then deleted. Enrolment ends every other session. The gate covers the admin API, moderation, event deletion, every event-management route (including the registration export) and every live-session control, over HTTP and Socket.IO. An admin can clear a locked-out user's second factor (audited, sessions ended, owner e-mailed); if the only admin is locked out, `scripts/reset-mfa.js` does it from the server. | `tests/mfa.selftest.js` (33 checks: RFC 4226/6238 vectors, base32, drift window, sealing, tamper and wrong-key handling, recovery-code shape, wiring); `tests/mfa-flow.selftest.js` (29 checks over real HTTP with in-memory doubles: challenge, single use, five-guess burn, 10 parallel correct codes, recovery codes, rotation keeping the factor, the gate, the admin reset, nothing secret in the log) |
| SEC-04, SEC-12 | `utils/secret-hash.js` (HMAC-SHA256 keyed by `AUTH_TOKEN_SECRET`, falling back to `JWT_SECRET`), `services/account-recovery.service.js` (the policy, as pure functions), `models/user.model.js` (`resetOtpAttempts`, `resetOtpIssuedAt`), `controllers/auth.controller.js`, `routes/auth.routes.js`, `scripts/retention-sweeper.js`. Codes, reset tokens and verification tokens are stored as digests — a six-digit code in the clear is password-equivalent for anyone who can read the database. A code dies after `OTP_MAX_ATTEMPTS` (5) wrong guesses, counted with an atomic `$inc` so parallel guesses cannot beat the limit; a new code is rate-limited per account (60 s); every rejection returns one generic message; the reset token is single-use and spent before the password is hashed; a completed reset bumps `tokenVersion`, revokes every session and e-mails the owner. A value written in the clear by the previous release still verifies, so links already in inboxes keep working. | `tests/account-recovery.selftest.js` (20 checks: digests, limits, cooldown, single use, legacy values, configuration); `tests/auth-recovery-flow.selftest.js` (17 checks over real HTTP with in-memory doubles: generic answers, burn on the fifth guess, 20 parallel guesses, one winner among 10 correct ones, Argon2id hash, session revocation, no address in the log) |
| SEC-13 | Removed the debug logging from the reset flow and the signup mail path (addresses, token presence, password length), and a `/auth/me` line that logged the user id on every call. `tests/auth-recovery-flow.selftest.js` captures every `console` call of a full run and fails if any line contains a test address. Ticket-mail logs still name the recipient; they are part of the structured-logging work (Stage F), not of this fix. | `tests/auth-recovery-flow.selftest.js` ("no log line from this run names an account") |
| SEC-05 | Backend: `npm audit fix` plus nodemailer 7 → 10.6.3 and a `ws` override to 8.23.1. Frontend: Next 15.5.9 → 15.5.29, `ws` override, sharp 0.35.6, PostCSS override. | `npm audit` (0 / 1), static selftests, `tests/email-smtp.selftest.js`, `tsc`, parse gate, 96 frontend checks, `next build` 43/43, `npm ci` from the new lockfiles |

## 5. Accepted risks

- **`tar` 7.5.24 (frontend, high).** Reached only through `@tailwindcss/oxide` at
  install time, where it extracts the package's own integrity-checked binary.
  The advisories concern untrusted archives. Forcing tar 8 under oxide would
  risk breaking installs for no runtime benefit.
- **MFA is opt-in (SEC-03).** The mechanism is complete and enforced for
  anyone who enrols, but an administrator or organizer who never enrols is
  still protected by a password alone. The platform has one permanent
  administrator, and an admin locked out of their own platform cannot fix
  anything, so mandatory enrolment is a switch (`MFA_REQUIRE_PRIVILEGED=1`)
  to be turned on once the super admin has enrolled. The settings screen
  already tells privileged users to enrol; the admin user list does not show
  who has, because there is no admin user screen yet.
- **Signup enumeration (SEC-14).** Kept for usability; rate-limited.

## 6. Release gate

The platform must not be declared production-ready until SEC-01 … SEC-05 and
SEC-09 … SEC-11 are closed and verified. Status of each is tracked in
`IMPLEMENTATION_PROGRESS.md`.

Two conditions attach to the B3 session work:

- `AUTH_ALLOW_LEGACY_TOKENS` exists only so an existing deployment can roll out
  without signing everyone out. It **must be unset (or `false`) in production**
  once the release has been live longer than the old 7-day token lifetime;
  while it is on, pre-session tokens are still accepted.
- The session endpoints have been verified against in-memory doubles, not
  against MongoDB. A database-backed integration run belongs in CI before the
  first production release (Stage G).
