/**
 * THE EDGES — the limiter switch, the address key, and the API's own headers.
 *
 *   node tests/edge-security.selftest.js
 *
 * Three things that are easy to get wrong and invisible when they are:
 *
 *   1. RATE_LIMIT_DISABLED must not be able to switch the limiters off in
 *      production.
 *   2. Every key derived from an address must be the NETWORK, so a client
 *      with an IPv6 prefix cannot buy a new budget by picking a new address.
 *   3. The API origin must send a Content-Security-Policy that allows nothing.
 *
 * The limiters exercised are the real ones (config/rate-limits.js over the
 * shared sliding window, in memory).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";
process.env.RATE_LIMIT_DISABLED = "1";
process.env.RATE_LIMIT_AUTH_PASSWORD_LIMIT = "3";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const assert = require("assert");
const fs = require("fs");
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

/* ── in-memory doubles for the abuse service ────────────────────────────── */
const restrictions = [];
const matches = (doc, filter) => {
  if (filter.active !== undefined && doc.active !== filter.active) return false;
  if (filter.category !== undefined && doc.category !== filter.category) return false;
  if (filter.expiresAt && filter.expiresAt.$gt && !(doc.expiresAt > filter.expiresAt.$gt)) return false;
  if (filter.createdAt && filter.createdAt.$gte && !(doc.createdAt >= filter.createdAt.$gte)) return false;
  if (filter.ip !== undefined && doc.ip !== filter.ip) return false;
  if (filter.network !== undefined && doc.network !== filter.network) return false;
  if (filter.$or && !filter.$or.some((clause) => matches(doc, clause))) return false;
  return true;
};
const IpRestriction = {
  create: async (data) => {
    const doc = { _id: `r${restrictions.length}`, createdAt: new Date(), ...data };
    restrictions.push(doc);
    return doc;
  },
  findOne: (filter) => ({ lean: async () => restrictions.find((doc) => matches(doc, filter)) || null }),
  find: (filter) => ({ lean: async () => restrictions.filter((doc) => matches(doc, filter)) }),
  updateMany: async () => ({ modifiedCount: 0 }),
};
const stubs = new Map([
  [path.join(__dirname, "../models/ipRestriction.model.js"), { IpRestriction }],
  [path.join(__dirname, "../models/moderationAuditLog.model.js"), { ModerationAuditLog: { create: async () => ({}) } }],
]);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (stubs.has(resolved)) return stubs.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};

const express = require("express");
const helmet = require("helmet");
const request = require("supertest");
const rateLimits = require("../config/rate-limits");
const { ipKey } = require("../utils/ip-key");
const abuse = require("../services/abuse.service");
const { apiHelmetOptions } = require("../config/security-headers");

/** A tiny app behind one trusted proxy, with one real limiter in front. */
function limitedApp(domain, keyGenerator) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(rateLimits.createLimiter(domain, keyGenerator ? { keyGenerator } : {}));
  app.get("/ping", (_req, res) => res.json({ ok: true }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ success: false, code: err.code }));
  return app;
}
const ping = (app, ip) => request(app).get("/ping").set("X-Forwarded-For", ip);

