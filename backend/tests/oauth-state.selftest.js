/**
 * GOOGLE SIGN-IN — state, the exchange code's audience, and verified e-mail.
 *
 *   node tests/oauth-state.selftest.js
 *
 * The real router (routes/google.routes.js) and the real strategy verifier
 * (config/passport.js) run against in-memory doubles: passport is replaced by
 * a recorder that behaves as the strategy would (redirect to Google on the
 * way out, attach `req.user` on the way back).
 *
 * The attack being tested: without `state`, an attacker signs in with their
 * OWN Google account, drops the resulting callback URL into a victim's page,
 * and the victim's next session is the attacker's account.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "https://eventhub.aynam.in";
process.env.RATE_LIMIT_DISABLED = "1";
process.env.GOOGLE_CLIENT_ID = "selftest-client-id";
process.env.GOOGLE_CLIENT_SECRET = "selftest-client-secret";
process.env.GOOGLE_CALLBACK_URL = "https://api.eventhub.aynam.in/api/auth/google/callback";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const assert = require("assert");
const path = require("path");
const Module = require("module");
const jwt = require("jsonwebtoken");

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

/* ── doubles ────────────────────────────────────────────────────────────── */
const USER_ID = "0123456789abcdef01234567";
const users = [
  {
    _id: USER_ID,
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    role: "user",
    tokenVersion: 0,
    suspendedAt: null,
    mfa: { enabled: false },
    oauthProviders: [],
    async save() {
      return this;
    },
  },
];
// A Mongoose query is awaitable and also has .lean(); both shapes are used.
const queryFor = (doc) => ({
  lean: async () => doc,
  then: (onFulfilled, onRejected) => Promise.resolve(doc).then(onFulfilled, onRejected),
});
const User = {
  findById: (id) => queryFor(users.find((u) => String(u._id) === String(id)) || null),
  findOne: (filter) => queryFor(users.find((u) => u.email === filter.email) || null),
  create: async (data) => {
    const doc = { _id: `u${users.length}`, oauthProviders: [], ...data, async save() { return this; } };
    users.push(doc);
    return doc;
  },
};
const sessions = [];
const Session = {
  create: async (data) => {
    const doc = { _id: `s${sessions.length}`.padStart(24, "0"), ...data };
    sessions.push(doc);
    return doc;
  },
};
const usedCodes = new Set();
const UsedCode = {
  create: async ({ codeHash }) => {
    if (usedCodes.has(codeHash)) {
      const error = new Error("duplicate");
      error.code = 11000;
      throw error;
    }
    usedCodes.add(codeHash);
    return {};
  },
};

