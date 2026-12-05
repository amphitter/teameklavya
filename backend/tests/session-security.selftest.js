/**
 * SESSION SECURITY SELF-TEST — tokens, cookie guard and the session lifecycle.
 *
 *   node tests/session-security.selftest.js
 *
 * No database: the Session, UsedCode and User models are replaced with small
 * in-memory doubles, so the real service logic runs unchanged.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.FRONTEND_URL = "https://eventhub.aynam.in";
process.env.NODE_ENV = "test";

const assert = require("assert");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const Module = require("module");
const path = require("path");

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

/* ── in-memory model doubles ─────────────────────────────────────────────── */
const matches = (doc, filter) =>
  Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === "object" && !(value instanceof Date) && "$ne" in value) {
      return String(doc[key]) !== String(value.$ne);
    }
    if (value === null) return doc[key] === null || doc[key] === undefined;
    return String(doc[key]) === String(value);
  });
const applyUpdate = (doc, update) => {
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) for (const [key, by] of Object.entries(update.$inc)) doc[key] = (doc[key] || 0) + by;
};

function sessionModel() {
  const docs = [];
  let seq = 0;
  return {
    docs,
    create: async (doc) => {
      if (docs.some((d) => d.tokenHash === doc.tokenHash)) {
        const error = new Error("E11000 duplicate key");
        error.code = 11000;
        throw error;
      }
      const row = { _id: `s${++seq}`, createdAt: new Date(), updatedAt: new Date(), replacedBy: null, revokedAt: null, ...doc };
      docs.push(row);
      return row;
    },
    findOne: async (filter) => {
      const row = docs.find((d) => matches(d, filter));
      if (!row) return null;
      row.save = async () => {
        row.updatedAt = new Date();
        return row;
      };
      return row;
    },
    updateMany: async (filter, update) => {
      let modifiedCount = 0;
      for (const row of docs) if (matches(row, filter)) (applyUpdate(row, update), modifiedCount++);
      return { modifiedCount };
    },
    exists: async (filter) => (docs.some((d) => matches(d, filter)) ? { _id: "yes" } : null),
    find: (filter) => {
      const rows = docs.filter((d) => matches(d, filter)).map((d) => ({ ...d }));
      const chain = { select: () => chain, sort: () => chain, lean: async () => rows };
      return chain;
    },
  };
}

function usedCodeModel() {
  const seen = new Set();
  return {
    create: async ({ codeHash }) => {
      if (seen.has(codeHash)) {
        const error = new Error("E11000 duplicate key");
        error.code = 11000;
        throw error;
      }
      seen.add(codeHash);
      return {};
    },
  };
}

const users = new Map();
const User = {
  findById: async (id) => users.get(String(id)) || null,
  updateOne: async (filter, update) => {
    const user = users.get(String(filter._id));
    if (user) applyUpdate(user, update);
    return { modifiedCount: user ? 1 : 0 };
  },
};

const Session = sessionModel();
const UsedCode = usedCodeModel();

const stubs = new Map([
  [path.join(__dirname, "../models/session.model"), Session],
  [path.join(__dirname, "../models/usedCode.model"), UsedCode],
  [path.join(__dirname, "../models/user.model"), User],
]);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && parent.filename && parent.filename.includes(`${path.sep}services${path.sep}`)) {
    const resolved = path.resolve(path.dirname(parent.filename), request);
    if (stubs.has(resolved)) return stubs.get(resolved);
  }
  return originalLoad.call(this, request, parent, isMain);
};

const tokens = require("../utils/tokens");
const cookies = require("../utils/cookies");
const sessions = require("../services/session.service");

const newUser = (id = "u1") => {
  const user = { _id: id, role: "participant", email: `${id}@example.com`, tokenVersion: 0, bannedAt: null, suspendedAt: null };
  users.set(id, user);
  return user;
};
const expectSessionError = async (fn, code) => {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof sessions.SessionError, `expected SessionError, got ${error.name}: ${error.message}`);
    assert.strictEqual(error.code, code, `expected ${code}, got ${error.code}`);
    return error;
  }
  assert.fail(`expected ${code} but nothing was thrown`);
};

