# SECURITY MODEL

EventHub is a modular monolith. This document states where the security
boundary is, which credentials exist and where they are allowed to live, and
the decisions we made deliberately — so that the next person to touch them
knows they were decisions rather than oversights.

Scope: Part 7 §8 (Supabase security audit), §9 (RLS decision), §11 (Redis
audit), §13 (cache privacy), §15 (cookie/token security).

---

## 1. The boundary

There is exactly one security boundary: **the EventHub API**.

```
browser ──► EventHub API ──► MongoDB        (event/business source of truth)
                         ──► Supabase       (relational/social target)
                         ──► Upstash Redis  (shared ephemeral infrastructure)
                         ──► Cloudinary/R2  (binary storage)
```

The browser talks to the API and to nothing else. It has no MongoDB
connection, no Supabase client, no Redis client, and no storage credentials.
Authorisation is decided once, in the API, where it is also tested.

This is the reason the rest of this document is short. Every rule below
follows from keeping that boundary intact.

---

## 2. Credentials

| Credential | Lives in | Reaches the browser? |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | `providers/supabase/` only | Never |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | `providers/redis/` only | Never |
| Cloudinary / R2 secrets | `providers`/`services/storage` | Never |
| Session JWT | HttpOnly cookie | Yes, as an opaque cookie — never readable by JS |

Rules, each enforced by a test in `tests/phase12.selftest.js`:

- The service-role key is **read in exactly one module**
  (`providers/supabase/`) and that module is the provider boundary.
- No credential is ever logged. Errors carry a message, never a URL, header
  or token.
- Provider errors are scrubbed before they are logged or returned: JWT-shaped
  blobs, Postgres DSNs (which carry the password) and supplied secrets are all
  redacted, while the host is left in place so the log stays diagnosable.
- No credential is ever part of a cache key, because keys get logged.

---

## 3. §9 — Row Level Security: the decision

**RLS is OFF, and it is off on every table.**

This is a deliberate decision, not an omission.

### Why

RLS is a database-level authorisation mechanism. It is the right tool when the
database is directly reachable by a client, because in that situation the
database is the only thing standing between a user and another user's rows.

In EventHub the database is **not** directly reachable by a client. The
service-role key is used server-side, and the service-role key **bypasses RLS
entirely**. So enabling RLS today would buy precisely nothing: the only caller
Supabase has is the API, and RLS would not constrain it.

What it would cost is real. Authorisation would then exist in two places — the
policy SQL and the tested API layer — and the two would disagree. That is the
classic failure mode: a policy that is subtly narrower or wider than the code,
nobody sure which one is authoritative, and a bug that only reproduces in
production. We already have one tested place where authorisation is decided,
and Part 7 §17 fuzzes it across seven roles. Duplicating it into SQL would
make the system less safe, not more.

### The condition under which RLS becomes mandatory

**If a browser ever talks to Supabase directly, RLS becomes mandatory on every
table that holds user data — before that path ships, not after.**

Concretely, RLS must be enabled the moment any of these becomes true:

- a Supabase client is constructed in `frontend/src`, or
- the anon key is shipped to the browser, or
- any request reaches Supabase without passing through the API.

At that point the anon key would be public and RLS would be the only thing
protecting rows, so every table needs `ENABLE ROW LEVEL SECURITY` **and** a
`CREATE POLICY` for each operation.

### No half-configured RLS

Half-configured RLS is worse than none:

- RLS enabled with **no policy** denies everything, so reads silently return
  empty. A migration "succeeds" having written nothing, and the failure looks
  like an application bug.
- RLS enabled on **some** tables gives a false sense of coverage. The
  unprotected table is the one nobody remembers.

So the rule is binary: **RLS is off everywhere, or on everywhere with a
policy for every operation on every table.** There is no intermediate state,
and `tests/phase12.selftest.js` asserts that no migration enables RLS without
also creating policies.

**Current state: off.** Verified by assertion in two directions — the migrations
do not enable it, and there is no browser→Supabase path. If either assertion
starts failing, the decision above has to be revisited rather than worked
around.

---

## 4. §11 — Redis

Upstash Redis is **shared, ephemeral infrastructure**. It is not a database.

Rules:

- **Nothing permanent lives here.** Redis holds caches, rate-limit windows,
  idempotency claims and locks. Every one of them has a TTL. A `SET` without
  an expiry is a bug — it is both a capacity leak and a privacy leak, because
  deleted data would survive in the cache.
- **No business data is reconstructed from Redis alone.** Redis going away
  degrades the product; it never breaks it. Rate limiting fails open, the
  cache falls back to memory, and idempotency refuses rather than duplicating.
