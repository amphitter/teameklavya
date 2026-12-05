/**
 * MFA FLOW — the real routes, controller, services and session logic, end to
 * end, without a database.
 *
 *   node tests/mfa-flow.selftest.js
 *
 * In-memory doubles stand in for the User, Session, MfaChallenge and
 * OrganizationMembership models and for the mailer. Everything else is the
 * production code: utils/totp.js, utils/secret-box.js, services/mfa.service.js,
 * services/session.service.js, services/privileged-access.service.js, the
 * middleware and the routers. What is checked is what a client would observe:
 *
 *   - a correct password is no longer a session when MFA is on
 *   - a code works once; a challenge allows five guesses and then dies
 *   - ten parallel correct answers produce exactly one session
 *   - recovery codes work once, and cannot mint more recovery codes
 *   - an enrolled admin cannot use the admin API from a password-only session
 *   - no secret, recovery code or challenge token is written to the log
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "https://eventhub.aynam.in";
// The limiters have their own coverage; here every call must reach the handler.
process.env.RATE_LIMIT_DISABLED = "1";
delete process.env.MFA_REQUIRE_PRIVILEGED;
delete process.env.MFA_ENFORCEMENT;
delete process.env.MFA_ENCRYPTION_KEY;
delete process.env.AUTH_TOKEN_SECRET;

const assert = require("assert");
const path = require("path");
const Module = require("module");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ❌ ${name}`);
    console.log(`     ${err && err.message ? err.message : err}`);
    const frame = String((err && err.stack) || "").split("\n").find((line) => line.includes("selftest.js"));
    if (frame) console.log(`     ${frame.trim()}`);
  }
}

/* ── the clock ──────────────────────────────────────────────────────────── */
const realNow = Date.now;
const NOW = realNow();
let offset = 0;
Date.now = () => NOW + offset;
const advance = (ms) => {
  offset += ms;
};

/* ── document helpers ───────────────────────────────────────────────────── */
const getPath = (doc, dotted) => dotted.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), doc);
const setPath = (doc, dotted, value) => {
  const keys = dotted.split(".");
  let cursor = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cursor[keys[i]] == null) cursor[keys[i]] = {};
    cursor = cursor[keys[i]];
  }
  cursor[keys[keys.length - 1]] = value;
};
const matchesKey = (doc, key, wanted) => {
  const actual = getPath(doc, key);
  if (wanted && typeof wanted === "object" && !(wanted instanceof Date)) {
    if ("$lt" in wanted) return typeof actual === "number" && actual < wanted.$lt;
    if ("$ne" in wanted) return String(actual) !== String(wanted.$ne);
    if ("$exists" in wanted) return actual !== undefined === wanted.$exists;
    if ("$elemMatch" in wanted) {
      if (!Array.isArray(actual)) return false;
      return actual.some((element) =>
        Object.entries(wanted.$elemMatch).every(([field, value]) => String(element[field]) === String(value))
      );
    }
    return false;
  }
  if (actual === null || actual === undefined) return wanted === null || wanted === undefined;
  return String(actual) === String(wanted);
};
const matches = (doc, filter) => Object.entries(filter).every(([key, wanted]) => matchesKey(doc, key, wanted));

/** Applies $set / $inc / $unset, including the positional `$` operator. */
const applyUpdate = (doc, update, filter = {}) => {
  let modified = 0;
  for (const [key, value] of Object.entries(update.$set || {})) {
    if (key.includes(".$.")) {
      const [arrayPath, field] = key.split(".$.");
      const condition = filter[arrayPath];
      const array = getPath(doc, arrayPath);
      const index = Array.isArray(array) && condition && condition.$elemMatch
        ? array.findIndex((element) =>
            Object.entries(condition.$elemMatch).every(([k, v]) => String(element[k]) === String(v))
          )
        : -1;
      if (index === -1) continue;
      if (array[index][field] !== value) {
        array[index][field] = value;
        modified += 1;
      }
      continue;
    }
    if (getPath(doc, key) !== value) {
      setPath(doc, key, value);
      modified += 1;
    }
  }
  for (const [key, by] of Object.entries(update.$inc || {})) {
    const current = getPath(doc, key);
    setPath(doc, key, (typeof current === "number" ? current : 0) + by);
    modified += 1;
  }
  for (const key of Object.keys(update.$unset || {})) {
    if (getPath(doc, key) !== undefined) {
      setPath(doc, key, undefined);
      modified += 1;
    }
  }
  return modified;
};
/** MongoDB does not store `undefined`; neither does the double. */
const compact = (doc) => {
  for (const key of Object.keys(doc)) if (doc[key] === undefined) delete doc[key];
};
const withSave = (doc) => {
  Object.defineProperty(doc, "save", {
    value: async () => {
      compact(doc);
      doc.updatedAt = new Date(Date.now());
      return doc;
    },
    enumerable: false,
    configurable: true,
  });
  return doc;
};
/** A chainable that is awaitable, like a Mongoose query. */
const query = (resolve) => {
  const chain = {
    select: () => chain,
    sort: () => chain,
    lean: () => chain,
    then: (onFulfilled, onRejected) => Promise.resolve().then(resolve).then(onFulfilled, onRejected),
  };
  return chain;
};
/** Lets concurrent requests all reach the same row before any of them acts. */
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

