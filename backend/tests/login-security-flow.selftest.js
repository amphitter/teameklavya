/**
 * LOGIN SECURITY FLOW — the real routes and controller, end to end, without a
 * database.
 *
 *   node tests/login-security-flow.selftest.js
 *
 * In-memory doubles stand in for the User, Session and KnownDevice models and
 * for the mailer. The throttling counters are the real ones (the sliding
 * window in memory), so what is checked is what a client would observe:
 *
 *   - eight wrong passwords, then a refusal that is identical for an account
 *     that exists and one that does not
 *   - a correct password clears the count; one account's failures do not
 *     touch another
 *   - a sign-in from a browser the account has not used gets the owner an
 *     e-mail; the same browser again does not; a burst cannot become a mail
 *     bomb
 *   - only the network of an address is stored, never the address
 *   - reset codes are capped per account, with the same generic answer
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "https://eventhub.aynam.in";
process.env.RATE_LIMIT_DISABLED = "1";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.SIGNIN_ALERT_ON_NEW_IP;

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

/* ── document helpers ───────────────────────────────────────────────────── */
const getPath = (doc, dotted) => dotted.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), doc);
const matchesKey = (doc, key, wanted) => {
  const actual = getPath(doc, key);
  if (wanted && typeof wanted === "object" && !(wanted instanceof Date)) {
    if ("$ne" in wanted) return String(actual) !== String(wanted.$ne);
    if ("$lt" in wanted) return typeof actual === "number" && actual < wanted.$lt;
    return false;
  }
  if (actual === null || actual === undefined) return wanted === null || wanted === undefined;
  return String(actual) === String(wanted);
};
const matches = (doc, filter) => Object.entries(filter).every(([key, wanted]) => matchesKey(doc, key, wanted));
const applyUpdate = (doc, update) => {
  let modified = 0;
  for (const [key, value] of Object.entries(update.$set || {})) {
    if (getPath(doc, key) !== value) {
      doc[key] = value;
      modified += 1;
    }
  }
  for (const [key, by] of Object.entries(update.$inc || {})) {
    doc[key] = (typeof getPath(doc, key) === "number" ? getPath(doc, key) : 0) + by;
    modified += 1;
  }
  return modified;
};
const compact = (doc) => {
  for (const key of Object.keys(doc)) if (doc[key] === undefined) delete doc[key];
};
const withSave = (doc) => {
  Object.defineProperty(doc, "save", {
    value: async () => {
      compact(doc);
      return doc;
    },
    enumerable: false,
    configurable: true,
  });
  return doc;
};
const query = (resolve) => {
  const chain = {
    select: () => chain,
    sort: () => chain,
    lean: () => chain,
    then: (onFulfilled, onRejected) => Promise.resolve().then(resolve).then(onFulfilled, onRejected),
  };
  return chain;
};

/* ── the doubles ────────────────────────────────────────────────────────── */
const users = [];
const sessions = [];
const devices = [];
let seq = 0;
const oid = () => String(++seq).padStart(24, "0");