- **Keys are built in exactly one place.** Controllers never construct a Redis
  key. `services/cache.service.js` owns the key builder, the namespace, the
  version and the privacy class, which is what makes the registry worth
  anything — a hand-built key bypasses all four.
- **Namespaced and versioned.** Every key is
  `{namespace}:{version}:cache:{domain}:{id}`. The namespace means a shared
  Upstash instance cannot collide with a neighbour; the version means bumping
  `CACHE_KEY_VERSION` invalidates the entire cache with one env change, which
  is what makes a key-shape migration safe.
- **Prefix isolation.** `event` and `event-counts` are separate domains, so
  invalidating one does not sweep the other.
- **Locks are owner-only.** A lock token is a random UUID, never derived from
  the lock name. Release is a Lua compare-and-delete, so a non-owner cannot
  release someone else's lock. Locks expire, so a holder that dies does not
  wedge the resource forever.
- **Raw Redis errors never reach a client.** The resilient provider swallows
  primary errors and falls back; no 5xx body carries a Redis string.

---

## 5. §13 — Cache privacy

Every cached value carries one of five classes, declared in `DOMAIN_PRIVACY`
in `services/cache.service.js`:

| Class | Meaning | SWR |
|---|---|---|
| `PUBLIC` | Any caller may see it | Allowed |
| `PRIVATE_USER` | Scoped to one user; the user id is **in the key** | Forbidden |
| `PRIVATE_ORGANIZATION` | Scoped to one org/community, for its members | Forbidden |
| `PRIVATE_EVENT` | Scoped to one event's non-public data | Forbidden |
| `PRIVATE_ADMIN` | Platform-operator data; must never reach a user | Forbidden |

Why five and not two: a binary public/private flag is enough to decide whether
stale-while-revalidate is safe, but not enough to answer the question that
matters during an incident — *whose data is in this key, and what is the blast
radius if it leaks?* A leaked `TRENDING` list is a bug. A leaked `FEED` is a
privacy breach. Collapsing them into one word loses exactly the distinction
the on-call engineer needs.

Rules:

- The identity is **part of the key**, never an argument. If it were an
  argument, two users would share one entry.
- Stale-while-revalidate is forbidden on all four private classes, because SWR
  serves a value written for an earlier request without re-checking who is
  asking.
- `privacy` is **derived** from `DOMAIN_PRIVACY`, never written by hand in
  `CACHE_REGISTRY`. Part 6 kept the two lists separately, which meant they
  could drift — and a domain that drifted out of the private list would
  silently become eligible for SWR. Drift is now an impossible state.
- The legacy `user` domain is retained even though no builder emits it,
  because keys written by older builds still exist in a live Redis and are
  still readable. Privacy rules have to cover the data that is out there, not
  just the data this build writes.

**Current classification.** `PRIVATE_EVENT` and `PRIVATE_ADMIN` are declared
but unused — no cached value holds event-private or operator-only data today.
They exist so that the day one is added it has an obvious home: an
unclassifiable new domain is then a decision, not an accident.

---

## 6. §15 — Tokens and CSRF

### The auth model, as it actually is

Authentication is **bearer-token**, not cookie-based. On a successful login the
API returns a signed JWT **in the response body**; the client stores it and
sends it on every request as:

```
Authorization: Bearer <jwt>
```

`middleware/auth.middleware.js` reads exactly that header. **The API sets no
cookies** — there is no `res.cookie` call anywhere in the codebase, and a test
in `tests/phase13.selftest.js` asserts both halves of that statement, so this
section cannot drift from the code again.

This matters because an earlier draft of this document described a
cookie-based model with `HttpOnly`/`Secure`/`SameSite` settings. That
description was wrong, and a security document describing a model the system
does not use is worse than no document: it sends the next reader looking for
controls that do not exist, and reassures them about protections they do not
have. The model is recorded here because §15 asks for it explicitly.

### CSRF does not apply — deliberately

**CSRF protection is not implemented, and it should not be.**

CSRF is an attack on *ambient authority*: the browser automatically attaches a
credential to a cross-site request, so an attacker's page can act as the
victim without ever learning the credential. That is a property of **cookies**.

A bearer token is not attached automatically. The client has to read it from
storage and set the header explicitly, which an attacker's origin cannot do
without reading the token first — and if they can read the token, they already
have it and CSRF is not the interesting attack any more.

Adding a CSRF-token scheme to a pure bearer-token API would therefore add a
second, separately-implemented mechanism defending against an attack that
cannot occur, plus a new way to get it wrong. §15's rule is that CSRF applies
*only where cookie authentication applies*; here it does not.