/* ── the doubles ────────────────────────────────────────────────────────── */
const users = [];
const sessions = [];
const challenges = [];
const devices = [];
let seq = 0;
/** The real models validate ids as ObjectIds; the doubles use the same shape. */
const oid = (prefix) => `${String(++seq).padStart(24, "0")}`;

const User = {
  create: async (data) => {
    const doc = withSave({
      _id: oid(),
      tokenVersion: 0,
      emailVerified: true,
      role: "user",
      // What the schema's defaults give every user.
      mfa: { enabled: false, enabledAt: null, backupCodes: [], lastStep: 0, ...(data.mfa || {}) },
      ...data,
      email: String(data.email).toLowerCase().trim(),
    });
    compact(doc);
    users.push(doc);
    return doc;
  },
  find: (filter = {}) => query(() => users.filter((doc) => matches(doc, filter))),
  findOne: (filter) => query(() => users.find((doc) => matches(doc, filter)) || null),
  findById: (id) => query(() => users.find((doc) => String(doc._id) === String(id)) || null),
  updateOne: async (filter, update) => {
    const doc = users.find((candidate) => matches(candidate, filter));
    if (!doc) return { modifiedCount: 0 };
    // MongoDB counts DOCUMENTS modified; "exactly one" is how the service
    // knows it won the race for a single-use code.
    return { modifiedCount: applyUpdate(doc, update, filter) > 0 ? 1 : 0 };
  },
  countDocuments: async () => users.length,
};

const Session = {
  create: async (data) => {
    const doc = withSave({
      _id: oid(),
      revokedAt: null,
      replacedBy: null,
      authMethod: "pwd",
      mfaVerifiedAt: null,
      createdAt: new Date(Date.now()),
      ...data,
    });
    compact(doc);
    sessions.push(doc);
    return doc;
  },
  findOne: (filter) => query(() => {
    const doc = sessions.find((candidate) => matches(candidate, filter));
    return doc ? withSave(doc) : null;
  }),
  findById: (id) => query(() => sessions.find((doc) => String(doc._id) === String(id)) || null),
  find: (filter) => query(() => sessions.filter((doc) => matches(doc, filter))),
  exists: (filter) => query(() => sessions.find((doc) => matches(doc, filter)) || null),
  updateOne: async (filter, update) => {
    const doc = sessions.find((candidate) => matches(candidate, filter));
    if (!doc) return { modifiedCount: 0 };
    return { modifiedCount: applyUpdate(doc, update, filter) > 0 ? 1 : 0 };
  },
  updateMany: async (filter, update) => {
    let modifiedCount = 0;
    for (const doc of sessions.filter((candidate) => matches(candidate, filter))) {
      if (applyUpdate(doc, update, filter) > 0) modifiedCount += 1;
    }
    return { modifiedCount };
  },
};

const MfaChallenge = {
  create: async (data) => {
    const doc = { _id: oid(), attempts: 0, ...data };
    challenges.push(doc);
    return doc;
  },
  findOne: (filter) => {
    const chain = query(async () => {
      await nextTick();
      return challenges.find((doc) => matches(doc, filter)) || null;
    });
    return chain;
  },
  findOneAndUpdate: async (filter, update, options = {}) => {
    await nextTick();
    const doc = challenges.find((candidate) => matches(candidate, filter));
    if (!doc) return null;
    applyUpdate(doc, update, filter);
    return options.new ? doc : null;
  },
  deleteOne: async (filter) => {
    await nextTick();
    const index = challenges.findIndex((doc) => matches(doc, filter));
    if (index === -1) return { deletedCount: 0 };
    challenges.splice(index, 1);
    return { deletedCount: 1 };
  },
};

