# EventHub — Architecture

Current as of `8792ef0`. Describes what exists today; planned changes live in
`IMPLEMENTATION_ROADMAP.md`.

## 1. System shape

```
Browser (Next.js 15 App Router, React 19, Tailwind 4)
   │  axios (JSON, blobs)            socket.io-client (websocket)
   │  Authorization: Bearer <JWT>    handshake auth token
   ▼                                 ▼
Backend (Express 5, single Node process on Render)
   ├─ middleware: request-context → cors → helmet → compression → json
   │              → rate limits → IP restriction → auth → idempotency → enforcement
   ├─ 26 routers / 305 endpoints
   ├─ 25 controllers        (HTTP shape, validation, authorization)
   ├─ 38 services           (domain logic, email, realtime, moderation, media)
   ├─ repositories          (cursor pagination, batching, caching, streaming)
   └─ Mongoose models (47)  ──►  MongoDB
   │
   ├─ Socket.IO server (live events, direct messages)
   ├─ in-process schedulers (reminders, enforcement expiry, weekly digest)
   └─ providers: Cloudinary (media) · Resend → SMTP (email) · Upstash Redis (optional)
```

The frontend calls the API cross-origin (`eventhub.aynam.in` → `api.eventhub.aynam.in`),
which is same-site. When `BACKEND_PROXY_URL` is set, Next.js rewrites `/api/*`
to the backend so the browser talks to one origin.

## 2. Backend

**Request pipeline** (`server.js`): trust proxy → CORS allowlist (expanded from
`FRONTEND_URL`, each origin paired with its `www.` form) → Helmet (CSP off, it is
an API) → request context (request id) → compression (skipped for `/uploads`) →
JSON body 1 MB / urlencoded 2 MB → routers. Rate limiters are attached per
route family in `config/rate-limits.js`. Errors are normalised by
`utils/app-error.js`.

**Authorization** (`middleware/auth.middleware.js`): `requireAuth` verifies the
JWT and re-reads the user to check suspension, ban and `tokenVersion`;
`requireAdmin`, `requireSuperAdmin` (e-mail allowlist via
`services/ownership.service.js`), `requireEventManager` (loads the event and
sets `req.managedEvent`) and `optionalUser`. `event-permissions.service.js` and
`organization-permissions.service.js` answer ownership questions.

**Data access**: `repositories/` hold the query shapes that matter for
performance — `cursor.js` (opaque cursors, limit clamping), `event`,
`organization`, `post`, `message`, `notification`, `community`,
`registration`. `iterateByEvent` streams registrations in batches of 200 for the
CSV export.

**Domain modules** (selected services): `realtime.service.js` (live engine),
`dm-realtime.service.js` (direct messages), `ticket.service.js`,
`moderation.service.js`, `enforcement.service.js`, `abuse.service.js`,
`media.service.js` + `storage.provider.js`, `email.service.js` +
`emailTemplates.js`, `communication.service.js`, `outbox.service.js`,
`reminder.service.js`, `weekly-digest.service.js`, `result.service.js`,
`completion.service.js`, `achievement.service.js`, `cache.service.js`,
`observability.service.js`, `metrics.service.js`.

**Background work** runs as timers inside the API process
(`reminder`, `enforcement-expiry`, `weekly-digest`, realtime sweep). There is no
external queue; slow work in a request is avoided where it was found, but there
is no retry/dead-letter mechanism.

## 3. Frontend

- `src/app/(app)` — authenticated participant routes (feed, events,
  organizations, communities, messages, notifications, search, profile,
  settings, stories, quiz).
- `src/app/admin` — organizer studio and platform administration.
- `src/app/events/[slug]/live/display` — projector view; `src/app/rsvp`,
  `oauth-callback`, `onboarding`, `login`, `signup`, `verify-*` — public flows.
- `src/components` — 117 files: `ui/` (15 Radix-based primitives), `feed/`,
  `messages/`, `profile/`, `stories/`, `live/`, `shell/`, `search/`, `admin/`.
- `src/lib/query.ts` — `useQuery`, `useInfiniteQuery`, `useMutation`,
  `usePolling`, request de-duplication, retry and a query cache.
- `src/lib/snapshot.ts` — last-payload paint for dashboards.
- `src/context/ThemeContext.tsx` — light/dark with system preference.
- Styling: Tailwind 4 with 109 CSS variables in `globals.css`; class-based dark
  mode.

State is local to pages plus the query cache; there is no global store.

## 4. Data model

47 Mongoose models. The load-bearing ones:

| Area | Models |
| --- | --- |
| Identity | `user` (roles, privacy, `tokenVersion`, reset fields), `auditLog`, `ipRestriction` |
| Events | `event` (form, `requiredProfileFields`, `ticketSettings`, live settings), `eventInterest`, `eventResult`, `activity`, `question`, `participantSession` |
| Registration | `registrationForm`, `registrationResponse` (answers, status, rsvp, source), `ticket` (token, QR, status, check-in, entry logs) |
| Social | `post`, `comment`, `reaction`, `save`, `post-impression`, `story`, `follow`, `block` |
| Organizations | `organization`, `organizationMembership`, `orgFollow`, `organizationRegistrationRequest`, `community`, `communityMember`, `communityClaim` |
| Messaging | `conversation` (direct/team, `participantsKey`), `message` |
| Live | `quiz`, `quizParticipation`, `liveAnswer`, `liveMessage`, `qaQuestion` |
| Trust and safety | `contentReport`, `report`, `moderationCase`, `moderationAuditLog`, `enforcementAction` |
| Platform | `notification`, `communication`, `communicationDelivery`, `mediaAsset`, `outbox`, `userAchievement`, `certificate` |

Referential integrity is enforced in application code; MongoDB has no foreign
keys. Deletion is hard delete except for soft-delete flags on a few models
(`event.archived`, post archive).

## 5. Realtime

One Socket.IO server; `config/socket-protocol.js` is the single list of client,
organizer and server events. Rooms are `event:<id>` (participants and
organizers, role-scoped state) and `dm:<conversationId>`. The server validates
every inbound event, persists results (answers, Q&A, chat, participant
sessions) and broadcasts derived state. Direct messages emit message, typing,
read, delivered, deleted and presence events.

There is no Redis adapter: the realtime layer is correct for one instance only.

## 6. Caching

- `services/cache.service.js` with an in-memory or Upstash Redis backend;
  public event and organization reads are cached and invalidated on write.
- Private data is never put in the shared cache.
- HTTP: public GET prefixes get a short `Cache-Control`; the CSV export is
  `private, no-store`.

## 7. Integrations

| Service | Use | Failure behaviour |
| --- | --- | --- |
| MongoDB | primary store | process exits after repeated connection failure |
| Cloudinary | images | falls back to local disk under `uploads/` |
| Resend | email | falls back to SMTP (Gmail) |
| Google OAuth | sign-in | route returns 503 when credentials are absent |
| Upstash Redis | cache, rate limits, locks | in-memory fallback |
| qrcode | ticket QR images | generated in-process |
| Google Maps | event map embed | optional key; page degrades |

## 8. Decisions worth keeping

- **MongoDB stays.** The data is document-shaped (event forms, answers, live
  state), the code is built on Mongoose, and a migration would be a rewrite.
  Search will use MongoDB text indexes rather than a new engine.
- **Next.js + Tailwind + Radix stay.** The design system is token-driven; no
  second UI framework is needed.
- **Single deployable API process** stays for now; horizontal scaling needs the
  Socket.IO Redis adapter and an external job queue (roadmap F).