**This is conditional, not permanent.** If a session cookie is ever introduced
— for a server-rendered admin console, say — CSRF protection becomes mandatory
at the same moment, along with `SameSite` and the rest. The condition is
recorded so the decision is revisited rather than forgotten.

### Token handling

The session is split in two. The **access token** (15 minutes, `ACCESS_TOKEN_TTL`)
is a JWT the page keeps in memory only — never in `localStorage`, so it does not
survive a reload and cannot be read by script that runs later. The **refresh
token** (30 days, `REFRESH_TOKEN_TTL_DAYS`) is an opaque random value in an
HttpOnly cookie scoped to `/api/auth`; the server stores only its SHA-256 hash
and rotates it on every use. The mitigations are:

- **Short expiry.** `ACCESS_TOKEN_TTL` bounds the window in which a stolen
  access token is useful; the long-lived credential is not readable by script.
- **Rotation with reuse detection.** Presenting a refresh token that was
  already rotated (outside the `REFRESH_ROTATION_GRACE_MS` race window) revokes
  the whole token family and bumps `tokenVersion`, so a stolen refresh token
  cannot outlive its first use.
- **Per-device revocation.** Every access token names its session (`sid`);
  `logout`, `logout-all` and `DELETE /auth/sessions/:id` end sessions on the
  server, and both the HTTP and Socket.IO guards re-check the session.
- **CSRF.** The cookie is `SameSite=Lax` by default, and the routes that accept
  it require `X-Requested-With: XMLHttpRequest` plus an allow-listed `Origin`.
- **Never in a URL.** Tokens travel in a header, never in a query string, where
  they would land in access logs, `Referer` headers and browser history.
- **Never logged.** A login failure logs *that* it failed and why, never the
  credential or the token that was tried. Asserted in `tests/phase13.selftest.js`.
- **Server-side revocation.** Suspension is checked against the database on
  every authenticated request, so an existing token is not a bypass: suspending
  an account revokes its sessions immediately rather than at token expiry.

### Login

- The same `Invalid credentials` response is returned for an unknown address
  and a wrong password, so the endpoint cannot be used to enumerate accounts.
- Unverified and suspended accounts are rejected with distinct statuses.
- Repeated failures are rate-limited (§29).

### The second factor

TOTP (RFC 6238), six digits, 30-second steps, one step of drift either side.

- **A password is not a session.** On an account with MFA, `POST /auth/login`
  (and the Google exchange) answers with a five-minute challenge, not a token
  and not a refresh cookie. `POST /auth/mfa/login` spends the challenge and
  creates the session.
- **A challenge is a row, not a token.** `models/mfaChallenge.model.js` — five
  wrong guesses are counted against the challenge itself and it is deleted;
  a JWT could not be counted or revoked.
- **A code is single-use.** The accepted time step is claimed with one atomic
  update (`mfa.lastStep < step`), so parallel answers cannot both win, and a
  code seen over a shoulder cannot be replayed inside its window.
- **At rest.** The shared secret is sealed with AES-256-GCM under a key from
  the environment; the recovery codes are keyed digests. A database dump
  yields neither. Losing the key means every enrolled user sets MFA up again.
- **What it protects.** An enrolled account's privileged actions — the admin
  API, moderation, event deletion, every event-management route (the
  registration export included) and every live-session control — require a
  session that answered the second factor. `session.mfaVerifiedAt` decides;
  the `amr` claim in the access token is informational.
- **Enrolment is opt-in** until `MFA_REQUIRE_PRIVILEGED=1`. Enrolling ends
  every other session, because those were created under the old rules.
- **Break-glass.** An admin with a verified session can clear another user's
  second factor (audited, sessions ended, owner e-mailed). If the only admin
  is the locked-out one, `MFA_RESET_EMAIL=… node scripts/reset-mfa.js` does it
  from the server — which needs infrastructure access, not just a password.

### Throttling, by account as well as by address

The HTTP limiters count by address. That leaves two holes: an attacker who
rotates addresses gets a fresh budget for every guess against one account, and
a campus behind one NAT shares one budget, so one person guessing passwords
can lock out everyone else in the building. `services/account-throttle.service.js`
counts by account on the same sliding window:

- eight failed sign-ins per account per 15 minutes (`LOGIN_ACCOUNT_MAX_FAILURES`);
- five reset-code requests per account per hour (`RESET_ACCOUNT_MAX_REQUESTS`);
- the key is a SHA-256 of the address, and the counter runs for addresses that
  do not exist too, so the refusal is identical either way and cannot be used
  to find out who has an account;
