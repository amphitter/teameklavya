#!/usr/bin/env node
/**
 * WHO MAY TOUCH WHAT — object-level authorization, without a database.
 *
 *   node tests/authorization.selftest.js
 *
 * SEC-17. Every route that takes an id has to answer one question on every
 * request: may THIS user touch THAT record? Nothing in the test suite
 * answered it. The existing security suites check the perimeter (is there a
 * token? is it an admin?) and the fuzzing suite needs a real MongoDB, so a
 * change that quietly widened a query — `findById(id)` where it used to be
 * `findOne({ _id: id, participants: me })`, a guard dropped from a route, an
 * event id read from the body while the controller acts on a different one —
 * passed every gate.
 *
 * Two halves:
 *
 *   THE MAP — every endpoint the server mounts, and the guards in front of it,
 *   read from the routers themselves. Three lists are reviewed by hand and
 *   checked exactly: what may be reached without signing in, what is
 *   event-scoped management (and must therefore carry requireEventManager),
 *   and what lives under /api/admin (and must carry an admin gate). A new
 *   endpoint, or a guard that disappears, fails until it is looked at.
 *
 *   THE GATES — the guards and the controllers that do their own ownership
 *   checks, exercised through real HTTP against an in-memory store built from
 *   the real schemas (tests/helpers/memory-model.js). The owner gets through;
 *   a stranger, an organization member, a revoked manager and a token that
 *   merely claims to be an admin do not — and, as important, nothing changes
 *   when they are refused: no e-mail is sent, no ticket is checked in, no
 *   answer is written.
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "authorization-selftest-secret-placeholder";
process.env.SUPER_ADMIN_EMAIL = "super@example.com";
process.env.RATE_LIMIT_DISABLED = "1";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.CRON_SECRET;

/* ── the map: run as a child process, because it loads the routers with the
      controllers stubbed out and must not share a module cache with the gates ─ */