(async () => {
  console.log("\n═══ The limiter switch ═══\n");

  await test("RATE_LIMIT_DISABLED=1 switches the limiters off outside production", async () => {
    assert.strictEqual(rateLimits.isRateLimitingDisabled(), true);
    const app = limitedApp("AUTH_PASSWORD");
    for (let i = 0; i < 8; i += 1) {
      assert.strictEqual((await ping(app, "203.0.113.10")).status, 200, `request ${i + 1}`);
    }
  });

  await test("the same flag in production is ignored — and says so", async () => {
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(" "));
    const app = limitedApp("AUTH_PASSWORD");
    process.env.NODE_ENV = "production";
    try {
      assert.strictEqual(rateLimits.isRateLimitingDisabled(), false);
      for (let i = 0; i < 3; i += 1) {
        assert.strictEqual((await ping(app, "203.0.113.20")).status, 200, `request ${i + 1}`);
      }
      const refused = await ping(app, "203.0.113.20");
      assert.strictEqual(refused.status, 429, "the fourth request is limited");
      assert.strictEqual(refused.body.code, "RATE_LIMITED");
      assert.strictEqual(rateLimits.isRateLimitingDisabled(), false, "still off, request after request");
    } finally {
      process.env.NODE_ENV = "test";
      console.error = originalError;
    }
    assert.strictEqual(errors.length, 1, "one warning, not one per request");
    assert.match(errors[0], /RATE_LIMIT_DISABLED=1 is IGNORED/);
  });

  await test("without the flag the limiters are on everywhere", async () => {
    delete process.env.RATE_LIMIT_DISABLED;
    try {
      assert.strictEqual(rateLimits.isRateLimitingDisabled(), false);
      const app = limitedApp("AUTH_PASSWORD");
      for (let i = 0; i < 3; i += 1) assert.strictEqual((await ping(app, "203.0.113.30")).status, 200);
      assert.strictEqual((await ping(app, "203.0.113.30")).status, 429);
    } finally {
      process.env.RATE_LIMIT_DISABLED = "1";
    }
  });

  console.log("\n═══ The address key ═══\n");

  await test("an IPv6 address is keyed by its /56", () => {
    assert.strictEqual(ipKey("2001:db8:abcd:1234:5678::1"), "2001:db8:abcd:1200::/56");
    assert.strictEqual(ipKey("2001:db8:abcd:1234:ffff::9"), ipKey("2001:db8:abcd:1234:5678::1"));
    assert.notStrictEqual(ipKey("2001:db8:abcd:1300::1"), ipKey("2001:db8:abcd:1234::1"));
    assert.strictEqual(ipKey("203.0.113.5"), "203.0.113.5");
    assert.strictEqual(ipKey("::ffff:203.0.113.5"), "203.0.113.5", "IPv4-mapped is the IPv4 address");
    assert.strictEqual(ipKey("fe80::1%eth0"), "fe80::/56");
  });

  await test("an address that is not an address never throws", () => {
    for (const value of ["", "   ", "unknown", "not-an-ip", "/tmp/socket", "2001:db8:::1", null, undefined, 42, {}]) {
      const key = ipKey(value);
      assert.strictEqual(typeof key, "string", String(value));
      assert.ok(key.length > 0, String(value));
    }
    assert.strictEqual(ipKey("not-an-ip"), ipKey("not-an-ip"), "and is stable");
  });

  await test("the HTTP limiter: a new address in the same /56 does not buy a new budget", async () => {
    delete process.env.RATE_LIMIT_DISABLED;
    try {
      const app = limitedApp("AUTH_PASSWORD", rateLimits.defaultKeyGenerator);
      for (let i = 0; i < 3; i += 1) {
        assert.strictEqual((await ping(app, "2001:db8:abcd:1234::1")).status, 200, `request ${i + 1}`);
      }
      assert.strictEqual((await ping(app, "2001:db8:abcd:1234:9999::2")).status, 429, "same network: refused");
      assert.strictEqual((await ping(app, "2001:db8:abcd:1300::1")).status, 200, "another network: allowed");
      assert.strictEqual((await ping(app, "203.0.113.77")).status, 200, "an IPv4 client: allowed");
    } finally {
      process.env.RATE_LIMIT_DISABLED = "1";
    }
  });

  await test("a signed-in user is counted by account, whatever address they use", () => {
    const key = rateLimits.defaultKeyGenerator({ user: { id: "u-1" }, ip: "2001:db8:abcd:1234::1" });
    assert.strictEqual(key, "u:u-1");
  });

  console.log("\n═══ Restrictions and counters ═══\n");

  await test("a restriction on one IPv6 address holds for the rest of its /56", async () => {
    const created = await abuse.createIpRestriction({ ip: "2001:db8:abcd:1234::1", reason: "abuse from one host" });
    assert.strictEqual(created.network, "2001:db8:abcd:1200::/56");
    assert.strictEqual((await abuse.isIpRestricted("2001:db8:abcd:1234::1")).restricted, true, "the address itself");
    assert.strictEqual((await abuse.isIpRestricted("2001:db8:abcd:1234:ffff::7")).restricted, true, "a new address in the same /56");
    assert.strictEqual((await abuse.isIpRestricted("2001:db8:abcd:1300::1")).restricted, false, "a different /56");
    assert.strictEqual((await abuse.isIpRestricted("203.0.113.5")).restricted, false, "an IPv4 client");
  });

  await test("an expired restriction no longer applies", async () => {
    await abuse.createIpRestriction({ ip: "198.51.100.9", reason: "temporary", expiresInMs: -1000 });
    assert.strictEqual((await abuse.isIpRestricted("198.51.100.9")).restricted, false);
  });

  await test("an IPv4 restriction does not spill onto its neighbours", async () => {
    await abuse.createIpRestriction({ ip: "192.0.2.10", reason: "one IPv4 host" });
    assert.strictEqual((await abuse.isIpRestricted("192.0.2.10")).restricted, true);
    assert.strictEqual((await abuse.isIpRestricted("192.0.2.11")).restricted, false);
  });

  await test("abuse counters are kept per network", async () => {
    const args = { action: "report", limit: 1, windowMs: 60_000, userId: "u-1" };
    // A /56 ends half-way through the fourth group: 5:100:… and 5:1ff:… are
    // the same network, 5:200:… is the next one.
    const first = await abuse.checkAbuse({ ...args, ip: "2001:db8:5:100::1" });
    const second = await abuse.checkAbuse({ ...args, ip: "2001:db8:5:1ff:ffff::2" });
    const elsewhere = await abuse.checkAbuse({ ...args, ip: "2001:db8:5:200::1" });
    assert.strictEqual(first.exceeded, false);
    assert.strictEqual(second.exceeded, true, "a new address in the same /56 is the same counter");
    assert.strictEqual(elsewhere.exceeded, false, "a different /56 is a different counter");
  });

  await test("getClientNetwork reads the request the same way", () => {
    assert.strictEqual(abuse.getClientNetwork({ ip: "2001:db8:abcd:1234::1" }), "2001:db8:abcd:1200::/56");
    assert.strictEqual(abuse.getClientNetwork({ socket: { remoteAddress: "203.0.113.5" } }), "203.0.113.5");
    assert.strictEqual(abuse.getClientNetwork({}), "unknown");
  });

  console.log("\n═══ The API's own headers ═══\n");

  await test("the API origin allows nothing to run", async () => {
    const app = express();
    app.use(helmet(apiHelmetOptions()));
    app.get("/x", (_req, res) => res.json({ ok: true }));
    const res = await request(app).get("/x");
    assert.strictEqual(res.headers["content-security-policy"], "default-src 'none';base-uri 'none';form-action 'none';frame-ancestors 'none'");
    assert.strictEqual(res.headers["x-content-type-options"], "nosniff");
    assert.strictEqual(res.headers["x-frame-options"], "SAMEORIGIN");
    assert.strictEqual(res.headers["referrer-policy"], "no-referrer");
    assert.match(res.headers["strict-transport-security"], /max-age=63072000/);
    assert.strictEqual(res.headers["cross-origin-resource-policy"], "cross-origin", "posters are embedded by the frontend");
    assert.strictEqual(res.headers["x-powered-by"], undefined);
  });

  await test("the public /uploads mount is behind the same production switch as the disk provider", () => {
    const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
    const guard = source.indexOf("localUploadsAllowed");
    const mount = source.indexOf("express.static(uploadsDir");
    assert.ok(guard !== -1 && mount !== -1, "both are present");
    assert.ok(guard < mount, "the guard comes first");
    const between = source.slice(guard, mount);
    assert.match(between, /NODE_ENV !== 'production' \|\| process\.env\.ALLOW_LOCAL_UPLOADS === '1'/);
    assert.match(between, /if \(localUploadsAllowed\)/);
  });

  Module._load = originalLoad;

  console.log(`\n  EDGE SECURITY: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("edge security selftest crashed:", err);
  process.exit(1);
});
