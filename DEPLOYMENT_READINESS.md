# EventHub — Deployment Readiness

Date: 2026-12-05 · Base `8792ef0`. "Ready" means the platform can be deployed,
observed and rolled back safely — not that it is already live.

## 1. Current state

| Item | State |
| --- | --- |
| Production domain | `eventhub.aynam.in` (Vercel) and `api.eventhub.aynam.in` (Render) are **not live**; the hand-off in `DEPLOYMENT.md` has not been run |
| Backend manifest | `render.yaml` present (plan `starter`), sets `FRONTEND_URL` and `GOOGLE_CALLBACK_URL` |
| Frontend config | no `vercel.json`; all configuration is environment variables |
| CI/CD | **none** — no `.github` workflows |
| Database | MongoDB; migrations are JavaScript scripts run by hand (`backend/migrations`, `backend/scripts`) |
| Backups | strategy documented in `docs/BACKUP-STRATEGY.md`; restore verification script `scripts/verify-restore.js` exists but has not been run here |
| Monitoring | `/api/health` returns status, uptime and database state; no error monitoring, no alerting |

## 2. Environments

| Environment | Frontend | Backend | Database | Purpose |
| --- | --- | --- | --- | --- |
| Local | `npm run dev` :3000 | `npm run dev` :5000 | local MongoDB or Atlas | development |
| Staging | Vercel preview/branch | Render preview or second service | separate cluster | pre-release verification — **to create (H1)** |
| Production | Vercel production | Render `starter` | dedicated cluster | live |

Staging does not exist yet. It is the first deployment task, because every
database-backed test and the load profile need a safe target.

## 3. Required configuration

### Backend (Render)

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV=production` | yes | enables secure cookies, strict CORS warnings |
| `MONGO_URI` | yes | |
| `JWT_SECRET` | yes | server refuses to boot without it; ≥ 32 random bytes |
| `FRONTEND_URL` | yes | `https://eventhub.aynam.in`; CORS and e-mail links |
| `GOOGLE_CALLBACK_URL` | optional | `https://api.eventhub.aynam.in/api/auth/google/callback` |
| `SUPER_ADMIN_EMAIL` | yes | owner account |
| `CACHE_PROVIDER`, `RATE_LIMIT_PROVIDER` | recommended | `redis` with `UPSTASH_REDIS_REST_URL` / `_TOKEN` |
| `CLOUDINARY_*` | recommended | otherwise uploads fall back to local disk, which does not survive restarts |
| `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS` | recommended | SMTP fallback otherwise |
| `TRUST_PROXY` | yes if proxied | `2` behind Cloudflare |
| `SYNC_ENABLED=false` | yes | disables background sync jobs that are not needed |

### Frontend (Vercel, build time)

| Variable | Required | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_API_URL` | yes | `https://api.eventhub.aynam.in` (no trailing slash, no `/api`) |
| `NEXT_PUBLIC_SITE_URL` | yes | `https://eventhub.aynam.in` |
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | optional | map embed |
| `NEXT_PUBLIC_ENABLE_FUNNEL` | optional | analytics funnel |

Never put a secret in a `NEXT_PUBLIC_*` variable: it is baked into the browser bundle.

## 4. Release gates

| Gate | Command | Status on `main` |
| --- | --- | --- |
| Secret scan | `cd backend && npm run scan-secrets` | clean |
| Static selftests | `node tests/*.selftest.js` (no database) | pass, except the four suites that already fail on `main` |
| Database-backed suites | `npm run test:all` | **not run here** (no MongoDB binary) |
| Frontend types | `npx tsc --noEmit` | clean |
| Frontend parse gate | `npm run check:syntax` | 223 files clean |
| Frontend tests | 4 runners | 96 checks pass |
| Frontend build | `npm run build` | 43/43 pages |
| Dependency audit | `npm audit` | 21 backend / 14 frontend advisories — **must be triaged (B1)** |

## 5. Database changes

- Migrations are additive and idempotent where possible; none is run
  automatically at boot.
- Rule for this cycle: every migration must be backward compatible with the
  previous release, must be run before the new code is deployed, and must have
  a documented reverse step. Destructive changes are split into a later release.
- Backups: take a snapshot before every migration; verify the restore on
  staging (H4).

## 6. Rollback

1. Keep the previous Render deploy and Vercel deployment addressable.
2. Roll the frontend back first (static, instant).
3. Roll the backend back only if it is compatible with the data written by the
   new release; otherwise roll the code back and run the reverse migration.
4. Verify with `/api/health` and a smoke login.

## 7. Health and observability

- Public: `GET /api/health` → `{ status, service, timestamp, uptimeSec, db }`.
  It exposes no secrets and no internal addresses.
- Missing and planned: readiness and liveness endpoints, dependency checks
  (Redis, storage, e-mail), structured logs, error monitoring, alert thresholds
  (F4).

## 8. Blockers before production

| # | Blocker | Owner |
| --- | --- | --- |
| 1 | Critical security items SEC-01 … SEC-05, SEC-09 … SEC-11 | engineering (Stage B) |
| 2 | CI pipeline | engineering (B8) |
| 3 | Staging environment | ops (H1) |
| 4 | Database-backed tests green in CI | engineering (G1) |
| 5 | Backup restore verified | ops (H4) |
| 6 | DNS, TLS and environment variables for the production domain | owner (H2) |
| 7 | MFA enrolment for the super admin | owner (B5) |
