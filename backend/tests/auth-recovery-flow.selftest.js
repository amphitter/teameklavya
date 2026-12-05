/**
 * AUTH RECOVERY FLOW — the real routes and controller, end to end, without a
 * database.
 *
 *   node tests/auth-recovery-flow.selftest.js
 *
 * The policy module is proven in tests/account-recovery.selftest.js. This one
 * drives the actual Express router over HTTP with in-memory doubles for the
 * User model, the mailer and the session service, so what is checked is what a
 * client would observe:
 *
 *   - one generic answer for every rejected code, token or link
 *   - a code dies after five guesses, and parallel guesses cannot beat that
 *   - a reset token and a verification link work exactly once
 *   - a completed reset revokes every session and bumps tokenVersion
 *   - nothing that identifies the account is written to the log
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "https://eventhub.aynam.in";
// The limiters have their own coverage; here every call must reach the handler.
process.env.RATE_LIMIT_DISABLED = "1";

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
  }
}

/* ── in-memory doubles ──────────────────────────────────────────────────── */
const users = [];
let seq = 0;
/** Highest resetOtpAttempts value any request has ever observed. */
let maxAttemptsSeen = 0;
const valueOf = (doc, key) => (doc[key] === undefined ? null : doc[key]);
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, wanted]) => {
    if (wanted && typeof wanted === "object" && !(wanted instanceof Date)) {
      const actual = valueOf(doc, key);
      if ("$ne" in wanted) return String(actual) !== String(wanted.$ne);
      if ("$lt" in wanted) return actual < wanted.$lt;
      if ("$exists" in wanted) return (key in doc) === wanted.$exists;
      return false;
    }
    return String(valueOf(doc, key)) === String(wanted);
  });
const applyUpdate = (doc, update) => {
  let modified = 0;
  for (const [key, value] of Object.entries(update.$set || {})) {
    if (doc[key] !== value) {
      doc[key] = value;
      modified += 1;
    }
  }
  for (const key of Object.keys(update.$unset || {})) {
    if (key in doc) {
      delete doc[key];
      modified += 1;
    }
  }
  for (const [key, by] of Object.entries(update.$inc || {})) {
    doc[key] = (typeof doc[key] === "number" ? doc[key] : 0) + by;
    modified += 1;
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
      return doc;
    },
    enumerable: false,
    configurable: true,
  });
  return doc;
};

