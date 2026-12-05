# EventHub — Project Audit

Date: 2026-12-05 · Base commit: `8792ef0` (`main`) · Branch: `arena/089ae831-teameklavya`

This audit was produced by inspecting the repository, not by trusting the existing
reports (`EVENTHUB_COMPLETE_SYSTEM_DOCUMENTATION.md`, `FINAL_*REPORT.md`, `PART*`).
Every number below was counted from the working tree; anything that could not be
verified in this environment is marked **unverified**.

## 1. Method and limits

| Check | How | Result |
| --- | --- | --- |
| Inventory | file counts, route extraction, model/service listing | verified |
| Static correctness | `node --check` on backend files, `scripts/parse-check.js` on frontend | verified |
| Types | `npx tsc --noEmit` (frontend) | verified |
| Unit / static selftests | `backend/tests/*.selftest.js` that need no database | verified |
| Database-backed suites | `mongodb-memory-server` needs to download a MongoDB binary; the sandbox cannot reach `fastdl.mongodb.org` | **not run** |
| Browser / E2E | no browser binaries in the sandbox | **not run** |
| Live services | no MongoDB, Redis, Cloudinary, Resend or OAuth credentials | **not run** |

The database-backed suites are the main gap: they are the project's real
integration tests (registration, tickets, live quiz, communities, trust and
safety). They must be run in CI or on a developer machine before release.

## 2. Verified inventory

| Item | Count | Notes |
| --- | --- | --- |
| API endpoints | 305 | 26 routers mounted under `/api`; no commented-out routes |
| Frontend pages | 68 | `page.tsx` files under `frontend/src/app` |
| Mongoose models | 47 | `backend/models` |
| Backend services | 38 | `backend/services` |
| Controllers | 25 | `backend/controllers` |
| Backend test files | 56 | selftests and e2e suites |
| Frontend test files | 8 | 4 runners + 4 test modules |
| Frontend components | 117 | 15 shared UI primitives under `components/ui` |
| Design tokens | 109 CSS variables | `globals.css`, light and dark |
| CI workflows | 0 | no `.github` directory |

## 3. Technology stack (verified)

**Backend** — Node `>=20 <21` (sandbox runs 22), Express 5.1, Mongoose 8.19,
Socket.IO 4.8, jsonwebtoken 9, bcryptjs 3, multer 2, nodemailer 7, helmet 8,
express-rate-limit 8, express-validator 7, Cloudinary 2, Passport (Google
OAuth 2), qrcode, json2csv.

**Frontend** — Next.js 15.5 (App Router), React 19.2, TypeScript 5.9,
Tailwind CSS 4.1, Radix UI primitives, axios, socket.io-client, sonner,
framer-motion, next-themes, lucide-react, `@zxing` (QR scanning), `react-easy-crop`.

**Data and infrastructure** — MongoDB (primary), optional Upstash Redis (cache,
rate limits, locks), optional Supabase adapters (unused in the main path),
Cloudinary with local-disk fallback, Resend with SMTP fallback.

## 4. What is in good shape

- **Layering.** `routes → controllers → services/repositories → models` is
  consistent. Cursor pagination, batched aggregations and streaming CSV are
  implemented in repositories, not scattered through controllers.
- **Uploads.** Magic-byte validation, per-folder size limits, a decompression
  bomb guard, memory storage (nothing executes from disk) and an orphan sweeper.
- **Authorization.** Role checks are server-side (`requireAuth`,
  `requireEventManager`, `requireAdmin`, `requireSuperAdmin`); the frontend
  guard is explicitly not treated as a boundary.
- **Realtime.** A single documented Socket.IO protocol with role-scoped rooms,
  server-side validation and structured errors.
- **Email.** One service, Resend primary with SMTP fallback, templated.
- **Frontend data layer.** `lib/query.ts` provides cache, de-duplication and
  retry; `lib/snapshot.ts` paints last-known data while refreshing.

## 5. Release blockers

| # | Blocker | Evidence |
| --- | --- | --- |
| 1 | Long-lived JWT (7 days) kept in `localStorage`; no refresh tokens, no server-side session revocation beyond a global `tokenVersion` | `auth.controller.js:14-17`, 18 frontend files read `localStorage["token"]` |
| 2 | Passwords hashed with bcrypt (cost 10), not Argon2id | `auth.controller.js`, `scripts/create-admin.js`, `admin.js` |
| 3 | No MFA for administrators or organizers | no TOTP fields on `user.model.js` |
| 4 | Password-reset OTP has no attempt limit and is stored in clear text | `auth.controller.js:290-309` |
| 5 | Dependency advisories: backend 21 (3 critical, 15 high), frontend 14 (2 critical, 11 high) | `npm audit`, 2026-12-05 |
| 6 | No CI: nothing runs tests, type checks, builds or secret scanning on pull requests | no `.github` |
| 7 | The platform is not deployed on its production domain | `DEPLOYMENT.md` hand-off not executed |
| 8 | Database-backed tests cannot be run in the authoring environment | see §1 |

## 6. Code-quality findings

- **Duplicated token handling.** 18 frontend files read the JWT directly from
  `localStorage`; a single session module should own it.
- **Dual implementations.** `post.controller.js` and `community.controller.js`
  both serve posts; `logo`/`logoUrl` and `cover`/`coverUrl` are duplicated on
  organizations for backward compatibility; `participants` and `participantsKey`
  are stored side by side on conversations.
- **Unused or vestigial code.** `pollResponse.model.js` has no references
  (polls vote through the live activity path); `C_ACTIVITY_VOTE` is reserved and
  never wired; `certificate.model.js` is written by `completion.service.js` but
  has no route or page; `repositories/supabase/*` adapters are not selected by
  any flag.
- **Pre-existing test failures on `main`** (identical before and after the
  session's changes): `phase5` 6 failures (retry classification, polling
  patterns in messages), `phase12` 3, `part7-scale` 1, `part7-recovery` 2.
- **Rate limiting** can be switched off entirely with `RATE_LIMIT_DISABLED=1`;
  it must be impossible to set in production.
- **IPv6 key generator warning** in `organization-registration.routes.js`
  (`ERR_ERL_KEY_GEN_IPV6`).
- **Frontend has no security headers** (no CSP, HSTS or frame policy) and no
  `error.tsx` boundaries; only one `not-found.tsx`.
- **SEO is thin**: no `generateMetadata` on any page, no per-event structured
  data, no 410 handling.

## 7. Environment and tooling

- No `.env` files are committed; `.env.example` files exist for both apps.
- `backend/scripts`: `create-admin`, `seed-demo`, `preflight-production`,
  `scan-secrets`, `perf-guard`, `load-test`, `verify-restore`, sweepers,
  backfills and migrations.
- `render.yaml` describes the backend service; the frontend deploys on Vercel
  with no configuration file in the repository.
- 33 documents under `docs/` plus ~35 reports at the repository root. Several
  describe work that has since changed; this audit and the documents listed in
  `IMPLEMENTATION_ROADMAP.md` are the current reference.
