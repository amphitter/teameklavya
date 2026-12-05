/**
 * MFA PRIMITIVES — TOTP, the secret box, recovery codes, and the wiring.
 *
 *   node tests/mfa.selftest.js
 *
 * No database, no HTTP: everything here is a pure function or a static check
 * that a guard is still where it was put. The end-to-end behaviour (challenge,
 * burn, replay, gate) is in tests/mfa-flow.selftest.js.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
delete process.env.MFA_ENCRYPTION_KEY;
delete process.env.AUTH_TOKEN_SECRET;

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const totp = require("../utils/totp");
const box = require("../utils/secret-box");
const { hashSecret, isDigest } = require("../utils/secret-hash");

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

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const RFC_SECRET = totp.base32Encode(Buffer.from("12345678901234567890"));

(async () => {
  console.log("\n═══ TOTP against the published vectors ═══\n");

  await test("RFC 4226 HOTP vectors (counter 0–9)", () => {
    const expected = [
      "755224", "287082", "359152", "969429", "338314",
      "254676", "287922", "162583", "399871", "520489",
    ];
    expected.forEach((code, counter) => {
      assert.strictEqual(totp.hotp(RFC_SECRET, counter), code, `counter ${counter}`);
    });
  });

  await test("RFC 6238 TOTP vectors (SHA-1, 8 digits, 30 s)", () => {
    const vectors = [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
      [20000000000, "65353130"],
    ];
    for (const [seconds, expected] of vectors) {
      const got = totp.totp(RFC_SECRET, { timestamp: seconds * 1000, digits: 8 });
      assert.strictEqual(got, expected, `t=${seconds}`);
    }
  });

  await test("a code is six digits, zero-padded", () => {
    for (let i = 0; i < 200; i += 1) {
      assert.match(totp.totp(totp.generateSecret(), { timestamp: i * 30_000 }), /^\d{6}$/);
    }
  });

  console.log("\n═══ Base32 ═══\n");

  await test("round-trips every byte value", () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    assert.ok(totp.base32Decode(totp.base32Encode(bytes)).equals(bytes));
  });

  await test("tolerates lowercase, spaces, dashes and padding — as apps show it", () => {
    const secret = totp.generateSecret();
    const spaced = secret.toLowerCase().replace(/(.{4})/g, "$1 ").trim();
    assert.ok(totp.base32Decode(spaced).equals(totp.base32Decode(secret)));
    assert.ok(totp.base32Decode(`${secret}====`).equals(totp.base32Decode(secret)));
  });

  await test("rejects characters outside the alphabet", () => {
    assert.throws(() => totp.base32Decode("ABC1"), /Invalid base32/);
    assert.throws(() => totp.base32Decode(""), /Empty/);
  });

  await test("a generated secret carries 160 bits", () => {
    const secret = totp.generateSecret();
    assert.strictEqual(totp.base32Decode(secret).length, 20);
    assert.notStrictEqual(secret, totp.generateSecret());
  });

  console.log("\n═══ Verifying a code ═══\n");

  const secret = totp.generateSecret();
  const now = 1_700_000_000_000;

  await test("accepts the current step and one step either side", () => {
    assert.strictEqual(totp.verifyTotp(secret, totp.totp(secret, { timestamp: now }), { timestamp: now }), totp.stepFor(now));
    assert.strictEqual(
      totp.verifyTotp(secret, totp.totp(secret, { timestamp: now - 30_000 }), { timestamp: now }),
      totp.stepFor(now) - 1
    );
    assert.strictEqual(
      totp.verifyTotp(secret, totp.totp(secret, { timestamp: now + 30_000 }), { timestamp: now }),
      totp.stepFor(now) + 1
    );
  });

  await test("refuses two steps away — the window is not a licence to be sloppy", () => {
    assert.strictEqual(totp.verifyTotp(secret, totp.totp(secret, { timestamp: now - 60_000 }), { timestamp: now }), null);
    assert.strictEqual(totp.verifyTotp(secret, totp.totp(secret, { timestamp: now + 60_000 }), { timestamp: now }), null);
  });

  await test("returns the step it matched, so a code can be marked as spent", () => {
    const step = totp.verifyTotp(secret, totp.totp(secret, { timestamp: now }), { timestamp: now });
    assert.strictEqual(typeof step, "number");
    assert.ok(step > totp.stepFor(now) - 2 && step < totp.stepFor(now) + 2);
  });

  await test("refuses anything that is not six digits", () => {
    for (const bad of ["", "12345", "1234567", "12ab56", null, undefined, 123456, {}, "  "]) {
      assert.strictEqual(totp.verifyTotp(secret, bad, { timestamp: now }), null, JSON.stringify(bad));
    }
  });

  await test("ignores the spaces an app puts in the code", () => {
    const code = totp.totp(secret, { timestamp: now });
    assert.notStrictEqual(totp.verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, { timestamp: now }), null);
  });

  await test("a wrong code and a wrong secret are both refused", () => {
    const code = totp.totp(secret, { timestamp: now });
    const wrong = code === "000000" ? "111111" : "000000";
    assert.strictEqual(totp.verifyTotp(secret, wrong, { timestamp: now }), null);
    assert.strictEqual(totp.verifyTotp(totp.generateSecret(), code, { timestamp: now }), null);
  });

  await test("the otpauth URI carries what an authenticator needs", () => {
    const url = totp.otpauthUrl({ secret, accountName: "ada@example.com", issuer: "EventHub" });
    assert.ok(url.startsWith("otpauth://totp/"), url);
    const parsed = new URL(url);
    assert.strictEqual(parsed.searchParams.get("secret"), secret);
    assert.strictEqual(parsed.searchParams.get("issuer"), "EventHub");
    assert.strictEqual(parsed.searchParams.get("algorithm"), "SHA1");
    assert.strictEqual(parsed.searchParams.get("digits"), "6");
    assert.strictEqual(parsed.searchParams.get("period"), "30");
    assert.ok(decodeURIComponent(parsed.pathname).includes("ada@example.com"));
  });

  console.log("\n═══ The secret at rest ═══\n");

  await test("seals and opens a secret", () => {
    const sealed = box.encryptSecret(secret);
    assert.notStrictEqual(sealed, secret);
    assert.ok(!sealed.includes(secret), "the plaintext is not inside the ciphertext");
    assert.strictEqual(box.decryptSecret(sealed), secret);
  });

  await test("a fresh IV every time: two seals of one secret differ", () => {
    assert.notStrictEqual(box.encryptSecret(secret), box.encryptSecret(secret));
  });

  await test("tampering is detected, not decrypted", () => {
    const sealed = box.encryptSecret(secret);
    const [, iv, tag, data] = sealed.split(":");
    assert.strictEqual(box.decryptSecret(["v1", iv, tag, `${data.slice(0, -2)}AA`].join(":")), null);
    assert.strictEqual(box.decryptSecret(["v1", iv, `${tag.slice(0, -2)}AA`, data].join(":")), null);
  });

  await test("a different key cannot open it, and returns null instead of throwing", () => {
    const sealed = box.encryptSecret(secret);
    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "test-only-rotated-key";
    assert.strictEqual(box.decryptSecret(sealed), null);
    process.env.JWT_SECRET = previous;
    assert.strictEqual(box.decryptSecret(sealed), secret);
  });

  await test("garbage in, null out", () => {
    for (const bad of ["", "not-sealed", "v9:a:b:c", null, undefined, 42]) {
      assert.strictEqual(box.decryptSecret(bad), null, JSON.stringify(bad));
    }
  });

  console.log("\n═══ Recovery codes ═══\n");

  const mfa = require("../services/mfa.service");

  await test("ten codes, ten characters, no look-alike characters", () => {
    const codes = mfa.generateBackupCodes();
    assert.strictEqual(codes.length, 10);
    for (const code of codes) {
      assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/, code);
      assert.ok(!/[IO01]/.test(code), `${code} has a look-alike character`);
    }
    assert.strictEqual(new Set(codes).size, 10, "all different");
    assert.notDeepStrictEqual(mfa.generateBackupCodes(), codes);
  });

  await test("normalising ignores case, dashes and spaces", () => {
    const [code] = mfa.generateBackupCodes();
    const bare = code.replace("-", "");
    assert.strictEqual(mfa.normalizeBackupCode(code), bare);
    assert.strictEqual(mfa.normalizeBackupCode(code.toLowerCase()), bare);
    assert.strictEqual(mfa.normalizeBackupCode(` ${code.replace("-", " ")} `), bare);
    assert.strictEqual(mfa.normalizeBackupCode(""), "");
  });

  await test("a recovery code is stored as a keyed digest", () => {
    const [code] = mfa.generateBackupCodes();
    const digest = hashSecret(mfa.normalizeBackupCode(code));
    assert.ok(isDigest(digest));
    assert.ok(!digest.includes(mfa.normalizeBackupCode(code)));
  });

  console.log("\n═══ Wiring ═══\n");

  await test("the hidden MFA fields are hidden", () => {
    const User = require("../models/user.model");
    for (const field of ["mfa.secret", "mfa.pendingSecret", "mfa.backupCodes", "mfa.lastStep"]) {
      assert.strictEqual(User.schema.path(field).selected, false, `${field} must be select:false`);
    }
    assert.notStrictEqual(User.schema.path("mfa.enabled").selected, false, "mfa.enabled is readable");
  });

  await test("a session records whether it answered the second factor", () => {
    const Session = require("../models/session.model");
    assert.ok(Session.schema.path("mfaVerifiedAt"), "mfaVerifiedAt");
    assert.ok(Session.schema.path("authMethod"), "authMethod");
  });

  await test("the access token says how the session authenticated", () => {
    const tokens = require("../utils/tokens");
    const user = { _id: "u1", role: "user", email: "a@b.c", tokenVersion: 0 };
    const plain = tokens.verifyAccessToken(tokens.signAccessToken(user, "s1")).payload;
    assert.deepStrictEqual(plain.amr, ["pwd"]);
    const oauth = tokens.verifyAccessToken(tokens.signAccessToken(user, "s1", { authMethod: "oauth" })).payload;
    assert.deepStrictEqual(oauth.amr, ["oauth"]);
    const verified = tokens.verifyAccessToken(tokens.signAccessToken(user, "s1", { mfaVerified: true })).payload;
    assert.deepStrictEqual(verified.amr, ["pwd", "mfa"]);
  });

  await test("rotation and resume keep the second-factor flag", () => {
    const source = read("services/session.service.js");
    assert.match(source, /mfaVerifiedAt: session\.mfaVerifiedAt/, "the successor inherits it");
    assert.match(source, /mfaVerified: Boolean\(session\.mfaVerifiedAt\)/, "and the token is signed from it");
  });

  await test("a password sign-in stops at the challenge when MFA is on", () => {
    const source = read("controllers/auth.controller.js");
    const login = source.slice(source.indexOf("exports.login"), source.indexOf("function sessionUserPayload"));
    assert.match(login, /mfaService\.createChallenge/, "login issues a challenge");
    const challengeBranch = login.slice(login.indexOf("mfaRequired"), login.indexOf("issueSession"));
    assert.ok(!challengeBranch.includes("issueSession"), "and no session is issued on that branch");
    assert.ok(!challengeBranch.includes("setRefreshCookie"), "and no refresh cookie");
  });

  await test("signing in with Google cannot skip the second factor", () => {
    const source = read("routes/google.routes.js");
    const branch = source.slice(
      source.indexOf("user.mfa && user.mfa.enabled"),
      source.indexOf("const { accessToken: token, refreshToken } = await sessionService.issueSession")
    );
    assert.ok(branch.includes("createChallenge"), "the branch issues a challenge");
    assert.ok(branch.includes("mfaRequired: true"), "and says so");
    assert.ok(!branch.includes("issueSession"), "and issues no session");
    assert.ok(!branch.includes("setRefreshCookie"), "and sets no refresh cookie");
    assert.ok(source.includes("authMethod: 'oauth'"), "a first-factor-only session is recorded as oauth");
  });

  await test("the auth routes expose enrolment, sign-in and management", () => {
    const routes = read("routes/auth.routes.js");
    for (const route of ["/mfa/login", "/mfa/status", "/mfa/setup", "/mfa/verify", "/mfa/disable", "/mfa/backup-codes"]) {
      assert.ok(routes.includes(`'${route}'`), route);
    }
    assert.match(routes, /router\.post\('\/mfa\/setup',[^]*requireAuth/);
    assert.match(routes, /router\.post\('\/mfa\/disable',[^]*requireAuth/);
    assert.match(routes, /router\.post\('\/mfa\/login',[^]*limiters\.authMfa/);
  });

  await test("the privileged gate is mounted where privilege lives", () => {
    const admin = read("routes/admin.routes.js");
    assert.match(admin, /adminGuard = \[[^\]]*requireMfaIfPrivileged\(\)/);
    const adminRoutes = admin.split("\n").filter((line) => /^router\.(get|post|put|patch|delete)\(/.test(line));
    assert.ok(adminRoutes.length >= 10);
    assert.ok(adminRoutes.every((line) => line.includes("...adminGuard")), "every admin route goes through the guard");
    assert.match(read("routes/moderation.routes.js"), /requireMfaIfPrivileged\(\)/);
    assert.match(read("routes/event.routes.js"), /requireMfaIfPrivileged\(\)/);
    assert.match(read("routes/organization.routes.js"), /requireMfaIfPrivileged\(\)/);
    assert.match(read("middleware/auth.middleware.js"), /evaluateAccess/, "every event-management route");
    assert.match(read("services/realtime.service.js"), /canManageEventVerified/, "and every live-session control");
    assert.ok(!/canManageEvent\(socket\.data\.user/.test(read("services/realtime.service.js")), "no control bypasses it");
  });

  await test("an admin can reset a locked-out user's second factor, and it is audited", () => {
    assert.match(read("routes/admin.routes.js"), /mfa-reset/);
    const source = read("controllers/admin.controller.js");
    assert.ok(source.includes("mfaService.resetForUser"));
    assert.ok(source.includes('action: "mfa_reset"'));
    assert.ok(source.includes("revokeAllForUser"), "every session of that account ends");
  });

  await test("the operator break-glass script exists and needs server access", () => {
    const source = read("scripts/reset-mfa.js");
    assert.ok(source.includes("MFA_RESET_EMAIL"));
    assert.ok(source.includes("MONGO_URI"));
  });

  await test("the environment variables are documented", () => {
    const env = read(".env.example");
    for (const name of [
      "MFA_ENCRYPTION_KEY",
      "MFA_CHALLENGE_TTL_SECONDS",
      "MFA_CHALLENGE_MAX_ATTEMPTS",
      "MFA_SETUP_TTL_SECONDS",
      "MFA_REQUIRE_PRIVILEGED",
      "MFA_ENFORCEMENT",
    ]) {
      assert.ok(env.includes(name), `${name} is in .env.example`);
    }
  });

  console.log(`\n  MFA PRIMITIVES: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("mfa selftest crashed:", err);
  process.exit(1);
});