(async () => {
  console.log("\n═══ Access tokens ═══\n");

  const user = newUser("u1");
  const { accessToken, refreshToken, session } = await sessions.issueSession(user, { userAgent: "jest", ip: "1.2.3.4" });

  await test("an access token is short-lived and bound to its session", () => {
    const payload = jwt.decode(accessToken);
    assert.strictEqual(payload.typ, "access");
    assert.strictEqual(payload.purpose, "auth");
    assert.strictEqual(payload.sid, String(session._id));
    assert.strictEqual(payload.iss, tokens.ISSUER);
    assert.strictEqual(payload.aud, tokens.AUDIENCE);
    assert.strictEqual(payload.exp - payload.iat, tokens.accessTokenSeconds());
    assert.ok(payload.exp - payload.iat <= 3600, "access token must not live longer than an hour");
    assert.ok(!/password|secret/i.test(JSON.stringify(payload)), "no secrets in the payload");
  });

  await test("a valid access token verifies", () => {
    const result = tokens.verifyAccessToken(accessToken);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.payload.id, "u1");
  });

  await test("the refresh token is opaque, random and stored only as a hash", () => {
    assert.ok(!refreshToken.includes("."), "refresh token must not be a JWT");
    assert.strictEqual(Buffer.from(refreshToken, "base64url").length, 32);
    assert.notStrictEqual(tokens.hashRefreshToken(refreshToken), refreshToken);
    assert.strictEqual(Session.docs[0].tokenHash, tokens.hashRefreshToken(refreshToken));
    assert.ok(!JSON.stringify(Session.docs[0]).includes(refreshToken), "raw token must not be stored");
    const second = tokens.generateRefreshToken();
    assert.notStrictEqual(second.token, refreshToken);
  });

  await test("pre-session 7-day tokens, OAuth codes and foreign tokens are rejected", () => {
    const legacy = jwt.sign({ id: "u1", role: "participant", purpose: "auth" }, process.env.JWT_SECRET, { expiresIn: "7d" });
    assert.deepStrictEqual(tokens.verifyAccessToken(legacy), { ok: false, reason: "invalid" });

    const oauthCode = jwt.sign({ purpose: "oauth_code", id: "u1", jti: "x" }, process.env.JWT_SECRET, {
      expiresIn: "2m",
      issuer: tokens.ISSUER,
      audience: tokens.AUDIENCE,
    });
    assert.strictEqual(tokens.verifyAccessToken(oauthCode).ok, false);

    const foreign = jwt.sign({ id: "u1", typ: "access", purpose: "auth", sid: "s1" }, "another-secret", {
      issuer: tokens.ISSUER,
      audience: tokens.AUDIENCE,
    });
    assert.strictEqual(tokens.verifyAccessToken(foreign).ok, false);

    const wrongAudience = jwt.sign({ id: "u1", typ: "access", purpose: "auth", sid: "s1" }, process.env.JWT_SECRET, {
      issuer: tokens.ISSUER,
      audience: "someone-else",
    });
    assert.strictEqual(tokens.verifyAccessToken(wrongAudience).ok, false);

    const expired = jwt.sign({ id: "u1", typ: "access", purpose: "auth", sid: "s1" }, process.env.JWT_SECRET, {
      issuer: tokens.ISSUER,
      audience: tokens.AUDIENCE,
      expiresIn: "-1s",
    });
    assert.deepStrictEqual(tokens.verifyAccessToken(expired), { ok: false, reason: "expired" });
    assert.strictEqual(tokens.verifyAccessToken("").ok, false);
    assert.strictEqual(tokens.verifyAccessToken(null).ok, false);
  });

  console.log("\n═══ Refresh cookie and CSRF guard ═══\n");

  await test("the refresh cookie is HttpOnly, scoped to /api/auth and not readable by script", () => {
    const options = cookies.cookieOptions();
    assert.strictEqual(options.httpOnly, true);
    assert.strictEqual(options.sameSite, "lax");
    assert.strictEqual(options.path, "/api/auth");
    assert.ok(options.maxAge >= 24 * 60 * 60 * 1000);
    const header = [];
    const res = { cookie: (name, value, opts) => header.push(`${name}=${value}; HttpOnly; Path=${opts.path}; SameSite=${opts.sameSite}`) };
    cookies.setRefreshCookie(res, "abc");
    assert.match(header[0], /^eh_refresh=abc; HttpOnly; Path=\/api\/auth; SameSite=lax$/);
  });

  await test("cookie parsing tolerates whitespace, encoding and junk", () => {
    assert.deepStrictEqual(cookies.parseCookies("a=1; eh_refresh=tok%2Fen; b=2"), { a: "1", eh_refresh: "tok/en", b: "2" });
    assert.deepStrictEqual(cookies.parseCookies("novalue; =x; c=3"), { c: "3" });
    assert.deepStrictEqual(cookies.parseCookies(undefined), {});
    assert.strictEqual(cookies.readRefreshCookie({ headers: { cookie: "eh_refresh=xyz" } }), "xyz");
    assert.strictEqual(cookies.readRefreshCookie({ headers: {} }), null);
  });

  await test("requireSameOrigin accepts the app origin with the header and refuses everything else", () => {
    const run = (headers) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      let nexted = false;
      cookies.requireSameOrigin({ headers }, res, () => { nexted = true; });
      return { nexted, status: res.statusCode, code: res.body?.code };
    };
    assert.deepStrictEqual(run({ origin: "https://eventhub.aynam.in", "x-requested-with": "XMLHttpRequest" }), { nexted: true, status: 200, code: undefined });
    assert.deepStrictEqual(run({ origin: "https://www.eventhub.aynam.in", "x-requested-with": "XMLHttpRequest" }), { nexted: true, status: 200, code: undefined });
    assert.strictEqual(run({ origin: "https://evil.example", "x-requested-with": "XMLHttpRequest" }).code, "CSRF_ORIGIN");
    assert.strictEqual(run({ origin: "http://eventhub.aynam.in", "x-requested-with": "XMLHttpRequest" }).code, "CSRF_ORIGIN");
    assert.strictEqual(run({ "x-requested-with": "XMLHttpRequest" }).nexted, true); // non-browser client, no Origin
    assert.strictEqual(run({ origin: "https://eventhub.aynam.in" }).code, "CSRF_HEADER");
    assert.strictEqual(run({}).code, "CSRF_HEADER");
  });

  console.log("\n═══ Session lifecycle ═══\n");

  let rotated;
  await test("rotation issues a new pair and marks the old token replaced", async () => {
    rotated = await sessions.rotateSession(refreshToken, { userAgent: "jest", ip: "1.2.3.4" });
    assert.notStrictEqual(rotated.refreshToken, refreshToken);
    assert.strictEqual(rotated.session.familyId, session.familyId);
    assert.strictEqual(jwt.decode(rotated.accessToken).sid, String(rotated.session._id));
    const old = Session.docs.find((d) => d._id === session._id);
    assert.strictEqual(old.replacedBy, tokens.hashRefreshToken(rotated.refreshToken));
    assert.strictEqual(old.revokedAt, null, "a replaced token is kept, not revoked, so a replay is detectable");
    assert.strictEqual(await sessions.isSessionActive(session._id), true, "access tokens minted before rotation stay valid");
    assert.strictEqual(await sessions.isSessionActive(rotated.session._id), true);
  });

  await test("the newest token rotates again, and an empty token is refused", async () => {
    const third = await sessions.rotateSession(rotated.refreshToken, { userAgent: "jest", ip: "1.2.3.4" });
    assert.notStrictEqual(third.refreshToken, rotated.refreshToken);
    assert.strictEqual(third.session.familyId, session.familyId);
    assert.strictEqual(Session.docs.filter((d) => d.familyId === session.familyId && !d.replacedBy).length, 1, "one live token per family");
    await expectSessionError(() => sessions.rotateSession(""), "NO_REFRESH_TOKEN");
    assert.strictEqual(await sessions.isSessionActive("nope"), false);
  });

  let replayToken;
  await test("replaying the replaced token inside the grace window is a benign race", async () => {
    replayToken = refreshToken; // replaced a moment ago
    await expectSessionError(() => sessions.rotateSession(replayToken), "REFRESH_SUPERSEDED");
    assert.strictEqual(Session.docs.filter((d) => d.revokedAt).length, 0, "nothing is revoked for a benign race");
    assert.strictEqual(users.get("u1").tokenVersion, 0);
  });

  await test("replaying it later revokes the whole family and every access token", async () => {
    const replaced = Session.docs.find((d) => d.tokenHash === tokens.hashRefreshToken(replayToken));
    replaced.updatedAt = new Date(Date.now() - 60_000); // outside the grace window
    await expectSessionError(() => sessions.rotateSession(replayToken), "REFRESH_TOKEN_REUSE");
    const family = Session.docs.filter((d) => d.familyId === session.familyId);
    assert.ok(family.length >= 2);
    assert.ok(family.every((d) => d.revokedAt && d.revokeReason === "refresh_token_reuse"));
    assert.strictEqual(users.get("u1").tokenVersion, 1, "tokenVersion bumped: old access tokens die");
    assert.strictEqual(await sessions.isSessionActive(session._id), false);
    await expectSessionError(() => sessions.rotateSession(replayToken), "REFRESH_TOKEN_REUSE");
  });

  await test("a second tab that raced the rotation resumes the successor session", async () => {
    const u7 = newUser("u7");
    const first = await sessions.issueSession(u7, { userAgent: "tab-a" });
    const second = await sessions.rotateSession(first.refreshToken, { userAgent: "tab-b" });
    const before = Session.docs.filter((d) => d.familyId === first.session.familyId).length;

    const resumed = await sessions.resumeSupersededSession(first.refreshToken);
    assert.ok(resumed, "the racing caller gets an answer");
    assert.strictEqual(String(resumed.session._id), String(second.session._id), "it resumes the live successor");
    assert.strictEqual(jwt.decode(resumed.accessToken).sid, String(second.session._id));
    assert.strictEqual(tokens.verifyAccessToken(resumed.accessToken).ok, true);
    assert.strictEqual(resumed.refreshToken, undefined, "nothing is rotated, so there is no second cookie");
    const after = Session.docs.filter((d) => d.familyId === first.session.familyId);
    assert.strictEqual(after.length, before, "no extra session row");
    assert.strictEqual(after.find((d) => d._id === second.session._id).replacedBy, null, "the successor stays live");
    assert.ok(after.every((d) => !d.revokedAt), "a benign race revokes nothing");
    assert.strictEqual(u7.tokenVersion, 0);
  });

  await test("resuming is refused once the chain moved on, the window passed or the session ended", async () => {
    const u8 = newUser("u8");
    const first = await sessions.issueSession(u8);
    const second = await sessions.rotateSession(first.refreshToken);
    const third = await sessions.rotateSession(second.refreshToken); // the chain rotated again
    assert.strictEqual(await sessions.resumeSupersededSession(first.refreshToken), null, "its successor is no longer live");
    const resumedThird = await sessions.resumeSupersededSession(second.refreshToken);
    assert.strictEqual(String(resumedThird.session._id), String(third.session._id), "only the newest hop can be resumed");
    assert.strictEqual(await sessions.resumeSupersededSession("garbage"), null);
    assert.strictEqual(await sessions.resumeSupersededSession(""), null);
    assert.strictEqual(await sessions.resumeSupersededSession(null), null);
    assert.strictEqual(u8.tokenVersion, 0, "a refused resume is not treated as token reuse");

    const u9 = newUser("u9");
    const stale = await sessions.issueSession(u9);
    await sessions.rotateSession(stale.refreshToken);
    Session.docs.find((d) => d._id === stale.session._id).updatedAt = new Date(Date.now() - 60_000);
    assert.strictEqual(await sessions.resumeSupersededSession(stale.refreshToken), null, "outside the grace window");

    const u10 = newUser("u10");
    const ended = await sessions.issueSession(u10);
    await sessions.rotateSession(ended.refreshToken);
    await sessions.revokeByRefreshToken(ended.refreshToken, "logout");
    assert.strictEqual(await sessions.resumeSupersededSession(ended.refreshToken), null, "a revoked family cannot be resumed");

    const u11 = newUser("u11");
    const restricted = await sessions.issueSession(u11);
    await sessions.rotateSession(restricted.refreshToken);
    u11.bannedAt = new Date();
    assert.strictEqual(await sessions.resumeSupersededSession(restricted.refreshToken), null, "a banned account cannot be resumed");
  });

  await test("unknown, missing, revoked and expired tokens are refused", async () => {
    await expectSessionError(() => sessions.rotateSession(null), "NO_REFRESH_TOKEN");
    await expectSessionError(() => sessions.rotateSession(""), "NO_REFRESH_TOKEN");
    await expectSessionError(() => sessions.rotateSession(crypto.randomBytes(32).toString("base64url")), "INVALID_REFRESH_TOKEN");

    const u2 = newUser("u2");
    const issued = await sessions.issueSession(u2);
    await sessions.revokeByRefreshToken(issued.refreshToken, "logout");
    await expectSessionError(() => sessions.rotateSession(issued.refreshToken), "SESSION_REVOKED");

    const u3 = newUser("u3");
    const shortLived = await sessions.issueSession(u3);
    Session.docs.find((d) => d._id === shortLived.session._id).expiresAt = new Date(Date.now() - 1000);
    await expectSessionError(() => sessions.rotateSession(shortLived.refreshToken), "REFRESH_TOKEN_EXPIRED");
  });

  await test("a banned or suspended account cannot refresh", async () => {
    const u4 = newUser("u4");
    const issued = await sessions.issueSession(u4);
    u4.suspendedAt = new Date();
    await expectSessionError(() => sessions.rotateSession(issued.refreshToken), "ACCOUNT_RESTRICTED");
    assert.ok(Session.docs.filter((d) => String(d.userId) === "u4").every((d) => d.revokedAt));

    users.delete("u5");
    const u5 = newUser("u5");
    const orphan = await sessions.issueSession(u5);
    users.delete("u5");
    await expectSessionError(() => sessions.rotateSession(orphan.refreshToken), "USER_NOT_FOUND");
  });

  await test("logout ends one device; logout-all ends the rest and keeps the caller", async () => {
    const u6 = newUser("u6");
    const phone = await sessions.issueSession(u6, { userAgent: "phone" });
    const laptop = await sessions.issueSession(u6, { userAgent: "laptop" });
    const tablet = await sessions.issueSession(u6, { userAgent: "tablet" });

    assert.strictEqual(await sessions.revokeByRefreshToken(phone.refreshToken), true);
    assert.strictEqual(await sessions.revokeByRefreshToken(phone.refreshToken), true, "idempotent");
    assert.strictEqual(await sessions.revokeByRefreshToken("garbage"), false);
    assert.strictEqual(await sessions.isSessionActive(phone.session._id), false);
    assert.strictEqual(await sessions.isSessionActive(laptop.session._id), true);

    const count = await sessions.revokeAllForUser("u6", "logout_all", { exceptFamilyId: laptop.session.familyId });
    assert.strictEqual(count, 1);
    assert.strictEqual(await sessions.isSessionActive(tablet.session._id), false);
    assert.strictEqual(await sessions.isSessionActive(laptop.session._id), true);

    const listed = await sessions.listSessions("u6");
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].userAgent, "laptop");

    assert.strictEqual(await sessions.revokeById("u6", laptop.session._id), true);
    assert.strictEqual(await sessions.revokeById("u6", "someone-elses-session"), false);
    assert.strictEqual((await sessions.listSessions("u6")).length, 0);
  });

  await test("a one-time code cannot be spent twice", async () => {
    assert.strictEqual(await sessions.consumeOneTimeCode("code-1", 60_000, "oauth_code"), true);
    assert.strictEqual(await sessions.consumeOneTimeCode("code-1", 60_000, "oauth_code"), false);
    assert.strictEqual(await sessions.consumeOneTimeCode("code-2", 60_000, "oauth_code"), true);
  });

  console.log("\n═══ Wiring ═══\n");

  const fs = require("fs");
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

  await test("sign-in, OAuth exchange and the session routes are wired to the session service", () => {
    const auth = read("controllers/auth.controller.js");
    const google = read("routes/google.routes.js");
    const routes = read("routes/auth.routes.js");
    assert.ok(auth.includes("sessionService.issueSession(user, requestMeta(req))") && auth.includes("setRefreshCookie(res, refreshToken)"), "login issues a session and sets the cookie");
    assert.ok(!auth.includes("expiresIn: process.env.JWT_EXPIRES_IN || '7d'"), "no 7-day token is minted any more");
    for (const handler of ["refresh", "logout", "logoutAll", "listSessions", "revokeSession"]) {
      assert.ok(auth.includes(`exports.${handler} = async`), `controller exports ${handler}`);
    }
    assert.ok(google.includes("sessionService.issueSession") && google.includes("consumeOneTimeCode"), "OAuth exchange issues a session and burns the code");
    assert.ok(auth.includes("sessionService.resumeSupersededSession(presented)"), "a racing refresh resumes instead of logging out");
    assert.ok(
      auth.indexOf("REFRESH_SUPERSEDED") < auth.indexOf("clearRefreshCookie(res);", auth.indexOf("exports.refresh")),
      "the cookie is not cleared on the superseded branch"
    );
    assert.ok(auth.includes("res.status(409)"), "an unresolvable race asks the client to retry");
    assert.match(routes, /router\.post\('\/refresh',[^\n]*requireSameOrigin/);
    assert.match(routes, /router\.post\('\/logout',[^\n]*requireSameOrigin/);
    assert.match(routes, /router\.post\('\/logout-all',[^\n]*requireAuth/);
    assert.match(routes, /router\.get\('\/sessions',[^\n]*requireAuth/);
    assert.match(routes, /router\.delete\('\/sessions\/:id',[^\n]*requireAuth/);
  });

  await test("every authentication path verifies through verifyAccessToken", () => {
    for (const file of ["middleware/auth.middleware.js", "middleware/socket-auth.middleware.js"]) {
      const source = read(file);
      assert.ok(source.includes("verifyAccessToken"), `${file} uses the shared verifier`);
      assert.ok(!/jwt\.verify\(/.test(source), `${file} must not verify tokens ad hoc`);
      // `sessionAuthState` is the same liveness check plus the second-factor
      // flag, in one read; both are accepted.
      assert.ok(
        source.includes("isSessionActive") || source.includes("sessionAuthState"),
        `${file} honours per-device revocation`
      );
    }
  });

  console.log(`\n  SESSION SECURITY: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("session selftest crashed:", err);
  process.exit(1);
});