if (process.argv.includes("--inventory")) {
  const Module = require("module");
  const fs = require("fs");
  const path = require("path");
  const ROOT = path.resolve(__dirname, "..");
  const tag = (fn, label) => {
    Object.defineProperty(fn, "__guard", { value: label, configurable: true });
    return fn;
  };
  const stub = (label) =>
    new Proxy({}, { get: (_t, prop) => (typeof prop === "symbol" ? undefined : tag(function stub() {}, `${label}.${String(prop)}`)) });
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const from = (parent && parent.filename) || "";
    if (from.startsWith(path.join(ROOT, "routes"))) {
      const controller = /controllers\/([\w-]+)\.controller/.exec(request);
      if (controller) {
        return new Proxy({}, {
          get: (_t, prop) => (typeof prop === "symbol" ? undefined : tag(function handler() {}, `controller.${controller[1]}.${String(prop)}`)),
        });
      }
      if (/services\/media\.service/.test(request)) {
        const base = stub(request);
        return new Proxy({}, { get: (_t, prop) => (prop === "MAX_FILE_BYTES" ? 5 * 1024 * 1024 : base[prop]) });
      }
      if (/services\/(reminder|weekly-digest|moderation)\.service/.test(request)) return stub(request);
      if (/^\.\.\/repositories/.test(request)) return stub("repositories");
      // Factories: tag what they return, or every closure looks anonymous.
      if (request === "../middleware/action-guard") {
        const real = originalLoad.call(this, request, parent, isMain);
        return { ...real, actionGuard: (name) => tag(real.actionGuard(name), `actionGuard(${name})`) };
      }
      if (request === "../middleware/enforcement.middleware") {
        const real = originalLoad.call(this, request, parent, isMain);
        return { ...real, requireFeature: (name) => tag(real.requireFeature(name), `requireFeature(${name})`) };
      }
      if (request === "express-rate-limit") {
        const real = originalLoad.call(this, request, parent, isMain);
        const wrapped = (...args) => tag(real(...args), "rateLimit()");
        Object.assign(wrapped, real);
        return wrapped;
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const registry = new Map();
  const register = (prefix, mod) => {
    for (const [name, value] of Object.entries(mod)) if (typeof value === "function") registry.set(value, `${prefix}.${name}`);
  };
  register("auth", require(path.join(ROOT, "middleware/auth.middleware")));
  register("actionGuard", require(path.join(ROOT, "middleware/action-guard")));
  register("enforcement", require(path.join(ROOT, "middleware/enforcement.middleware")));
  register("idempotency", require(path.join(ROOT, "middleware/idempotency")));
  register("ipRestriction", require(path.join(ROOT, "middleware/ip-restriction.middleware")));
  register("privileged", require(path.join(ROOT, "services/privileged-access.service")));
  const { limiters } = require(path.join(ROOT, "config/rate-limits"));
  for (const [name, value] of Object.entries(limiters)) if (typeof value === "function") registry.set(value, `limiters.${name}`);
  const { requireSameOrigin } = require(path.join(ROOT, "utils/cookies"));
  registry.set(requireSameOrigin, "cookies.requireSameOrigin");
  const labelOf = (fn) => fn.__guard || registry.get(fn) || (fn.name ? `fn:${fn.name}` : "fn:anonymous");

  const serverSource = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const mounts = [...serverSource.matchAll(/app\.use\(\s*['"]([^'"]+)['"]\s*,\s*require\(\s*['"]\.\/routes\/([^'"]+)['"]\s*\)/g)].map((match) => ({
    prefix: match[1],
    file: match[2],
  }));

  const endpoints = [];
  for (const mount of mounts) {
    const router = require(path.join(ROOT, "routes", mount.file));
    const routerLevel = [];
    for (const layer of router.stack) {
      if (layer.route) {
        const guards = [...routerLevel];
        for (const step of layer.route.stack) {
          if (Array.isArray(step.handle)) guards.push(...step.handle.map(labelOf));
          else guards.push(labelOf(step.handle));
        }
        for (const method of Object.keys(layer.route.methods)) {
          endpoints.push({
            method: method.toUpperCase(),
            path: (mount.prefix + layer.route.path).replace(/\/+$/, "") || "/",
            guards,
            file: mount.file,
          });
        }
      } else if (typeof layer.handle === "function" && layer.handle.length === 3) {
        routerLevel.push(labelOf(layer.handle));
      }
    }
  }
  process.stdout.write(`@@INVENTORY@@${JSON.stringify({ mounts, endpoints })}@@END@@\n`);
  process.exit(0);
}

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const express = require("express");
const request = require("supertest");
const { installMemoryModels } = require("./helpers/memory-model");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${error && error.message ? error.message : error}`);
    const frame = String((error && error.stack) || "").split("\n").find((line) => line.includes("selftest.js") && !line.includes("async function test"));
    if (frame) console.log(`     ${frame.trim()}`);
  }
}

/* ════════════════════════════════════════════════════════════════════════
   THE MAP
   ════════════════════════════════════════════════════════════════════════ */

/** Endpoints a request may reach without signing in. Reviewed, not derived. */
const PUBLIC_ENDPOINTS = [
  // Signing in, and everything that has to work before there is a session.
  "POST /api/auth/signup",
  "POST /api/auth/login",
  "POST /api/auth/mfa/login",
  "POST /api/auth/resend-verification",
  "POST /api/auth/password/forgot",
  "POST /api/auth/password/verify-otp",
  "POST /api/auth/password/reset",
  "POST /api/auth/refresh",
  "POST /api/auth/logout",
  "GET /api/auth/verify-email",
  "GET /api/auth/username-availability",
  "GET /api/auth/google",
  "GET /api/auth/google/callback",
  "POST /api/auth/google/exchange",
  "GET /api/auth/google/fail",
  // Schedulers. The two POSTs are refused in production unless CRON_SECRET is
  // set and presented — see the gates, "the cron endpoints".
  "POST /api/cron/reminders",
  "POST /api/cron/weekly-digest",
  "GET /api/cron/health",
  // Public pages: the same data the marketing site shows.
  "GET /api/home",
  "GET /api/search",
  "GET /api/events",
  "GET /api/events/meta/categories",
  "GET /api/events/trending",
  "GET /api/events/slug/:slug",
  "GET /api/events/:id/ics",
  "GET /api/events/:id/participants",
  "GET /api/events/:id/interest",
  "GET /api/events/rsvp/verify/:token",
  "GET /api/organizations",
  "GET /api/organizations/categories",
  "GET /api/organizations/:slug",
  "GET /api/organizations/:slug/children",
  "GET /api/organizations/:slug/events",
  "GET /api/organizations/:slug/posts",
  "GET /api/organizations/:slug/communities",
  "GET /api/communities",
  "GET /api/communities/:slug",
  "GET /api/communities/:slug/members",
  "GET /api/communities/:slug/events",
  "GET /api/users/:id/profile",
  "GET /api/users/:id/posts",
  "GET /api/users/:id/events",
  "GET /api/users/:id/media",
  "GET /api/users/:id/achievements",
  "GET /api/posts/feed",
  "GET /api/posts/trending",
  "GET /api/posts/topics",
  "GET /api/posts/topics/:topic",
  "GET /api/posts/event/:eventId",
  "GET /api/posts/:id",
  "GET /api/posts/:id/comments",
  "GET /api/posts/:id/comments/:commentId/replies",
  "GET /api/stories",
  "GET /api/stories/categories",
  "GET /api/stories/category/:key",
  "GET /api/stories/users/:id",
  "GET /api/stories/:id",
  "GET /api/quizzes/event/:eventId",
  "GET /api/quizzes/:id",
  "GET /api/quizzes/:id/leaderboard",
  "GET /api/follow/:userId/status",
  "GET /api/follow/:userId/followers",
  "GET /api/follow/:userId/following",
  // Public form and counts — no personal data.
  "GET /api/registration/form/:eventId",
  "GET /api/registration/responses/:eventId/count",
  "POST /api/registration/responses/counts/batch",
  // Product analytics, attributed to a session when there is one.
  "POST /api/analytics/funnel",
];

/** Endpoints that act on one event's data and must check that the caller manages it. */
const EVENT_MANAGED_ENDPOINTS = [
  "GET /api/events/:id",
  "PUT /api/events/:id",
  "PATCH /api/events/:id/archive",
  "GET /api/events/:id/stats",
  "GET /api/events/:id/rsvp-analytics",
  "PATCH /api/events/:id/ticket-settings",
  "GET /api/events/:id/communications",
  "POST /api/events/:id/communications",
  "GET /api/events/:id/communications/:communicationId/deliveries",
  "POST /api/events/rsvp/send-with-verification",
  "POST /api/events/send-rsvp",
  "GET /api/registration/responses/:eventId",
  "GET /api/registration/responses/:eventId/export",
  "GET /api/registration/responses/:eventId/export/columns",
  "GET /api/registration/responses/:id/stats",
  "POST /api/tickets/bulk-generate",
  "GET /api/tickets/pending/:eventId",
  "GET /api/tickets/event/:eventId/stats",
  "GET /api/tickets/event/:eventId/recent-scans",
  "GET /api/tickets/event/:eventId/scanned-tickets",
  "POST /api/upload/event/:eventId",
  "POST /api/upload/event/:eventId/logo",
  "DELETE /api/upload/event/:eventId/logo",
];

const AUTH_GUARDS = new Set(["auth.requireAuth", "auth.requireAdmin", "auth.requireSuperAdmin", "auth.requireEventManager"]);
const ADMIN_GUARDS = new Set(["auth.requireAdmin", "auth.requireSuperAdmin"]);

function loadInventory() {
  const result = spawnSync(process.execPath, [__filename, "--inventory"], { encoding: "utf8", timeout: 120000 });
  const match = /@@INVENTORY@@([\s\S]*?)@@END@@/.exec(result.stdout || "");
  if (!match) throw new Error(`could not read the route inventory:\n${(result.stderr || result.stdout || "").slice(-2000)}`);
  return JSON.parse(match[1]);
}

function setDifference(actual, expected) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return {
    unexpected: actual.filter((item) => !expectedSet.has(item)),
    missing: expected.filter((item) => !actualSet.has(item)),
  };
}

const describe = (items) => items.map((item) => `      ${item}`).join("\n");

/* ════════════════════════════════════════════════════════════════════════
   THE GATES — an in-memory world
   ════════════════════════════════════════════════════════════════════════ */

const outbox = [];
const cronCalls = [];
const sessions = new Map();
const cacheStore = new Map();
const db = installMemoryModels({
  // Policy. These decide who may do what; a stubbed copy would prove nothing.
  realServices: ["ownership", "organization-permissions", "event-permissions", "privileged-access", "quizValidation"],
  serviceStubs: {
    "email.service": { send: async (message) => { outbox.push(message); return { success: true }; } },
    "session.service": {
      isSessionActive: async (sid) => Boolean(sessions.get(String(sid))?.active),
      sessionAuthState: async (sid) => {
        const session = sessions.get(String(sid));
        return { active: Boolean(session?.active), mfaVerified: Boolean(session?.mfaVerified) };
      },
    },
    // getOrSet must run the loader on a miss, or a repository reads `undefined`
    // for a count and concludes "no registrations".
    "cache.service": {
      cache: {
        getOrSet: async (key, loader) => {
          if (cacheStore.has(key)) return cacheStore.get(key);
          const value = await loader();
          cacheStore.set(key, value);
          return value;
        },
        peek: async (key) => cacheStore.get(key),
        invalidate: async (key) => { cacheStore.delete(key); },
        invalidatePrefix: async (prefix) => { for (const key of [...cacheStore.keys()]) if (key.startsWith(prefix)) cacheStore.delete(key); },
        stats: () => ({ size: cacheStore.size }),
        flush: async () => cacheStore.clear(),
      },
      keys: new Proxy({}, { get: (_t, name) => (id) => `cache:${String(name)}:${id ?? ""}` }),
      TTL: new Proxy({}, { get: () => 30 }),
    },
    "reminder.service": { reminderTick: async () => { cronCalls.push("reminders"); } },
    "weekly-digest.service": { generateWeeklyDigest: async () => { cronCalls.push("weekly-digest"); return 3; } },
  },
});

const { signAccessToken } = require("../utils/tokens");
const auth = require("../middleware/auth.middleware");
const ticketRoutes = require("../routes/ticket.routes");
const activityRoutes = require("../routes/activity.routes");
const registrationRoutes = require("../routes/registration.routes");
const cronRoutes = require("../routes/cron.routes");

const hex = (n) => n.toString(16).padStart(24, "0");
const U = {
  owner: hex(1),
  stranger: hex(2),
  admin: hex(3),
  orgOwner: hex(4),
  orgManager: hex(5),
  orgMember: hex(6),
  revoked: hex(7),
  attendee: hex(8),
  superAdmin: hex(9),
};
const E = { user: hex(11), org: hex(12), platform: hex(13), legacy: hex(14), club: hex(15) };
const O = { org: hex(21), parent: hex(22), club: hex(23) };
const T = { active: hex(31), pending: hex(32) };
const A = { quiz: hex(41) };
const Q = { first: hex(51) };
const R = { response: hex(61) };

const DAY = 24 * 60 * 60 * 1000;

function world() {
  for (const model of Object.values(db.models)) model.__reset();
  outbox.length = 0;
  cronCalls.length = 0;
  sessions.clear();
  cacheStore.clear();

  const user = (id, firstName, extra = {}) => ({ _id: id, firstName, lastName: "Test", email: `${firstName.toLowerCase()}@example.com`, role: "user", ...extra });
  db.models.User.__seed([
    user(U.owner, "Olive"),
    user(U.stranger, "Sam"),
    user(U.admin, "Ada", { role: "admin" }),
    user(U.orgOwner, "Otto"),
    user(U.orgManager, "Maya"),
    user(U.orgMember, "Moe"),
    user(U.revoked, "Rex"),
    user(U.attendee, "Ann", { email: "attendee@example.com" }),
    user(U.superAdmin, "Sue", { email: "super@example.com" }),
  ]);

  db.models.Organization.__seed([
    // Rex is still listed in the legacy managers array; his membership says REVOKED.
    { _id: O.org, name: "Organizers", createdBy: U.orgOwner, managers: [U.revoked, U.orgMember] },
    { _id: O.parent, name: "Parent institution", createdBy: U.orgOwner, managers: [] },
    { _id: O.club, name: "Club", createdBy: U.stranger, managers: [] },
  ]);
  db.models.OrganizationMembership.__seed([
    { organizationId: O.org, userId: U.orgManager, role: "EVENT_MANAGER", status: "ACTIVE" },
    { organizationId: O.org, userId: U.orgMember, role: "MEMBER", status: "ACTIVE" },
    { organizationId: O.org, userId: U.revoked, role: "OWNER", status: "REVOKED" },
    // The creator of an organization is its owner whatever a row says.
    { organizationId: O.org, userId: U.orgOwner, role: "MEMBER", status: "ACTIVE" },
  ]);

  const startDate = new Date(Date.now() - DAY);
  const endDate = new Date(Date.now() + DAY);
  db.models.Event.__seed([
    { _id: E.user, title: "Launch", organizerType: "USER", organizerId: U.owner, createdBy: U.owner, startDate, endDate, registrationForm: [{ label: "Dietary", type: "text" }] },
    { _id: E.org, title: "Org event", organizerType: "ORGANIZATION", organizerId: O.org, createdBy: U.orgOwner, startDate, endDate },
    { _id: E.platform, title: "Platform event", organizerType: "PLATFORM", organizerId: null, createdBy: null, startDate, endDate },
    // Before the ownership backfill: createdBy is the only owner there is.
    { _id: E.legacy, title: "Legacy event", createdBy: U.owner, startDate, endDate },
    { _id: E.club, title: "Club event", organizerType: "ORGANIZATION", organizerId: O.club, createdBy: U.stranger, parentInstitutionId: O.parent, startDate, endDate },
  ]);

  db.models.Ticket.__seed([
    { _id: T.active, eventId: E.user, userId: U.attendee, token: "tok-active", status: "active", qrCode: "data:image/png;base64,AAAA", checkedIn: false, entryLogs: [] },
    { _id: T.pending, eventId: E.user, userId: U.attendee, token: "tok-pending", status: "pending", qrCode: "data:image/png;base64,AAAA", checkedIn: false, entryLogs: [] },
  ]);
  db.models.Activity.__seed([{ _id: A.quiz, event: E.user, type: "QUIZ", title: "Warm-up", order: 0 }]);
  db.models.Question.__seed([
    { _id: Q.first, activity: A.quiz, type: "SINGLE_CHOICE", text: "2 + 2", options: ["3", "4"], correctAnswer: 1, points: 10, timeLimit: 30, order: 0 },
  ]);
  db.models.RegistrationResponse.__seed([
    { _id: R.response, eventId: E.user, userId: U.attendee, status: "confirmed", answers: [{ fieldLabel: "Dietary", value: "No peanuts" }], createdAt: new Date() },
  ]);
}

let sessionCounter = 1000;
function tokenFor(userId, { mfaVerified = true, active = true, role = "user" } = {}) {
  const sid = hex(sessionCounter++);
  sessions.set(sid, { active, mfaVerified });
  return signAccessToken({ _id: userId, role }, sid, { mfaVerified });
}

function appWith(base, router) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(base, router);
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    return res.status(error.status || error.statusCode || 500).json({ success: false, message: error.message, code: error.code });
  });
  return app;
}

function guardApp() {
  const app = express();
  app.use(express.json());
  app.get("/me", auth.requireAuth, (req, res) => res.json({ ok: true, user: req.user.id, mfaVerified: req.session.mfaVerified }));
  app.get("/admin", auth.requireAuth, auth.requireAdmin, (_req, res) => res.json({ ok: true }));
  app.get("/super", auth.requireAuth, auth.requireSuperAdmin, (_req, res) => res.json({ ok: true }));
  app.get("/events/:id", auth.requireAuth, auth.requireEventManager, (req, res) => res.json({ ok: true, event: String(req.managedEvent._id) }));
  app.post("/events", auth.requireAuth, auth.requireEventManager, (req, res) => res.json({ ok: true, event: String(req.managedEvent._id) }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ success: false, message: error.message }));
  return app;
}

const call = (app, method, url, { token, body } = {}) => {
  let req = request(app)[method](url);
  if (token) req = req.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) req = req.send(body);
  return req;
};
const ticket = (id) => db.models.Ticket.__all().find((doc) => String(doc._id) === String(id));
const activity = (id) => db.models.Activity.__all().find((doc) => String(doc._id) === String(id));
const question = (id) => db.models.Question.__all().find((doc) => String(doc._id) === String(id));

(async () => {
  /* ───────────────────────────── the map ───────────────────────────── */
  console.log("\n═══ The map: every endpoint and the guards in front of it ═══\n");
  const inventory = loadInventory();
  const key = (endpoint) => `${endpoint.method} ${endpoint.path}`;
  const byKey = new Map(inventory.endpoints.map((endpoint) => [key(endpoint), endpoint]));

  await test("every router file is mounted by the server", async () => {
    const files = fs.readdirSync(path.resolve(__dirname, "../routes")).filter((name) => name.endsWith(".routes.js")).sort();
    const mounted = [...new Set(inventory.mounts.map((mount) => `${mount.file}.js`))].sort();
    const { unexpected, missing } = setDifference(mounted, files);
    assert.deepStrictEqual({ unexpected, missing }, { unexpected: [], missing: [] }, "a router exists that the server never mounts");
  });

  await test("every endpoint under /api/admin carries an admin gate", async () => {
    const admin = inventory.endpoints.filter((endpoint) => endpoint.path.startsWith("/api/admin"));
    assert.ok(admin.length >= 30, `expected the admin surface, found ${admin.length} endpoints`);
    const open = admin.filter((endpoint) => !endpoint.guards.some((guard) => ADMIN_GUARDS.has(guard))).map(key);
    assert.deepStrictEqual(open, [], `admin endpoints without requireAdmin/requireSuperAdmin:\n${describe(open)}`);
  });

  await test("what can be reached without signing in is exactly the reviewed list", async () => {
    const open = inventory.endpoints.filter((endpoint) => !endpoint.guards.some((guard) => AUTH_GUARDS.has(guard))).map(key);
    const { unexpected, missing } = setDifference(open, PUBLIC_ENDPOINTS);
    assert.deepStrictEqual(
      { unexpected, missing },
      { unexpected: [], missing: [] },
      `endpoints reachable without a session that are not on the reviewed list:\n${describe(unexpected)}\n` +
        `reviewed entries that no longer exist:\n${describe(missing)}`,
    );
  });

  await test("event-scoped management endpoints all carry requireEventManager", async () => {
    const managed = inventory.endpoints.filter((endpoint) => endpoint.guards.includes("auth.requireEventManager")).map(key);
    const { unexpected, missing } = setDifference(managed, EVENT_MANAGED_ENDPOINTS);
    assert.deepStrictEqual(
      { unexpected, missing },
      { unexpected: [], missing: [] },
      `requireEventManager on an endpoint that is not on the reviewed list:\n${describe(unexpected)}\n` +
        `reviewed endpoints that lost requireEventManager:\n${describe(missing)}`,
    );
  });

  await test("participant data is never one guard away from a stranger", async () => {
    // The three endpoints that return every attendee's answers, and the ones
    // that return ticket holders by name.
    const sensitive = [
      "GET /api/registration/responses/:eventId",
      "GET /api/registration/responses/:eventId/export",
      "GET /api/registration/responses/:eventId/export/columns",
      "GET /api/tickets/event/:eventId/scanned-tickets",
      "GET /api/tickets/event/:eventId/recent-scans",
      "GET /api/tickets/pending/:eventId",
    ];
    for (const endpoint of sensitive) {
      const guards = byKey.get(endpoint)?.guards || [];
      assert.ok(guards.includes("auth.requireAuth"), `${endpoint}: no requireAuth`);
      assert.ok(guards.includes("auth.requireEventManager"), `${endpoint}: no requireEventManager`);
    }
  });

  await test("every guard that trusts req.user runs after requireAuth", async () => {
    const dependents = new Set([...ADMIN_GUARDS, "auth.requireEventManager", "privileged.requireMfaIfPrivileged", "fn:mfaGate"]);
    const wrong = [];
    for (const endpoint of inventory.endpoints) {
      const authIndex = endpoint.guards.indexOf("auth.requireAuth");
      endpoint.guards.forEach((guard, index) => {
        if (dependents.has(guard) && (authIndex === -1 || authIndex > index)) wrong.push(`${key(endpoint)} — ${guard} at ${index}, requireAuth at ${authIndex}`);
      });
    }
    assert.deepStrictEqual(wrong, [], `guards that read req.user before it is set:\n${describe(wrong)}`);
  });

  /* ──────────────────────────── the gates ──────────────────────────── */
  console.log("\n═══ The gates: requireAuth, requireAdmin, requireSuperAdmin ═══\n");
  const guards = guardApp();
  world();

  await test("no token — 401", async () => {
    assert.strictEqual((await call(guards, "get", "/me")).status, 401);
  });

  await test("a live session — through, with the session's MFA state attached", async () => {
    const res = await call(guards, "get", "/me", { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.user, U.owner);
    assert.strictEqual(res.body.mfaVerified, true);
  });

  await test("a token whose session was revoked — 401, not a pass", async () => {
    const res = await call(guards, "get", "/me", { token: tokenFor(U.owner, { active: false }) });
    assert.strictEqual(res.status, 401);
    assert.match(res.body.message, /revoked/i);
  });

  await test("a token for an account that no longer exists — 401", async () => {
    const res = await call(guards, "get", "/me", { token: tokenFor(hex(999)) });
    assert.strictEqual(res.status, 401);
  });

  await test("a banned account — 403, and says why", async () => {
    world();
    db.models.User.__seed([{ _id: U.owner, email: "olive@example.com", role: "user", bannedAt: new Date(), banReason: "spam" }]);
    const res = await call(guards, "get", "/me", { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.banned, true);
  });

  await test("a suspended account — 403", async () => {
    world();
    db.models.User.__seed([{ _id: U.owner, email: "olive@example.com", role: "user", suspendedAt: new Date(), suspensionReason: "review" }]);
    const res = await call(guards, "get", "/me", { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.suspended, true);
  });

  await test("requireAdmin: an ordinary user is refused; an admin is not", async () => {
    assert.strictEqual((await call(guards, "get", "/admin", { token: tokenFor(U.owner) })).status, 403);
    assert.strictEqual((await call(guards, "get", "/admin", { token: tokenFor(U.admin) })).status, 200);
  });

  await test("requireAdmin: a token that claims role=admin does not make one", async () => {
    // The role in the token is a hint for the UI. The database decides.
    const res = await call(guards, "get", "/admin", { token: tokenFor(U.owner, { role: "admin" }) });
    assert.strictEqual(res.status, 403);
  });

  await test("requireAdmin: the permanent super admin passes without the admin role", async () => {
    assert.strictEqual((await call(guards, "get", "/admin", { token: tokenFor(U.superAdmin) })).status, 200);
  });

  await test("requireSuperAdmin: a platform admin is not the super admin", async () => {
    assert.strictEqual((await call(guards, "get", "/super", { token: tokenFor(U.admin) })).status, 403);
    assert.strictEqual((await call(guards, "get", "/super", { token: tokenFor(U.superAdmin) })).status, 200);
  });

  console.log("\n═══ The gates: who may manage an event ═══\n");
  const manage = (eventId, userId, options) => call(guards, "get", `/events/${eventId}`, { token: tokenFor(userId, options) });

  await test("the user who owns the event", async () => {
    world();
    assert.strictEqual((await manage(E.user, U.owner)).status, 200);
  });

  await test("a platform admin", async () => {
    world();
    assert.strictEqual((await manage(E.user, U.admin)).status, 200);
  });

  await test("the owner of the organization that owns the event", async () => {
    world();
    assert.strictEqual((await manage(E.org, U.orgOwner)).status, 200);
  });

  await test("an active EVENT_MANAGER of that organization", async () => {
    world();
    assert.strictEqual((await manage(E.org, U.orgManager)).status, 200);
  });

  await test("a member of that organization is not its event manager", async () => {
    world();
    const res = await manage(E.org, U.orgMember);
    assert.strictEqual(res.status, 403);
    // …even though they are still in the legacy managers array.
    assert.ok(db.models.Organization.__all()[0].managers.map(String).includes(U.orgMember));
  });

  await test("a revoked manager is not resurrected by the legacy managers array", async () => {
    world();
    const res = await manage(E.org, U.revoked);
    assert.strictEqual(res.status, 403);
    assert.ok(db.models.Organization.__all()[0].managers.map(String).includes(U.revoked));
  });

  await test("a stranger", async () => {
    world();
    const res = await manage(E.user, U.stranger);
    assert.strictEqual(res.status, 403);
    assert.match(res.body.message, /can't manage this event/i);
  });

  await test("an event nobody owns: only an admin", async () => {
    world();
    assert.strictEqual((await manage(E.platform, U.owner)).status, 403);
    assert.strictEqual((await manage(E.platform, U.orgManager)).status, 403);
    assert.strictEqual((await manage(E.platform, U.admin)).status, 200);
  });

  await test("an event from before the ownership backfill still answers to createdBy", async () => {
    world();
    assert.strictEqual((await manage(E.legacy, U.owner)).status, 200);
    assert.strictEqual((await manage(E.legacy, U.stranger)).status, 403);
  });

  await test("the parent institution manages a club's proposed event; the club's own owner manages only that", async () => {
    world();
    assert.strictEqual((await manage(E.club, U.orgOwner)).status, 200, "parent institution owner");
    assert.strictEqual((await manage(E.club, U.stranger)).status, 200, "the club's creator");
    assert.strictEqual((await manage(E.club, U.orgManager)).status, 403, "a manager of another organization");
  });

  await test("an event that does not exist — 404; an id that is not one — 400", async () => {
    world();
    assert.strictEqual((await manage(hex(999), U.owner)).status, 404);
    assert.strictEqual((await manage("not-an-id", U.owner)).status, 400);
  });

  await test("with no id in the path, the event id is taken from the body", async () => {
    world();
    const refused = await call(guards, "post", "/events", { token: tokenFor(U.stranger), body: { eventId: E.user } });
    assert.strictEqual(refused.status, 403);
    const allowed = await call(guards, "post", "/events", { token: tokenFor(U.owner), body: { eventId: E.user } });
    assert.strictEqual(allowed.status, 200);
    assert.strictEqual(allowed.body.event, E.user);
    const missing = await call(guards, "post", "/events", { token: tokenFor(U.owner), body: {} });
    assert.strictEqual(missing.status, 400);
  });

  await test("an owner who has switched MFA on manages events only from a verified session", async () => {
    world();
    db.models.User.__seed([{ _id: U.owner, email: "olive@example.com", role: "user", mfa: { enabled: true } }]);
    const unverified = await manage(E.user, U.owner, { mfaVerified: false });
    assert.strictEqual(unverified.status, 403);
    assert.strictEqual(unverified.body.error.code, "MFA_REQUIRED");
    assert.strictEqual(unverified.body.mfaEnrolled, true);
    assert.strictEqual((await manage(E.user, U.owner, { mfaVerified: true })).status, 200);
  });

  console.log("\n═══ The gates: a ticket belongs to an event, and so does the right to see it ═══\n");
  const tickets = appWith("/api/tickets", ticketRoutes);

  await test("GET /tickets/token/:token — a stranger is refused and learns nothing", async () => {
    world();
    const res = await call(tickets, "get", "/api/tickets/token/tok-active", { token: tokenFor(U.stranger) });
    assert.strictEqual(res.status, 403);
    assert.ok(!/attendee@example\.com/.test(res.text), "the attendee's address was in the refusal");
  });

  await test("GET /tickets/token/:token — the event's owner sees the ticket", async () => {
    world();
    const res = await call(tickets, "get", "/api/tickets/token/tok-active", { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ticket.userId.email, "attendee@example.com");
  });

  await test("POST /tickets/scan — a stranger cannot check anyone in", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/scan", { token: tokenFor(U.stranger), body: { token: "tok-active", action: "entry" } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(ticket(T.active).checkedIn, false, "the ticket was checked in anyway");
    assert.strictEqual(ticket(T.active).entryLogs.length, 0);
  });

  await test("POST /tickets/scan — the event's owner can", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/scan", { token: tokenFor(U.owner), body: { token: "tok-active", action: "entry" } });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(ticket(T.active).checkedIn, true);
    assert.strictEqual(ticket(T.active).entryLogs.length, 1);
  });

  await test("POST /tickets/send-ticket — a stranger sends nothing", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/send-ticket", { token: tokenFor(U.stranger), body: { ticketId: T.pending } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(outbox.length, 0, "an e-mail went out");
    assert.strictEqual(ticket(T.pending).status, "pending", "the ticket was activated anyway");
  });

  await test("POST /tickets/send-ticket — the event's owner sends one e-mail, to the ticket holder", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/send-ticket", { token: tokenFor(U.owner), body: { ticketId: T.pending } });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(outbox.length, 1);
    assert.strictEqual(outbox[0].to, "attendee@example.com");
    assert.strictEqual(ticket(T.pending).status, "active");
  });

  await test("POST /tickets/approve-pending — a stranger approves nothing", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/approve-pending", { token: tokenFor(U.stranger), body: { ticketIds: [T.pending] } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(outbox.length, 0);
    assert.strictEqual(ticket(T.pending).status, "pending");
  });

  await test("POST /tickets/approve-pending — the event's owner approves, and only their own event's tickets", async () => {
    world();
    const res = await call(tickets, "post", "/api/tickets/approve-pending", { token: tokenFor(U.owner), body: { ticketIds: [T.pending] } });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(outbox.length, 1);
    assert.strictEqual(ticket(T.pending).status, "active");
  });

  await test("GET /tickets/event/:eventId/scanned-tickets — the attendee list is not public to signed-in users", async () => {
    world();
    const refused = await call(tickets, "get", `/api/tickets/event/${E.user}/scanned-tickets`, { token: tokenFor(U.stranger) });
    assert.strictEqual(refused.status, 403);
    assert.ok(!/attendee@example\.com/.test(refused.text));
    const allowed = await call(tickets, "get", `/api/tickets/event/${E.user}/scanned-tickets`, { token: tokenFor(U.owner) });
    assert.strictEqual(allowed.status, 200, allowed.text);
  });

  await test("GET /tickets/event/:eventId/recent-scans — same", async () => {
    world();
    assert.strictEqual((await call(tickets, "get", `/api/tickets/event/${E.user}/recent-scans`, { token: tokenFor(U.stranger) })).status, 403);
    assert.strictEqual((await call(tickets, "get", `/api/tickets/event/${E.user}/recent-scans`, { token: tokenFor(U.owner) })).status, 200);
  });

  console.log("\n═══ The gates: an activity or question belongs to an event too ═══\n");
  const activities = appWith("/api", activityRoutes);

  await test("PUT /activities/:id — a stranger changes nothing", async () => {
    world();
    const res = await call(activities, "put", `/api/activities/${A.quiz}`, { token: tokenFor(U.stranger), body: { title: "Owned by a stranger" } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(activity(A.quiz).title, "Warm-up");
  });

  await test("PUT /activities/:id — the event's owner can", async () => {
    world();
    const res = await call(activities, "put", `/api/activities/${A.quiz}`, { token: tokenFor(U.owner), body: { title: "Warm-up round" } });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(activity(A.quiz).title, "Warm-up round");
  });

  await test("DELETE /activities/:id — a stranger deletes nothing", async () => {
    world();
    const res = await call(activities, "delete", `/api/activities/${A.quiz}`, { token: tokenFor(U.stranger) });
    assert.strictEqual(res.status, 403);
    assert.ok(activity(A.quiz), "the activity was deleted anyway");
    assert.ok(question(Q.first), "its question was deleted anyway");
  });

  await test("DELETE /activities/:id — the event's owner deletes it and its questions", async () => {
    world();
    const res = await call(activities, "delete", `/api/activities/${A.quiz}`, { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(activity(A.quiz), undefined);
    assert.strictEqual(question(Q.first), undefined);
  });

  await test("POST /activities/:id/questions — a stranger cannot add a question", async () => {
    world();
    const res = await call(activities, "post", `/api/activities/${A.quiz}/questions`, {
      token: tokenFor(U.stranger),
      body: { type: "SINGLE_CHOICE", text: "3 + 3", options: ["5", "6"], correctAnswer: 1, points: 5, timeLimit: 30 },
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(db.models.Question.__all().length, 1);
  });

  await test("POST /activities/:id/questions — the event's owner can", async () => {
    world();
    const res = await call(activities, "post", `/api/activities/${A.quiz}/questions`, {
      token: tokenFor(U.owner),
      body: { type: "SINGLE_CHOICE", text: "3 + 3", options: ["5", "6"], correctAnswer: 1, points: 5, timeLimit: 30 },
    });
    assert.strictEqual(res.status, 201, res.text);
    assert.strictEqual(db.models.Question.__all().length, 2);
  });

  await test("PUT /questions/:id — a stranger cannot rewrite the answer key", async () => {
    world();
    const res = await call(activities, "put", `/api/questions/${Q.first}`, { token: tokenFor(U.stranger), body: { text: "2 + 2 = 5", correctAnswer: 0 } });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(question(Q.first).correctAnswer, 1);
  });

  await test("PUT /questions/:id — the event's owner can", async () => {
    world();
    const res = await call(activities, "put", `/api/questions/${Q.first}`, { token: tokenFor(U.owner), body: { text: "2 + 2 = ?" } });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(question(Q.first).text, "2 + 2 = ?");
  });

  await test("PUT /events/:eventId/activities/order — a stranger cannot reorder another event", async () => {
    world();
    const res = await call(activities, "put", `/api/events/${E.user}/activities/order`, { token: tokenFor(U.stranger), body: { activityIds: [A.quiz] } });
    assert.strictEqual(res.status, 403);
  });

  console.log("\n═══ The gates: registrations and their export ═══\n");
  const registrations = appWith("/api/registration", registrationRoutes);

  await test("GET /responses/:eventId — a stranger gets 403 and no attendee data", async () => {
    world();
    const res = await call(registrations, "get", `/api/registration/responses/${E.user}`, { token: tokenFor(U.stranger) });
    assert.strictEqual(res.status, 403);
    assert.ok(!/attendee@example\.com/.test(res.text));
    assert.ok(!/No peanuts/.test(res.text));
  });

  await test("GET /responses/:eventId — the event's owner gets the participants", async () => {
    world();
    const res = await call(registrations, "get", `/api/registration/responses/${E.user}`, { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual(res.body.items.length, 1);
    assert.strictEqual(res.body.items[0].userId.email, "attendee@example.com");
    assert.strictEqual(res.body.items[0].answers[0].value, "No peanuts");
  });

  await test("GET /responses/:eventId/export — a stranger gets 403 and no CSV", async () => {
    world();
    const res = await call(registrations, "get", `/api/registration/responses/${E.user}/export`, { token: tokenFor(U.stranger) });
    assert.strictEqual(res.status, 403);
    assert.ok(!/No peanuts/.test(res.text));
  });

  await test("GET /responses/:eventId/export — the event's owner gets the CSV", async () => {
    world();
    const res = await call(registrations, "get", `/api/registration/responses/${E.user}/export`, { token: tokenFor(U.owner) });
    assert.strictEqual(res.status, 200, res.text);
    assert.match(res.headers["content-type"], /csv/);
    assert.match(res.text, /attendee@example\.com/);
    assert.match(res.text, /No peanuts/);
  });

  await test("GET /responses/:eventId/export/columns — same gate", async () => {
    world();
    assert.strictEqual((await call(registrations, "get", `/api/registration/responses/${E.user}/export/columns`, { token: tokenFor(U.stranger) })).status, 403);
    const allowed = await call(registrations, "get", `/api/registration/responses/${E.user}/export/columns`, { token: tokenFor(U.owner) });
    assert.strictEqual(allowed.status, 200, allowed.text);
    assert.ok(Array.isArray(allowed.body.columns) && allowed.body.columns.length > 0);
  });

  await test("an organization event manager can read that organization's registrations, and nobody else can", async () => {
    world();
    db.models.RegistrationResponse.__seed([{ _id: hex(62), eventId: E.org, userId: U.attendee, status: "confirmed", answers: [], createdAt: new Date() }]);
    assert.strictEqual((await call(registrations, "get", `/api/registration/responses/${E.org}`, { token: tokenFor(U.orgManager) })).status, 200);
    assert.strictEqual((await call(registrations, "get", `/api/registration/responses/${E.org}`, { token: tokenFor(U.orgMember) })).status, 403);
    assert.strictEqual((await call(registrations, "get", `/api/registration/responses/${E.org}`, { token: tokenFor(U.revoked) })).status, 403);
    assert.strictEqual((await call(registrations, "get", `/api/registration/responses/${E.org}`, { token: tokenFor(U.owner) })).status, 403, "the owner of a different event");
  });

  console.log("\n═══ The gates: the cron endpoints ═══\n");
  const cron = appWith("/api/cron", cronRoutes);
  const withEnv = async (values, fn) => {
    const previous = { NODE_ENV: process.env.NODE_ENV, CRON_SECRET: process.env.CRON_SECRET };
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    try {
      return await fn(errors);
    } finally {
      console.error = originalError;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };

  await test("production without CRON_SECRET — 503, nothing runs, and the log says what to do", async () => {
    world();
    await withEnv({ NODE_ENV: "production", CRON_SECRET: undefined }, async (errors) => {
      for (const path of ["/api/cron/reminders", "/api/cron/weekly-digest"]) {
        const res = await call(cron, "post", path);
        assert.strictEqual(res.status, 503, path);
        assert.strictEqual(res.body.error.code, "CRON_NOT_CONFIGURED");
      }
      assert.deepStrictEqual(cronCalls, []);
      assert.ok(errors.some((line) => /CRON_SECRET/.test(line)), "nothing was logged");
    });
  });

  await test("production with the wrong secret — 401, nothing runs", async () => {
    world();
    await withEnv({ NODE_ENV: "production", CRON_SECRET: "the-real-secret" }, async () => {
      // (An HTTP header cannot carry trailing whitespace, so a near miss is a miss.)
      for (const attempt of ["", "wrong", "the-real-secre", "the-real-secretX", "THE-REAL-SECRET"]) {
        const res = await call(cron, "post", "/api/cron/weekly-digest").set("x-cron-secret", attempt);
        assert.strictEqual(res.status, 401, JSON.stringify(attempt));
      }
      assert.deepStrictEqual(cronCalls, []);
    });
  });

  await test("production with the secret — the job runs", async () => {
    world();
    await withEnv({ NODE_ENV: "production", CRON_SECRET: "the-real-secret" }, async () => {
      assert.strictEqual((await call(cron, "post", "/api/cron/reminders").set("x-cron-secret", "the-real-secret")).status, 200);
      assert.strictEqual((await call(cron, "post", "/api/cron/weekly-digest").query({ secret: "the-real-secret" })).status, 200);
      assert.deepStrictEqual(cronCalls, ["reminders", "weekly-digest"]);
    });
  });

  await test("outside production an unset secret still means open, so localhost works", async () => {
    world();
    await withEnv({ NODE_ENV: "test", CRON_SECRET: undefined }, async () => {
      assert.strictEqual((await call(cron, "post", "/api/cron/reminders")).status, 200);
      assert.deepStrictEqual(cronCalls, ["reminders"]);
    });
  });

  await test("the health check stays public and does nothing", async () => {
    world();
    await withEnv({ NODE_ENV: "production", CRON_SECRET: "the-real-secret" }, async () => {
      assert.strictEqual((await call(cron, "get", "/api/cron/health")).status, 200);
      assert.deepStrictEqual(cronCalls, []);
    });
  });

  console.log(`\nAUTHORIZATION: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
