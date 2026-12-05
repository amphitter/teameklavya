# EventHub — Security Audit

Date: 2026-12-05 · Base `8792ef0` · Scope: backend, frontend, configuration,
dependencies, CI. Method: source inspection, `npm audit`, and the project's own
static selftests. No penetration test and no browser were available.

Severity: **High** = exploitable now with meaningful impact · **Medium** =
needs a precondition or adds material risk · **Low** = hardening.

## 1. Findings

| ID | Severity | Finding | Evidence | Fix |
| --- | --- | --- | --- | --- |
| SEC-01 | High | Access token is a 7-day JWT stored in `localStorage`; no refresh tokens, no rotation, no per-device revocation. XSS steals a week-long session. | `auth.controller.js:12-18`; 18 frontend files read `localStorage["token"]` | B3 |
| SEC-02 | High | Passwords hashed with bcrypt (cost 10) rather than Argon2id. | `auth.controller.js:34`, `scripts/create-admin.js`, `admin.js` | B2 |
| SEC-03 | High | No multi-factor authentication for administrators or organizers. | `user.model.js` has no MFA fields | B5 |
| SEC-04 | High | Password-reset OTP (6 digits, 10 min) has no attempt limit, is stored and queried in clear text, and a successful reset leaves existing sessions valid. | `auth.controller.js:290-309`, `352-364` | B4 |
| SEC-05 | High | Dependency advisories: backend 21 (3 critical, 15 high) incl. Mongoose `$nor` sanitisation bypass (NoSQL injection), `proxy-addr` IP spoofing, Engine.IO/ws DoS; frontend 14 (2 critical, 11 high) incl. Next.js image-optimizer DoS. | `npm audit` 2026-12-05 | **Fixed in B1** — backend 0 advisories; frontend 1 (`tar`, install-time only, see §5) |
| SEC-06 | Medium | No CSRF defence. Not needed while auth is a Bearer header, but mandatory once cookies carry sessions. | — | B3 |
| SEC-07 | Medium | Rate limits are per IP only. Password spraying and credential stuffing from many addresses are not throttled per account. | `config/rate-limits.js` | B6 |
| SEC-08 | Medium | Frontend sends no security headers (no CSP, HSTS, frame or referrer policy). | `frontend/next.config.ts` has no `headers()` | B7 |
| SEC-09 | Medium | Google OAuth starts without a `state` parameter (login CSRF); the exchange code's audience is not checked. | `routes/google.routes.js:22`, `config/passport.js:40-44` | B7 |
| SEC-10 | Medium | `RATE_LIMIT_DISABLED=1` disables every limiter, in production too. | `config/rate-limits.js:77` | B7 |
| SEC-11 | Medium | No CI: no secret scanning, dependency scanning, tests or build gate on pull requests. | no `.github` directory | B8 |
| SEC-12 | Low | E-mail verification and password-reset tokens are stored in clear text; a database read yields working tokens. | `user.model.js:171-181` | B4 |
| SEC-13 | Low | Reset flow logs e-mail addresses and token presence. | `auth.controller.js:321-327` | B4 |
| SEC-14 | Low | Signup answers `409 Email already registered`, which confirms account existence. | `auth.controller.js:31` | accepted, rate-limited |
| SEC-15 | Low | No notification on sign-in from a new device or location. | — | B6 |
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
| User sessions | XSS token theft | none beyond output encoding | high until SEC-01 is fixed |
| Admin accounts | credential stuffing, phishing | password policy, IP rate limit | high until MFA (SEC-03) |
| Participant PII | IDOR on registrations, exports | `requireEventManager` | medium; needs regression tests |
| Uploaded files | disguised malware, bombs | magic bytes, size, bomb guard | low; no AV scanning |
| Payments | forged success | not applicable yet | must verify webhooks when added |
| Secrets | leaked in repo or logs | `.env`, scan script | medium until CI enforces it |
| Availability | DoS on API or sockets | rate limits, body limits | medium; ws/engine.io advisories |

## 4. Fix log

| ID | Fix | Verified by |
| --- | --- | --- |
| SEC-05 | Backend: `npm audit fix` plus nodemailer 7 → 10.6.3 and a `ws` override to 8.23.1. Frontend: Next 15.5.9 → 15.5.29, `ws` override, sharp 0.35.6, PostCSS override. | `npm audit` (0 / 1), static selftests, `tests/email-smtp.selftest.js`, `tsc`, parse gate, 96 frontend checks, `next build` 43/43, `npm ci` from the new lockfiles |

## 5. Accepted risks

- **`tar` 7.5.24 (frontend, high).** Reached only through `@tailwindcss/oxide` at
  install time, where it extracts the package's own integrity-checked binary.
  The advisories concern untrusted archives. Forcing tar 8 under oxide would
  risk breaking installs for no runtime benefit.
- **Signup enumeration (SEC-14).** Kept for usability; rate-limited.

## 6. Release gate

The platform must not be declared production-ready until SEC-01 … SEC-05 and
SEC-09 … SEC-11 are closed and verified. Status of each is tracked in
`IMPLEMENTATION_PROGRESS.md`.