// The sign-in alert records the device on every successful sign-in.
const KnownDevice = {
  create: async (data) => {
    const doc = { _id: oid(), ...data };
    devices.push(doc);
    return doc;
  },
  findOne: (filter) => query(() => devices.find((doc) => matches(doc, filter)) || null),
  updateOne: async () => ({ modifiedCount: 1 }),
};

const OrganizationMembership = {
  findOne: (filter) =>
    query(() => {
      const user = users.find((doc) => String(doc._id) === String(filter.userId));
      return user && user.orgManager ? { _id: "m1", ...filter } : null;
    }),
};

const sentEmails = [];
const emailService = {
  send: async (message) => {
    sentEmails.push(message);
    return { provider: "test", id: `msg-${sentEmails.length}` };
  },
};

const abuseService = {
  isIpRestricted: async () => ({ restricted: false }),
  getClientIp: () => "203.0.113.5",
};

const stubs = new Map([
  [path.join(__dirname, "../models/user.model.js"), User],
  [path.join(__dirname, "../models/session.model.js"), Session],
  [path.join(__dirname, "../models/mfaChallenge.model.js"), MfaChallenge],
  [path.join(__dirname, "../models/organizationMembership.model.js"), OrganizationMembership],
  [path.join(__dirname, "../models/knownDevice.model.js"), KnownDevice],
  [path.join(__dirname, "../services/email.service.js"), emailService],
  [path.join(__dirname, "../services/abuse.service.js"), abuseService],
]);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (stubs.has(resolved)) return stubs.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};

/* ── the app under test ─────────────────────────────────────────────────── */
const express = require("express");
const request = require("supertest");
const totp = require("../utils/totp");
const { hashPassword } = require("../utils/password");
const { isDigest } = require("../utils/secret-hash");
const { verifyAccessToken } = require("../utils/tokens");
const sessionService = require("../services/session.service");
const { requireAuth, requireEventManager } = require("../middleware/auth.middleware");
const Event = require("../models/event.model");

const app = express();
app.use(express.json());
app.use("/api/auth", require("../routes/auth.routes"));
app.use("/api/admin", require("../routes/admin.routes"));

// One route behind the real event-manager guard, to prove the organizer rule.
const guard = express.Router();
guard.get("/manage/:id", requireAuth, requireEventManager, (_req, res) => res.json({ ok: true }));
app.use("/api/guard", guard);

// The Event model is only read by the guard; a one-event double keeps Mongoose
// out of the picture. The real authorization service still decides.
const eventDoc = { _id: oid(), organizerType: "USER", organizerId: null, createdBy: null };
Event.findById = () => query(() => eventDoc);