const User = {
  create: async (data) => {
    const doc = withSave({
      _id: oid(),
      tokenVersion: 0,
      emailVerified: true,
      role: "user",
      mfa: { enabled: false, enabledAt: null, backupCodes: [], lastStep: 0 },
      createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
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
    return { modifiedCount: applyUpdate(doc, update) > 0 ? 1 : 0 };
  },
  countDocuments: async () => users.length,
};

const Session = {
  create: async (data) => {
    const doc = withSave({ _id: oid(), revokedAt: null, replacedBy: null, authMethod: "pwd", mfaVerifiedAt: null, createdAt: new Date(), ...data });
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
    return { modifiedCount: applyUpdate(doc, update) > 0 ? 1 : 0 };
  },
  updateMany: async (filter, update) => {
    let modifiedCount = 0;
    for (const doc of sessions.filter((candidate) => matches(candidate, filter))) {
      if (applyUpdate(doc, update) > 0) modifiedCount += 1;
    }
    return { modifiedCount };
  },
};

const KnownDevice = {
  create: async (data) => {
    if (devices.some((doc) => matches(doc, { userId: data.userId, uaHash: data.uaHash }))) {
      const error = new Error("duplicate");
      error.code = 11000;
      throw error;
    }
    const doc = { _id: oid(), ...data };
    devices.push(doc);
    return doc;
  },
  findOne: (filter) => query(() => devices.find((doc) => matches(doc, filter)) || null),
  updateOne: async (filter, update) => {
    const doc = devices.find((candidate) => matches(candidate, filter));
    if (!doc) return { modifiedCount: 0 };
    return { modifiedCount: applyUpdate(doc, update) > 0 ? 1 : 0 };
  },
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
const { hashPassword } = require("../utils/password");

const app = express();
// One proxy hop, so X-Forwarded-For is the client address — as on Render.
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api/auth", require("../routes/auth.routes"));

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
const THROTTLED = "Too many failed sign-in attempts. Please wait a few minutes before trying again.";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0";
const EDGE = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0";

const login = (email, password, { ip = "203.0.113.5", ua = CHROME } = {}) =>
  request(app).post("/api/auth/login").set("User-Agent", ua).set("X-Forwarded-For", ip).send({ email, password });

/** Lets the fire-and-forget sign-in alert finish. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const newEmail = (label) => `${label}-${Math.random().toString(36).slice(2, 10)}@example.com`;
async function addUser(email, extra = {}) {
  return User.create({ firstName: "Ada", lastName: "Lovelace", email, passwordHash: await hashPassword(PASSWORD), ...extra });
}
const alertEmails = () => sentEmails.filter((mail) => mail.subject === "New sign-in to your EventHub account");

(async () => {
  console.log("\n═══ Per-account throttling ═══\n");

  await test("eight wrong passwords, then a refusal — identical for an account that does not exist", async () => {
    const email = newEmail("known");
    await addUser(email);
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const res = await login(email, "not-the-password");
      assert.strictEqual(res.status, 401, `attempt ${attempt}`);
      assert.strictEqual(res.body.message, "Invalid credentials");
    }
    const blocked = await login(email, "not-the-password");
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual(blocked.body.message, THROTTLED);
    assert.ok(Number(blocked.headers["retry-after"]) > 0, "Retry-After is set");

    const unknown = newEmail("unknown");
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      assert.strictEqual((await login(unknown, "whatever")).status, 401, `unknown attempt ${attempt}`);
    }
    const unknownBlocked = await login(unknown, "whatever");
    assert.strictEqual(unknownBlocked.status, 429);
    assert.deepStrictEqual(unknownBlocked.body, blocked.body, "the two answers must be indistinguishable");
  });

  await test("the right password is still refused while the account is throttled", async () => {
    const email = newEmail("locked-out");
    await addUser(email);
    for (let attempt = 0; attempt < 8; attempt += 1) await login(email, "not-the-password");
    const res = await login(email, PASSWORD);
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.body.token, undefined);
  });

  await test("a correct password clears the count", async () => {
    const email = newEmail("cleared");
    await addUser(email);
    for (let attempt = 0; attempt < 7; attempt += 1) {
      assert.strictEqual((await login(email, "not-the-password")).status, 401);
    }
    const ok = await login(email, PASSWORD);
    assert.strictEqual(ok.status, 200);
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      assert.strictEqual((await login(email, "not-the-password")).status, 401, `attempt ${attempt} after the success`);
    }
  });

  await test("one account's failures do not lock out another", async () => {
    const victim = newEmail("victim");
    const bystander = newEmail("bystander");
    await addUser(victim);
    await addUser(bystander);
    for (let attempt = 0; attempt < 9; attempt += 1) await login(victim, "not-the-password");
    assert.strictEqual((await login(victim, PASSWORD)).status, 429);
    const res = await login(bystander, PASSWORD);
    assert.strictEqual(res.status, 200, "a different account, even from the same address");
    assert.ok(res.body.token);
  });

  console.log("\n═══ New-device alerts ═══\n");

  await test("a browser the account has not used gets the owner an e-mail", async () => {
    const email = newEmail("devices");
    await addUser(email);
    const before = alertEmails().length;
    const res = await login(email, PASSWORD, { ip: "203.0.113.5", ua: CHROME });
    assert.strictEqual(res.status, 200);
    await settle();
    const alerts = alertEmails();
    assert.strictEqual(alerts.length, before + 1, "one alert");
    const mail = alerts[alerts.length - 1];
    assert.strictEqual(mail.to, email);
    assert.ok(mail.text.includes("Chrome on Windows"), "the device is named");
    assert.ok(mail.text.includes("203.0.113.5"), "the address is shown to the owner");
    assert.ok(mail.text.includes("/auth/forgot-password"), "and what to do if it was not them");
  });

  await test("the same browser again, from another address in the same network, is not news", async () => {
    const before = alertEmails().length;
    const email = users[users.length - 1].email;
    assert.strictEqual((await login(email, PASSWORD, { ip: "203.0.113.200", ua: CHROME })).status, 200);
    await settle();
    assert.strictEqual(alertEmails().length, before, "no second mail");
  });

  await test("a different browser is a different device", async () => {
    const before = alertEmails().length;
    const email = users[users.length - 1].email;
    assert.strictEqual((await login(email, PASSWORD, { ua: SAFARI })).status, 200);
    await settle();
    const mail = alertEmails()[alertEmails().length - 1];
    assert.strictEqual(alertEmails().length, before + 1);
    assert.ok(mail.text.includes("Safari on macOS"));
  });

  await test("a burst of new devices cannot become a mail bomb", async () => {
    const email = newEmail("burst");
    await addUser(email);
    for (const ua of [CHROME, SAFARI, FIREFOX, EDGE, `${CHROME} Edg/120.0`, `${FIREFOX} Custom/1`]) {
      assert.strictEqual((await login(email, PASSWORD, { ua })).status, 200);
    }
    await settle();
    assert.strictEqual(alertEmails().filter((mail) => mail.to === email).length, 3, "three an hour, then silence");
    assert.strictEqual(devices.filter((doc) => String(doc.userId) === String(users[users.length - 1]._id)).length, 6, "every device is still recorded");
  });

  await test("only the network of an address is stored, never the address", () => {
    assert.ok(devices.length > 0);
    for (const doc of devices) {
      assert.match(doc.ipPrefix, /\/24$|\/48$/, doc.ipPrefix);
      assert.ok(!JSON.stringify(doc).includes("203.0.113.5"), "the host part is not stored");
    }
  });

  await test("a known browser on a new network is silent by default, and reported when asked for", async () => {
    const quiet = newEmail("quiet");
    await addUser(quiet);
    await login(quiet, PASSWORD, { ip: "198.51.100.7", ua: CHROME });
    await settle();
    const before = alertEmails().length;
    await login(quiet, PASSWORD, { ip: "192.0.2.44", ua: CHROME });
    await settle();
    assert.strictEqual(alertEmails().length, before, "off by default: phones change networks constantly");

    process.env.SIGNIN_ALERT_ON_NEW_IP = "true";
    try {
      const loud = newEmail("loud");
      await addUser(loud);
      await login(loud, PASSWORD, { ip: "198.51.100.7", ua: CHROME });
      await settle();
      const count = alertEmails().length;
      await login(loud, PASSWORD, { ip: "192.0.2.44", ua: CHROME });
      await settle();
      const mail = alertEmails()[alertEmails().length - 1];
      assert.strictEqual(alertEmails().length, count + 1);
      assert.ok(mail.text.includes("network we have not seen"), "and it says what is different");
      assert.ok(mail.text.includes("192.0.2.44"));
    } finally {
      delete process.env.SIGNIN_ALERT_ON_NEW_IP;
    }
  });

  await test("somebody who signed up an hour ago is not told their own device is new", async () => {
    const email = newEmail("fresh");
    await addUser(email, { createdAt: new Date(Date.now() - 60 * 60 * 1000) });
    const before = alertEmails().length;
    assert.strictEqual((await login(email, PASSWORD, { ua: FIREFOX })).status, 200);
    await settle();
    assert.strictEqual(alertEmails().length, before);
  });

  await test("a failed sign-in never records a device", async () => {
    const email = newEmail("no-record");
    await addUser(email);
    const before = devices.length;
    assert.strictEqual((await login(email, "not-the-password")).status, 401);
    await settle();
    assert.strictEqual(devices.length, before);
  });

  console.log("\n═══ Reset codes ═══\n");

  await test("five reset codes an hour per account; the sixth is answered exactly like the first", async () => {
    const email = newEmail("reset");
    const user = await addUser(email);
    // The 60-second resend cooldown has its own coverage; every request here
    // must get past it so that the hourly cap is what stops the sixth.
    const forgot = () => {
      user.resetOtpIssuedAt = new Date(Date.now() - 120_000);
      return request(app).post("/api/auth/password/forgot").send({ email });
    };
    let first = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await forgot();
      assert.strictEqual(res.status, 200);
      if (!first) first = res.body;
      assert.deepStrictEqual(res.body, first);
    }
    assert.strictEqual(sentEmails.filter((mail) => mail.to === email).length, 5);
    const sixth = await forgot();
    assert.strictEqual(sixth.status, 200);
    assert.deepStrictEqual(sixth.body, first, "the same generic sentence");
    assert.strictEqual(sentEmails.filter((mail) => mail.to === email).length, 5, "and no sixth mail");
  });

  console.log("\n═══ What was logged ═══\n");

  await test("no log line names an account or an address", () => {
    const all = logs.join("\n");
    for (const user of users) assert.ok(!all.includes(user.email), `logged: ${user.email}`);
    assert.ok(!all.includes("203.0.113.5") && !all.includes("198.51.100.7"), "an IP address was logged");
    assert.ok(!all.includes(PASSWORD), "the password was logged");
  });

  console.log(`\n  LOGIN SECURITY FLOW: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("login security flow selftest crashed:", err);
  process.exit(1);
});