const User = {
  create: async (data) => {
    const doc = withSave({
      _id: `u${++seq}`,
      tokenVersion: 0,
      emailVerified: false,
      role: "user",
      ...data,
      email: String(data.email).toLowerCase().trim(),
    });
    compact(doc);
    users.push(doc);
    return doc;
  },
  findOne: async (filter) => users.find((doc) => matches(doc, filter)) || null,
  findById: async (id) => users.find((doc) => String(doc._id) === String(id)) || null,
  findOneAndUpdate: async (filter, update, options = {}) => {
    const doc = users.find((candidate) => matches(candidate, filter));
    if (!doc) return null;
    applyUpdate(doc, update);
    if (typeof doc.resetOtpAttempts === "number") {
      maxAttemptsSeen = Math.max(maxAttemptsSeen, doc.resetOtpAttempts);
    }
    return options.new ? doc : null;
  },
  updateOne: async (filter, update) => {
    const doc = users.find((candidate) => matches(candidate, filter));
    if (!doc) return { modifiedCount: 0 };
    // MongoDB counts DOCUMENTS modified, not fields — the controller relies on
    // "exactly one" to mean "this request won the race for the token".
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

const revocations = [];
const sessionService = {
  SessionError: class SessionError extends Error {},
  revokeAllForUser: async (userId, reason) => {
    revocations.push({ userId: String(userId), reason });
    return 1;
  },
  isSessionActive: async () => true,
  issueSession: async () => {
    throw new Error("not used in this suite");
  },
};

const abuseService = {
  isIpRestricted: async () => ({ restricted: false }),
  getClientIp: () => "203.0.113.5",
};

const stubs = new Map([
  [path.join(__dirname, "../models/user.model.js"), User],
  [path.join(__dirname, "../services/email.service.js"), emailService],
  [path.join(__dirname, "../services/session.service.js"), sessionService],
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
const { verifyPassword } = require("../utils/password");
const { isDigest } = require("../utils/secret-hash");

const app = express();
app.use(express.json());
app.use("/api/auth", require("../routes/auth.routes"));

/* ── log capture: nothing may name the account ──────────────────────────── */
const logs = [];
for (const level of ["log", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

const EMAIL = "ada@example.com";
const OTHER = "grace@example.com";
const GENERIC_CODE = "Invalid or expired code";
const GENERIC_LINK = "This link is invalid or has expired";
const GENERIC_SENT = "If the email exists, an OTP has been sent.";

const post = (url, body) => request(app).post(`/api/auth${url}`).send(body);
const get = (url) => request(app).get(`/api/auth${url}`);
const lastEmail = () => sentEmails[sentEmails.length - 1];
const codeFrom = (mail) => (mail.text.match(/\b(\d{6})\b/) || [])[1];
const tokenFrom = (mail) => (mail.text.match(/token=([0-9a-f]+)/) || [])[1];
const userByEmail = (email) => users.find((u) => u.email === email);
const addUser = (email, extra = {}) =>
  User.create({
    firstName: "Ada",
    lastName: "Lovelace",
    email,
    passwordHash: "$argon2id$placeholder",
    ...extra,
  });

/** Move the clock forward without waiting. */
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const advance = (ms) => {
  offset += ms;
};

(async () => {
  console.log("\n═══ Requesting a code ═══\n");

  await test("an unknown address gets the generic answer and no mail", async () => {
    const res = await post("/password/forgot", { email: OTHER });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.message, GENERIC_SENT);
    assert.strictEqual(sentEmails.length, 0);
  });

  await test("a known address gets the same answer, a six-digit code, and a stored digest", async () => {
    await addUser(EMAIL);
    const res = await post("/password/forgot", { email: "  ADA@Example.com " });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.message, GENERIC_SENT);
    assert.strictEqual(sentEmails.length, 1);
    const code = codeFrom(lastEmail());
    assert.match(code, /^\d{6}$/);
    const user = userByEmail(EMAIL);
    assert.ok(isDigest(user.resetOtp), "the code is stored as a digest");
    assert.ok(!JSON.stringify(user).includes(code), "and never in the clear");
  });

  await test("a second request inside the cooldown sends nothing", async () => {
    const res = await post("/password/forgot", { email: EMAIL });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.message, GENERIC_SENT);
    assert.strictEqual(sentEmails.length, 1, "no second mail");
  });

  console.log("\n═══ Guessing the code ═══\n");

  await test("wrong codes are refused with one message, and the fifth burns the code", async () => {
    const user = userByEmail(EMAIL);
    const code = codeFrom(lastEmail());
    const wrong = code === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await post("/password/verify-otp", { email: EMAIL, otp: wrong });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.message, GENERIC_CODE);
      assert.strictEqual(user.resetOtpAttempts, attempt);
      assert.ok(user.resetOtp, "the code survives the first four guesses");
    }
    const fifth = await post("/password/verify-otp", { email: EMAIL, otp: wrong });
    assert.strictEqual(fifth.status, 400);
    assert.strictEqual(fifth.body.message, GENERIC_CODE);
    assert.strictEqual(user.resetOtp, undefined, "the code is destroyed");

    // Even the right code is now refused, with the same message.
    const right = await post("/password/verify-otp", { email: EMAIL, otp: code });
    assert.strictEqual(right.status, 400);
    assert.strictEqual(right.body.message, GENERIC_CODE);
  });

  await test("a malformed code is rejected before it is compared", async () => {
    const res = await post("/password/verify-otp", { email: EMAIL, otp: "12ab" });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.message, GENERIC_CODE);
  });

  await test("an unknown address gets the generic answer to a guess", async () => {
    const res = await post("/password/verify-otp", { email: OTHER, otp: "123456" });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.message, GENERIC_CODE);
  });

  await test("parallel guesses cannot exceed the limit, and one correct code wins once", async () => {
    advance(61_000); // past the resend cooldown
    const issued = await post("/password/forgot", { email: EMAIL });
    const user = userByEmail(EMAIL);
    const code = codeFrom(lastEmail());
    maxAttemptsSeen = 0;

    const guesses = Array.from({ length: 20 }, (_, i) => post("/password/verify-otp", { email: EMAIL, otp: String(100000 + i) }));
    const results = await Promise.all(guesses);
    assert.ok(results.every((r) => r.status === 400 && r.body.message === GENERIC_CODE));
    // The fifth guess burns the code (and zeroes the counter with it), so what
    // is left to observe is that nothing survived.
    assert.strictEqual(user.resetOtp, undefined, "the code was burned by the fifth guess");
    assert.ok(maxAttemptsSeen <= 5, `the counter never passed the limit (saw ${maxAttemptsSeen})`);

    advance(61_000);
    await post("/password/forgot", { email: EMAIL });
    const fresh = codeFrom(lastEmail());
    const racers = await Promise.all(Array.from({ length: 10 }, () => post("/password/verify-otp", { email: EMAIL, otp: fresh })));
    const winners = racers.filter((r) => r.status === 200);
    assert.strictEqual(winners.length, 1, "exactly one request gets a reset token");
    assert.match(winners[0].body.tempToken, /^[0-9a-f]{48}$/);
    assert.strictEqual(user.resetOtp, undefined, "the code is spent");
    assert.ok(isDigest(user.passwordResetToken), "the winner's token is stored as a digest");
  });

  console.log("\n═══ Setting a new password ═══\n");

  let resetToken;
  await test("a verified code yields a single-use token whose digest is stored", async () => {
    advance(61_000);
    await post("/password/forgot", { email: EMAIL });
    const code = codeFrom(lastEmail());
    const res = await post("/password/verify-otp", { email: EMAIL, otp: code });
    assert.strictEqual(res.status, 200);
    resetToken = res.body.tempToken;
    const user = userByEmail(EMAIL);
    assert.ok(isDigest(user.passwordResetToken));
    assert.ok(!JSON.stringify(user).includes(resetToken));

    const replay = await post("/password/verify-otp", { email: EMAIL, otp: code });
    assert.strictEqual(replay.status, 400, "the code cannot be replayed for a second token");
  });

  await test("the new password must satisfy the signup rule", async () => {
    const res = await post("/password/reset", { email: EMAIL, tempToken: resetToken, newPassword: "abcdefgh", confirmPassword: "abcdefgh" });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.message, /uppercase letter/);
    const user = userByEmail(EMAIL);
    assert.ok(isDigest(user.passwordResetToken), "a rejected attempt does not spend the token");
  });

  await test("a wrong token and a mismatched confirmation are refused generically", async () => {
    const wrong = await post("/password/reset", { email: EMAIL, tempToken: "f".repeat(48), newPassword: "Str0ng!Pass", confirmPassword: "Str0ng!Pass" });
    assert.strictEqual(wrong.status, 400);
    assert.strictEqual(wrong.body.message, "Invalid or expired reset request");
    const mismatch = await post("/password/reset", { email: EMAIL, tempToken: resetToken, newPassword: "Str0ng!Pass", confirmPassword: "Other!Pass1" });
    assert.strictEqual(mismatch.status, 400);
  });

  await test("a completed reset changes the hash, ends every session and tells the owner", async () => {
    const user = userByEmail(EMAIL);
    const before = user.tokenVersion;
    const revocationsBefore = revocations.length;
    sentEmails.length = 0;

    const res = await post("/password/reset", { email: EMAIL, tempToken: resetToken, newPassword: "Str0ng!Pass", confirmPassword: "Str0ng!Pass" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.success, true);
    assert.match(user.passwordHash, /^\$argon2id\$/, "the new password is hashed with Argon2id");
    assert.strictEqual((await verifyPassword(user.passwordHash, "Str0ng!Pass")).valid, true);
    assert.strictEqual(user.passwordResetToken, undefined);
    assert.strictEqual(user.resetOtp, undefined);
    assert.strictEqual(user.tokenVersion, before + 1, "access tokens issued before the reset stop working");
    assert.deepStrictEqual(revocations.slice(revocationsBefore), [{ userId: String(user._id), reason: "password_reset" }]);
    assert.strictEqual(sentEmails.length, 1);
    assert.match(sentEmails[0].subject, /password was changed/i);
  });

  await test("the reset token cannot be used twice", async () => {
    const res = await post("/password/reset", { email: EMAIL, tempToken: resetToken, newPassword: "An0ther!Pass", confirmPassword: "An0ther!Pass" });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.message, "Invalid or expired reset request");
  });

  console.log("\n═══ E-mail verification ═══\n");

  await test("signup stores a digest and mails the plain token", async () => {
    sentEmails.length = 0;
    const res = await post("/signup", {
      firstName: "Grace",
      lastName: "Hopper",
      email: OTHER,
      password: "Str0ng!Pass",
      confirmPassword: "Str0ng!Pass",
      acceptTerms: true,
    });
    assert.strictEqual(res.status, 201);
    const user = userByEmail(OTHER);
    assert.ok(isDigest(user.emailVerifyToken));
    const token = tokenFrom(lastEmail());
    assert.match(token, /^[0-9a-f]{36}$/);
    assert.ok(!JSON.stringify(user).includes(token));
  });

  await test("a valid link verifies once and redirects; a replay is refused", async () => {
    const token = tokenFrom(lastEmail());
    const res = await get(`/verify-email?token=${token}&email=${encodeURIComponent(OTHER)}`);
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.location, "https://eventhub.aynam.in/verify-success");
    const user = userByEmail(OTHER);
    assert.strictEqual(user.emailVerified, true);
    assert.strictEqual(user.emailVerifyToken, undefined);

    const replay = await get(`/verify-email?token=${token}&email=${encodeURIComponent(OTHER)}`);
    assert.strictEqual(replay.status, 400);
    assert.strictEqual(replay.text, GENERIC_LINK);
  });

  await test("a wrong and an expired link get the same answer", async () => {
    await addUser("alan@example.com", { emailVerifyToken: require("../utils/secret-hash").hashSecret("right"), emailVerifyExpires: new Date(Date.now() + 60_000) });
    const wrong = await get(`/verify-email?token=deadbeef&email=${encodeURIComponent("alan@example.com")}`);
    assert.strictEqual(wrong.status, 400);
    assert.strictEqual(wrong.text, GENERIC_LINK);

    userByEmail("alan@example.com").emailVerifyExpires = new Date(Date.now() - 1000);
    const expired = await get(`/verify-email?token=right&email=${encodeURIComponent("alan@example.com")}`);
    assert.strictEqual(expired.status, 400);
    assert.strictEqual(expired.text, GENERIC_LINK, "an expired link must not be distinguishable from a wrong one");
  });

  await test("resending is generic, rotates the token and stores a digest", async () => {
    sentEmails.length = 0;
    const unknown = await post("/resend-verification", { email: "nobody@example.com" });
    assert.strictEqual(unknown.status, 200);
    assert.strictEqual(sentEmails.length, 0);

    await addUser("edsger@example.com", { emailVerifyToken: "old", emailVerifyExpires: new Date(Date.now() + 60_000) });
    const known = await post("/resend-verification", { email: "edsger@example.com" });
    assert.strictEqual(known.status, 200);
    assert.strictEqual(known.body.message, unknown.body.message, "the two answers are identical");
    assert.strictEqual(sentEmails.length, 1);
    const user = userByEmail("edsger@example.com");
    assert.ok(isDigest(user.emailVerifyToken));
    assert.notStrictEqual(user.emailVerifyToken, "old");
  });

  console.log("\n═══ What was logged ═══\n");

  await test("no log line from this run names an account", () => {
    const addresses = [EMAIL, OTHER, "alan@example.com", "edsger@example.com", "nobody@example.com"];
    const leaked = logs.filter((line) => addresses.some((address) => line.toLowerCase().includes(address)));
    assert.deepStrictEqual(leaked, []);
    assert.ok(!logs.some((line) => line.includes("🔐")), "the old debug lines are gone");
    assert.ok(!logs.some((line) => /tempToken|newPassword/.test(line)), "no token or password material");
  });

  console.log(`\n  AUTH RECOVERY FLOW: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("auth recovery flow crashed:", err);
  process.exit(1);
});