- the count is taken before the password is verified, so a throttled account
  costs no Argon2 time — otherwise locking an account out would be a cheap way
  to burn the server's CPU;
- a correct password clears it.

Like the HTTP limiters it fails open if the backend is unreachable: a limiter
outage that blocks every sign-in is worse than a few minutes without this one.

### New-device alerts

Every other control here assumes the person holding the session is the
account's owner; a stolen password defeats all of them silently. The first
time a browser an account has not used before signs in, the owner's e-mail
address gets the device, the address, the time and a link to reset the
password. "New" means a new user-agent — a known browser on another network
is not reported (phones change networks constantly), unless
`SIGNIN_ALERT_ON_NEW_IP=true`. A new account's first sign-in is not reported,
and an account gets at most `SIGNIN_ALERT_MAX_PER_HOUR` alerts an hour. Only
the network of an address is stored (IPv4 /24, IPv6 /48), never the address.
The alert never blocks a sign-in.

### Headers, and what a page may run

The frontend sends a Content-Security-Policy enforced with a per-request
nonce. A page may run its own bundles and the inline scripts Next.js renders
(which carry the nonce) — nothing else. That is the point of the nonce: an
injected `<script>`, an `onerror=` attribute and a `javascript:` URL all lack
one, so none of them runs. Everything else is closed too: `object-src 'none'`,
`base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'self'`, and
connections only to the app itself and the API (HTTP and WebSocket), so a
script that did run has nowhere to send data.

A nonce can only be put on a script while the page is being rendered, so pages
are rendered per request rather than prerendered. That is the cost; the
alternative (`'unsafe-inline'`) would allow exactly the injection the policy
exists to stop. `CSP_MODE=report-only` sends the same policy without blocking
anything, `CSP_MODE=off` removes it, and `ALLOW_FRAMING=1` allows embedding
for a preview shown inside another page.

The API origin answers with `default-src 'none'`. It serves data, never a
page; if anything ever makes a browser render a document there, that document
can load nothing.

### Metadata in uploads

Every image is stripped of its metadata before it reaches a storage provider:
EXIF (place, time, device, owner), XMP, comments, and anything appended after
the end of the image. The removal is structural — the compressed pixels are
copied through untouched, so the picture is not re-encoded. A file whose
structure cannot be walked end to end is refused, because a file we cannot
read is a file we cannot vouch for.

### Who may touch what

Authorization is four questions, asked in this order, and each one is
answered by the server from its own data:

1. **Is there a session?** `requireAuth` verifies the access token, then
   checks that the session it was minted for is still alive and that the
   account is neither banned nor suspended. The role inside the token is a
   hint for the interface; it decides nothing.
2. **Is it an administrator?** `requireAdmin` re-reads the account. The
   permanent super admin passes without the role; `requireSuperAdmin` admits
   nobody else.
3. **May this user manage this event?** `requireEventManager` resolves the
   event id from the path (or the body, on the two routes that have no event
   in the path) and asks `event-permissions.service.canManageEvent`: the
   user who owns the event, a platform admin, or an active OWNER / ADMIN /
   EVENT_MANAGER of the organization that owns it. An explicit membership row
   wins over the legacy `managers[]` array, so a revoked manager stays
   revoked. An owner who has switched MFA on manages events only from a
   session that answered the second factor.
4. **Does the record belong to that event?** A ticket, an activity or a
   question is reached through its own id, so the middleware cannot see the
   event. Those controllers load the record, then ask the same question again
   (`ticket.controller.managedEventOrRespond`,
   `activity.controller.loadActivityOr404` and friends). A route that adds a
   new way in has to do the same.

`tests/authorization.selftest.js` holds this in place without a database: it
reads every router for the guards in front of each endpoint, checks three
reviewed lists (what is public, what is event-scoped, what is admin) for exact
equality, and drives the guards and the three controllers above over real HTTP
against an in-memory store built from the real schemas. It is part of
`npm run test:ci`, so it runs on every pull request.

The cron endpoints are the exception to "a session": they are called by a
scheduler, not a browser, and `CRON_SECRET` is their credential. It is required
in production; a server without one answers 503 and says so.

### What is never logged

Passwords, OTPs, TOTP secrets, recovery codes, challenge tokens, tokens and
reset links.
## 7. Error handling

No infrastructure detail reaches a user. A user sees a stable error code and a
safe message — never a provider name, a quota, a stack trace, or a database
error. Provider failures are logged server-side, scrubbed, with enough detail
to debug and without the credentials.