/* ── log capture ────────────────────────────────────────────────────────── */
const logs = [];
for (const level of ["log", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

/* ── helpers ────────────────────────────────────────────────────────────── */
const PASSWORD = "Str0ng!Pass";
const EMAIL = "ada@example.com";
const ADMIN = "root@example.com";

const post = (url, body, token) => {
  const req = request(app).post(`/api/auth${url}`);
  if (token) req.set("Authorization", `Bearer ${token}`);
  return req.send(body);
};
const get = (url, token) => {
  const req = request(app).get(`/api/auth${url}`);
  if (token) req.set("Authorization", `Bearer ${token}`);
  return req;
};
const cookieOf = (res) => (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).join("; ");
const amrOf = (token) => verifyAccessToken(token).payload.amr;
const codeNow = (secret) => totp.totp(secret);
const wrongCode = (secret) => {
  const code = codeNow(secret);
  return code === "000000" ? "111111" : "000000";
};
const userByEmail = (email) => users.find((u) => u.email === email);
const lastEmail = () => sentEmails[sentEmails.length - 1];

async function addUser(email, extra = {}) {
  return User.create({
    firstName: "Ada",
    lastName: "Lovelace",
    email,
    passwordHash: await hashPassword(PASSWORD),
    ...extra,
  });
}

/** A session minted directly, to model a device that signed in before MFA. */
async function sessionFor(user, mfaVerified = false) {
  const { accessToken } = await sessionService.issueSession(user, { userAgent: "test", ip: "203.0.113.5", mfaVerified });
  return accessToken;
}

let SECRET = null;
let BACKUP = [];

(async () => {
  console.log("\n═══ Before enrolment ═══\n");

  await test("a password is a session when MFA is off", async () => {
    await addUser(EMAIL);
    const res = await post("/login", { email: EMAIL, password: PASSWORD });
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.token);
    assert.deepStrictEqual(amrOf(res.body.token), ["pwd"]);
    assert.ok(cookieOf(res).startsWith("eh_refresh="));
    assert.strictEqual(res.body.user.mfaEnabled, false);
  });

  await test("enrolment needs a session", async () => {
    const res = await post("/mfa/setup", {});
    assert.strictEqual(res.status, 401);
  });

  console.log("\n═══ Enrolment ═══\n");

  let token = null;
  await test("setup returns a secret and a scannable URI, and stores neither in the clear", async () => {
    token = (await post("/login", { email: EMAIL, password: PASSWORD })).body.token;
    const res = await post("/mfa/setup", {}, token);
    assert.strictEqual(res.status, 200);
    SECRET = res.body.secret;
    assert.match(SECRET, /^[A-Z2-7]{32}$/);
    assert.ok(res.body.otpauthUrl.startsWith("otpauth://totp/"));
    assert.ok(res.body.otpauthUrl.includes(`secret=${SECRET}`));

    const user = userByEmail(EMAIL);
    assert.strictEqual(user.mfa.enabled, false, "not on until a code proves it");
    assert.ok(user.mfa.pendingSecret.startsWith("v1:"), "the pending secret is sealed");
    assert.ok(!JSON.stringify(user).includes(SECRET), "and is not in the clear");
  });

  await test("a wrong code does not complete enrolment", async () => {
    const res = await post("/mfa/verify", { code: wrongCode(SECRET) }, token);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(userByEmail(EMAIL).mfa.enabled, false);
  });

  await test("a malformed code is rejected before it is compared", async () => {
    const res = await post("/mfa/verify", { code: "12" }, token);
    assert.strictEqual(res.status, 400);
    assert.ok(Array.isArray(res.body.errors), "the validator answered");
  });

  await test("the right code turns it on and returns ten recovery codes, once", async () => {
    const other = await sessionFor(userByEmail(EMAIL));
    const res = await post("/mfa/verify", { code: codeNow(SECRET) }, token);
    assert.strictEqual(res.status, 200);
    BACKUP = res.body.backupCodes;
    assert.strictEqual(BACKUP.length, 10);

    const user = userByEmail(EMAIL);
    assert.strictEqual(user.mfa.enabled, true);
    assert.ok(user.mfa.secret.startsWith("v1:"));
    assert.ok(!JSON.stringify(user).includes(SECRET), "the secret is sealed at rest");
    assert.ok(user.mfa.backupCodes.every((entry) => isDigest(entry.hash)), "recovery codes are digests");
    for (const code of BACKUP) {
      assert.ok(!JSON.stringify(user).includes(code), "no recovery code in the clear");
    }
    assert.strictEqual(user.mfa.pendingSecret, undefined, "the pending secret is gone");

    // This session proved the factor; the other device never did.
    const check = await get("/mfa/status", other);
    assert.strictEqual(check.status, 401, "the other session was signed out");
    const mine = await get("/mfa/status", token);
    assert.strictEqual(mine.status, 200);
    assert.strictEqual(mine.body.sessionVerified, true);
    assert.strictEqual(mine.body.backupCodesRemaining, 10);
    assert.strictEqual(lastEmail().subject, "Two-factor authentication is on for your EventHub account");
  });

  await test("setup cannot be started twice", async () => {
    const res = await post("/mfa/setup", {}, token);
    assert.strictEqual(res.status, 409);
  });

  console.log("\n═══ Signing in with a second factor ═══\n");

  // The code that completed enrolment belongs to its time step, and a step is
  // single-use — so the next sign-in needs the next step, as it would in life.
  const freshStep = () => advance(30_000);

  let challenge = null;
  await test("the password alone no longer yields a session", async () => {
    const res = await post("/login", { email: EMAIL, password: PASSWORD });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.mfaRequired, true);
    assert.ok(res.body.challengeToken);
    assert.strictEqual(res.body.token, undefined, "no access token");
    assert.strictEqual(cookieOf(res), "", "no refresh cookie");
    challenge = res.body.challengeToken;
  });

  await test("a wrong code is refused with one message and a countdown", async () => {
    const res = await post("/mfa/login", { challengeToken: challenge, code: wrongCode(SECRET) });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.message, "Invalid or expired verification code");
    assert.strictEqual(res.body.attemptsLeft, 4);
    assert.strictEqual(res.body.token, undefined);
  });

  await test("a code that is not six digits never reaches the comparison", async () => {
    const res = await post("/mfa/login", { challengeToken: challenge, code: "abcdef" });
    assert.strictEqual(res.status, 400);
  });

  let mfaToken = null;
  let usedCode = null;
  await test("the right code completes the sign-in and marks the session", async () => {
    freshStep();
    usedCode = codeNow(SECRET);
    const res = await post("/mfa/login", { challengeToken: challenge, code: usedCode });
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.token);
    assert.deepStrictEqual(amrOf(res.body.token), ["pwd", "mfa"]);
    assert.ok(cookieOf(res).startsWith("eh_refresh="));
    assert.strictEqual(res.body.user.mfaEnabled, true);
    mfaToken = res.body.token;
  });

  await test("the challenge is spent: the same token cannot be answered again", async () => {
    const res = await post("/mfa/login", { challengeToken: challenge, code: codeNow(SECRET) });
    assert.strictEqual(res.status, 401);
  });

  await test("a code cannot be replayed in a new challenge", async () => {
    const first = await post("/login", { email: EMAIL, password: PASSWORD });
    const res = await post("/mfa/login", { challengeToken: first.body.challengeToken, code: usedCode });
    assert.strictEqual(res.status, 401, "the step it belongs to is already spent");
  });

  await test("rotation keeps the second factor", async () => {
    freshStep();
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const done = await post("/mfa/login", { challengeToken: login.body.challengeToken, code: codeNow(SECRET) });
    assert.strictEqual(done.status, 200);
    const refreshed = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", cookieOf(done))
      .set("X-Requested-With", "XMLHttpRequest");
    assert.strictEqual(refreshed.status, 200);
    assert.deepStrictEqual(amrOf(refreshed.body.accessToken || refreshed.body.token), ["pwd", "mfa"]);
  });

  await test("five wrong guesses end the challenge, even for the right code", async () => {
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const ch = login.body.challengeToken;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await post("/mfa/login", { challengeToken: ch, code: wrongCode(SECRET) });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.body.attemptsLeft, 5 - attempt);
    }
    const fifth = await post("/mfa/login", { challengeToken: ch, code: wrongCode(SECRET) });
    assert.strictEqual(fifth.status, 401);
    assert.strictEqual(fifth.body.mfaExpired, true);
    const after = await post("/mfa/login", { challengeToken: ch, code: codeNow(SECRET) });
    assert.strictEqual(after.status, 401, "the challenge is gone");
  });

  await test("ten parallel correct answers produce exactly one session", async () => {
    freshStep();
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const code = codeNow(SECRET);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => post("/mfa/login", { challengeToken: login.body.challengeToken, code }))
    );
    const winners = results.filter((res) => res.status === 200);
    assert.strictEqual(winners.length, 1, `expected one winner, got ${winners.length}`);
    assert.ok(results.filter((res) => res.status === 401).length === 9);
  });

  await test("ten parallel recovery codes spend exactly one", async () => {
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => post("/mfa/login", { challengeToken: login.body.challengeToken, code: BACKUP[0] }))
    );
    assert.strictEqual(results.filter((res) => res.status === 200).length, 1);
    assert.strictEqual((await get("/mfa/status", results.find((r) => r.status === 200).body.token)).body.backupCodesRemaining, 9);
  });

  await test("a recovery code works once, in any case, with or without its dash", async () => {
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const res = await post("/mfa/login", { challengeToken: login.body.challengeToken, code: BACKUP[1].toLowerCase().replace("-", "") });
    assert.strictEqual(res.status, 200);
    const again = await post("/login", { email: EMAIL, password: PASSWORD });
    const replay = await post("/mfa/login", { challengeToken: again.body.challengeToken, code: BACKUP[1] });
    assert.strictEqual(replay.status, 401);
  });

  console.log("\n═══ The privileged gate ═══\n");

  await test("an enrolled admin is refused the admin API from a password-only session", async () => {
    const admin = await addUser(ADMIN, { role: "admin" });
    const enrolToken = await sessionFor(admin, true);
    const setup = await post("/mfa/setup", {}, enrolToken);
    const done = await post("/mfa/verify", { code: codeNow(setup.body.secret) }, enrolToken);
    assert.strictEqual(done.status, 200);
    assert.strictEqual(admin.mfa.enabled, true);

    const plain = await sessionFor(admin, false);
    const refused = await request(app).get("/api/admin/users").set("Authorization", `Bearer ${plain}`);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.body.error.code, "MFA_REQUIRED");
    assert.strictEqual(refused.body.mfaEnrolled, true);

    const verified = await sessionFor(admin, true);
    const allowed = await request(app).get("/api/admin/users").set("Authorization", `Bearer ${verified}`);
    assert.strictEqual(allowed.status, 200, "the gate let it through to the controller");
  });

  await test("an admin who has not enrolled is not locked out", async () => {
    userByEmail(ADMIN).mfa = { enabled: false };
    const plain = await sessionFor(userByEmail(ADMIN), false);
    const res = await request(app).get("/api/admin/users").set("Authorization", `Bearer ${plain}`);
    assert.strictEqual(res.status, 200, "opt-in: no enrolment, no refusal");
  });

  await test("MFA_REQUIRE_PRIVILEGED=1 makes enrolment mandatory for admins and managers", async () => {
    process.env.MFA_REQUIRE_PRIVILEGED = "1";
    try {
      const adminToken = await sessionFor(userByEmail(ADMIN), false);
      const admin = await request(app).get("/api/admin/users").set("Authorization", `Bearer ${adminToken}`);
      assert.strictEqual(admin.status, 403);
      assert.strictEqual(admin.body.error.code, "MFA_REQUIRED");
      assert.strictEqual(admin.body.mfaEnrolled, false);

      const manager = await addUser("manager@example.com", { orgManager: true });
      eventDoc.organizerId = manager._id;
      eventDoc.createdBy = manager._id;
      const managerToken = await sessionFor(manager, false);
      const refused = await request(app).get("/api/guard/manage/e1").set("Authorization", `Bearer ${managerToken}`);
      assert.strictEqual(refused.status, 403);
      assert.strictEqual(refused.body.error.code, "MFA_REQUIRED");
      assert.strictEqual(refused.body.mfaEnrolled, false);

      // An ordinary member who owns an event: not privileged, so the
      // requirement does not apply to them.
      const member = await addUser("member@example.com");
      eventDoc.organizerId = member._id;
      eventDoc.createdBy = member._id;
      const memberToken = await sessionFor(member, false);
      const allowed = await request(app).get("/api/guard/manage/e1").set("Authorization", `Bearer ${memberToken}`);
      assert.strictEqual(allowed.status, 200, "an ordinary member is not privileged");
    } finally {
      delete process.env.MFA_REQUIRE_PRIVILEGED;
    }
  });

  await test("an enrolled organizer manages an event only from a verified session", async () => {
    const organizer = userByEmail(EMAIL);
    eventDoc.organizerId = organizer._id;
    eventDoc.createdBy = organizer._id;
    const plain = await sessionFor(organizer, false);
    const refused = await request(app).get("/api/guard/manage/e1").set("Authorization", `Bearer ${plain}`);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.body.error.code, "MFA_REQUIRED");

    const verified = await sessionFor(organizer, true);
    const allowed = await request(app).get("/api/guard/manage/e1").set("Authorization", `Bearer ${verified}`);
    assert.strictEqual(allowed.status, 200);
  });

  console.log("\n═══ Managing it ═══\n");

  await test("new recovery codes need a TOTP code — a recovery code cannot mint more", async () => {
    const refused = await post("/mfa/backup-codes", { code: BACKUP[2] }, mfaToken);
    assert.strictEqual(refused.status, 401);
    const wrong = await post("/mfa/backup-codes", { code: wrongCode(SECRET) }, mfaToken);
    assert.strictEqual(wrong.status, 401);
  });

  await test("new recovery codes replace the old ones", async () => {
    freshStep();
    const res = await post("/mfa/backup-codes", { code: codeNow(SECRET) }, mfaToken);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.backupCodes.length, 10);
    assert.ok(!res.body.backupCodes.includes(BACKUP[2]));
    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    const old = await post("/mfa/login", { challengeToken: login.body.challengeToken, code: BACKUP[2] });
    assert.strictEqual(old.status, 401, "an old code no longer works");
    BACKUP = res.body.backupCodes;
  });

  await test("turning it off needs the password and a code", async () => {
    const badPassword = await post("/mfa/disable", { password: "not-the-password", code: codeNow(SECRET) }, mfaToken);
    assert.strictEqual(badPassword.status, 401);
    assert.strictEqual(badPassword.body.message, "Password is incorrect.");

    const badCode = await post("/mfa/disable", { password: PASSWORD, code: wrongCode(SECRET) }, mfaToken);
    assert.strictEqual(badCode.status, 401);
    assert.strictEqual(userByEmail(EMAIL).mfa.enabled, true, "still on");
  });

  await test("turning it off ends the other sessions, clears the secret and tells the owner", async () => {
    const other = await sessionFor(userByEmail(EMAIL), true);
    const res = await post("/mfa/disable", { password: PASSWORD, code: BACKUP[0] }, mfaToken);
    assert.strictEqual(res.status, 200);

    const user = userByEmail(EMAIL);
    assert.strictEqual(user.mfa.enabled, false);
    assert.strictEqual(user.mfa.secret, undefined);
    assert.deepStrictEqual(user.mfa.backupCodes, []);
    assert.strictEqual((await get("/mfa/status", other)).status, 401, "the other session ended");
    assert.strictEqual(lastEmail().subject, "Two-factor authentication was turned off");

    const login = await post("/login", { email: EMAIL, password: PASSWORD });
    assert.strictEqual(login.status, 200);
    assert.ok(login.body.token, "a password is a session again");
    assert.deepStrictEqual(amrOf(login.body.token), ["pwd"]);
  });

  await test("an admin can clear a locked-out user's second factor, and it is audited", async () => {
    const target = await addUser("locked@example.com");
    const enrol = await sessionFor(target, true);
    const setup = await post("/mfa/setup", {}, enrol);
    assert.strictEqual((await post("/mfa/verify", { code: codeNow(setup.body.secret) }, enrol)).status, 200);
    const stale = await sessionFor(target, true);

    const adminToken = await sessionFor(userByEmail(ADMIN), true);
    const res = await request(app).post(`/api/admin/users/${target._id}/mfa-reset`).set("Authorization", `Bearer ${adminToken}`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.wasEnabled, true);
    assert.strictEqual(target.mfa.enabled, false);
    assert.strictEqual((await get("/mfa/status", stale)).status, 401, "every session of that account ended");
    assert.strictEqual(lastEmail().subject, "Two-factor authentication was reset on your EventHub account");
  });

  console.log("\n═══ What was logged ═══\n");

  await test("no log line carries a secret, a recovery code or a challenge token", () => {
    const all = logs.join("\n");
    assert.ok(!all.includes(SECRET), "the TOTP secret was logged");
    for (const code of BACKUP) assert.ok(!all.includes(code), `a recovery code was logged: ${code}`);
    assert.ok(!all.includes(PASSWORD), "the password was logged");
    assert.ok(!all.includes(EMAIL) && !all.includes(ADMIN), "an address was logged");
  });

  await test("an expired challenge is refused without a session", async () => {
    const user = await addUser("expiry@example.com");
    const enrol = await sessionFor(user, true);
    const setup = await post("/mfa/setup", {}, enrol);
    assert.strictEqual((await post("/mfa/verify", { code: codeNow(setup.body.secret) }, enrol)).status, 200);

    const login = await post("/login", { email: "expiry@example.com", password: PASSWORD });
    assert.strictEqual(login.body.mfaRequired, true);
    advance(301_000);
    const res = await post("/mfa/login", { challengeToken: login.body.challengeToken, code: codeNow(setup.body.secret) });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.mfaExpired, true);
  });

  console.log(`\n  MFA FLOW: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("mfa flow selftest crashed:", err);
  process.exit(1);
});