const passportCalls = [];
let googleUser = users[0];
const passport = {
  use() {},
  authenticate(strategy, options) {
    passportCalls.push({ strategy, options });
    return (req, res, next) => {
      if (req.path.endsWith("/google")) {
        // What the strategy does on the way out: send the browser to Google.
        return res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?state=${options.state}`);
      }
      if (req.query.denied) return res.redirect(options.failureRedirect);
      req.user = googleUser;
      return next();
    };
  },
};

let strategyVerify = null;
class FakeGoogleStrategy {
  constructor(options, verify) {
    strategyVerify = verify;
    this.options = options;
  }
}

const stubs = new Map([
  ["passport", passport],
  ["passport-google-oauth20", { Strategy: FakeGoogleStrategy }],
  [path.join(__dirname, "../models/user.model.js"), User],
  [path.join(__dirname, "../models/session.model.js"), Session],
  [path.join(__dirname, "../models/usedCode.model.js"), UsedCode],
  [path.join(__dirname, "../services/signin-alert.service.js"), { observe: async () => {} }],
]);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (stubs.has(request)) return stubs.get(request);
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (stubs.has(resolved)) return stubs.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};

const express = require("express");
const request = require("supertest");
const { OAUTH_CODE_AUDIENCE, AUDIENCE, signAccessToken, verifyAccessToken } = require("../utils/tokens");

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api/auth", require("../routes/google.routes"));

/* ── helpers ────────────────────────────────────────────────────────────── */
const cookieOf = (res, name = "eh_oauth_state") => {
  const header = res.headers["set-cookie"] || [];
  const line = header.find((entry) => entry.startsWith(`${name}=`));
  return line || null;
};
const cookieValue = (line) => (line ? decodeURIComponent(line.split(";")[0].split("=").slice(1).join("=")) : null);
const start = () => request(app).get("/api/auth/google");
const callback = (state, cookie, extra = "") =>
  request(app).get(`/api/auth/google/callback${state === null ? "" : `?state=${encodeURIComponent(state)}`}${extra}`).set("Cookie", cookie || "");

/** A completed, legitimate flow: returns the code handed to the frontend. */
async function signInOnce() {
  const begun = await start();
  const cookie = cookieOf(begun);
  const state = cookieValue(cookie);
  const done = await callback(state, cookie);
  assert.strictEqual(done.status, 302);
  const code = new URL(done.headers.location).searchParams.get("code");
  return { cookie, state, code };
}

(async () => {
  console.log("\n═══ state ═══\n");

  await test("starting a sign-in hands Google a state and keeps the same value in an HttpOnly cookie", async () => {
    const res = await start();
    assert.strictEqual(res.status, 302);
    const call = passportCalls[passportCalls.length - 1];
    assert.strictEqual(call.strategy, "google");
    assert.match(call.options.state, /^[0-9a-f]{64}$/, "32 bytes of randomness");
    const cookie = cookieOf(res);
    assert.ok(cookie, "a state cookie was set");
    assert.strictEqual(cookieValue(cookie), call.options.state);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\/api\/auth\/google/i);
    assert.match(cookie, /Max-Age=600/i);
  });

  await test("every attempt gets a different state", async () => {
    const first = cookieValue(cookieOf(await start()));
    const second = cookieValue(cookieOf(await start()));
    assert.notStrictEqual(first, second);
  });

  await test("the callback with the matching state redirects to the frontend with a one-time code", async () => {
    const begun = await start();
    const cookie = cookieOf(begun);
    const res = await callback(cookieValue(cookie), cookie);
    assert.strictEqual(res.status, 302);
    assert.ok(res.headers.location.startsWith("https://eventhub.aynam.in/oauth-callback?code="), res.headers.location);
    assert.match(cookieOf(res) || "", /Max-Age=0|Expires=Thu, 01 Jan 1970/i, "and the state is spent");
  });

  await test("a callback whose state is not the one this browser started with is refused — no code", async () => {
    const begun = await start();
    const cookie = cookieOf(begun);
    const before = passportCalls.length;
    const res = await callback("a".repeat(64), cookie);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.success, false);
    assert.ok(!JSON.stringify(res.body).includes("code"), "no code anywhere in the answer");
    assert.strictEqual(passportCalls.length, before, "Google was never even consulted");
    assert.match(cookieOf(res) || "", /Max-Age=0|Expires=Thu, 01 Jan 1970/i, "and the stale state is cleared");
  });

  await test("a callback with no state is refused", async () => {
    const begun = await start();
    const res = await callback(null, cookieOf(begun));
    assert.strictEqual(res.status, 400);
  });

  await test("a callback with no cookie is refused — the victim's browser never started a sign-in", async () => {
    const begun = await start();
    const state = cookieValue(cookieOf(begun));
    const res = await callback(state, "");
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.headers.location, undefined);
  });

  await test("the state is spent after one use — a second callback in the same browser is refused", async () => {
    // A cookie jar, as a browser has it: the first callback deletes the state
    // cookie, so the browser cannot present it a second time.
    const agent = request.agent(app);
    const begun = await agent.get("/api/auth/google");
    const state = cookieValue(cookieOf(begun));
    assert.strictEqual((await agent.get(`/api/auth/google/callback?state=${state}`)).status, 302);
    const replay = await agent.get(`/api/auth/google/callback?state=${state}`);
    assert.strictEqual(replay.status, 400, "the second use of the same state is refused");
  });

  console.log("\n═══ The exchange code ═══\n");

  await test("the code is minted for the exchange endpoint and nothing else", async () => {
    const { code } = await signInOnce();
    const decoded = jwt.decode(code);
    assert.strictEqual(decoded.aud, OAUTH_CODE_AUDIENCE);
    assert.strictEqual(decoded.aud, "eventhub-oauth-code");
    assert.notStrictEqual(decoded.aud, AUDIENCE);
    assert.strictEqual(decoded.purpose, "oauth_code");
  });

  await test("an access token cannot be exchanged for a session", async () => {
    const accessToken = signAccessToken(users[0], "0123456789abcdef01234567");
    const res = await request(app).post("/api/auth/google/exchange").send({ code: accessToken });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.message, "Invalid login code");
  });

  await test("an exchange code is not an access token", async () => {
    const { code } = await signInOnce();
    const verified = verifyAccessToken(code);
    assert.strictEqual(verified.ok, false);
  });

  await test("a code signed for the old audience is refused", async () => {
    const legacy = jwt.sign(
      { purpose: "oauth_code", id: USER_ID, role: "user", jti: "legacy-code" },
      process.env.JWT_SECRET,
      { expiresIn: "2m", issuer: "eventhub", audience: AUDIENCE }
    );
    const res = await request(app).post("/api/auth/google/exchange").send({ code: legacy });
    assert.strictEqual(res.status, 400);
  });

  await test("the code buys one session, once", async () => {
    const { code } = await signInOnce();
    const first = await request(app).post("/api/auth/google/exchange").send({ code });
    assert.strictEqual(first.status, 200);
    assert.ok(first.body.token);
    assert.match((first.headers["set-cookie"] || []).join(";"), /eh_refresh=/);
    assert.strictEqual(first.body.user.email, "ada@example.com");
    const second = await request(app).post("/api/auth/google/exchange").send({ code });
    assert.strictEqual(second.status, 400);
    assert.match(second.body.message, /already been used/);
  });

  console.log("\n═══ What Google vouches for ═══\n");

  require("../config/passport");
  const verifyProfile = (profile) =>
    new Promise((resolve, reject) => {
      strategyVerify(null, null, profile, (err, user, info) => (err ? reject(err) : resolve({ user, info })));
    });

  await test("an unverified Google address never signs anybody in", async () => {
    const before = users.length;
    const result = await verifyProfile({
      id: "g-1",
      emails: [{ value: "victim@example.com", verified: false }],
      name: { givenName: "Mallory", familyName: "X" },
    });
    assert.strictEqual(result.user, false);
    assert.strictEqual(result.info.message, "Google email is not verified");
    assert.strictEqual(users.length, before, "and no account was created");
  });

  await test("a verified address signs the account in, creating it the first time", async () => {
    const result = await verifyProfile({
      id: "g-2",
      emails: [{ value: "New.User@Example.com", verified: true }],
      name: { givenName: "New", familyName: "User" },
    });
    assert.ok(result.user);
    assert.strictEqual(result.user.email, "new.user@example.com");
    assert.strictEqual(result.user.emailVerified, true);
    assert.deepStrictEqual(result.user.oauthProviders, [{ provider: "google", providerId: "g-2" }]);
  });

  await test("a second Google identity for the same address joins that account instead of creating a duplicate", async () => {
    const before = users.length;
    const result = await verifyProfile({
      id: "g-3",
      emails: [{ value: "new.user@example.com", verified: true }],
      name: { givenName: "Someone" },
    });
    assert.ok(result.user);
    assert.strictEqual(users.length, before, "no second account");
    assert.strictEqual(result.user.firstName, "New", "the existing account is the one signed in");
    assert.deepStrictEqual(result.user.oauthProviders, [
      { provider: "google", providerId: "g-2" },
      { provider: "google", providerId: "g-3" },
    ]);
  });

  await test("signing in again with a linked identity changes nothing", async () => {
    const result = await verifyProfile({
      id: "g-3",
      emails: [{ value: "new.user@example.com", verified: true }],
      name: { givenName: "Someone" },
    });
    assert.strictEqual(result.user.oauthProviders.length, 2, "the provider is not attached twice");
  });

  Module._load = originalLoad;

  console.log(`\n  OAUTH STATE: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("oauth state selftest crashed:", err);
  process.exit(1);
});
