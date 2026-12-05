/**
 * ACCOUNT RECOVERY SELF-TEST — password-reset codes, reset tokens and
 * e-mail verification tokens.
 *
 *   node tests/account-recovery.selftest.js
 *
 * No database: the policy module is pure, and the controller is checked by
 * reading its source for the wiring that cannot be executed here.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
process.env.NODE_ENV = "test";

const assert = require("assert");
const fs = require("fs");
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

const secrets = require("../utils/secret-hash");
const recovery = require("../services/account-recovery.service");

const MINUTE = 60 * 1000;
const NOW = 1_800_000_000_000;
const freshUser = () => ({});

(async () => {
  console.log("\n═══ Keyed digests ═══\n");

  await test("a stored secret is a prefixed, keyed, deterministic digest", () => {
    const digest = secrets.hashSecret("042317");
    assert.match(digest, /^d1:[0-9a-f]{64}$/);
    assert.strictEqual(secrets.hashSecret("042317"), digest);
    assert.notStrictEqual(secrets.hashSecret("042318"), digest);
    assert.ok(secrets.isDigest(digest));
    assert.ok(!secrets.isDigest("042317"));
    assert.ok(!secrets.isDigest("d1:short"));
    assert.ok(!secrets.isDigest("a".repeat(64)), "a bare 64-char hex string is not ours");
  });

  await test("the digest depends on the server key, not only on the value", () => {
    const before = secrets.hashSecret("042317");
    const original = process.env.AUTH_TOKEN_SECRET;
    // Named as the test fixture it is, so the secret scanner recognises it.
    process.env.AUTH_TOKEN_SECRET = "test-only-digest-key";
    try {
      assert.notStrictEqual(secrets.hashSecret("042317"), before);
    } finally {
      if (original === undefined) delete process.env.AUTH_TOKEN_SECRET;
      else process.env.AUTH_TOKEN_SECRET = original;
    }
    assert.strictEqual(secrets.hashSecret("042317"), before);
  });

  await test("comparison accepts the right value and refuses everything else", () => {
    const digest = secrets.hashSecret("token-abc");
    assert.strictEqual(secrets.matchesStored("token-abc", digest), true);
    assert.strictEqual(secrets.matchesStored("token-abd", digest), false);
    assert.strictEqual(secrets.matchesStored("token-abc ", digest), false);
    assert.strictEqual(secrets.matchesStored("", digest), false);
    assert.strictEqual(secrets.matchesStored(null, digest), false);
    assert.strictEqual(secrets.matchesStored("token-abc", undefined), false);
    assert.strictEqual(secrets.matchesStored("token-abc", ""), false);
    assert.strictEqual(secrets.matchesStored(undefined, digest), false);
  });

  await test("a value written in the clear by an older release still verifies", () => {
    // An e-mail already in someone's inbox must keep working across the deploy.
    assert.strictEqual(secrets.matchesStored("legacy-plain-token", "legacy-plain-token"), true);
    assert.strictEqual(secrets.matchesStored("legacy-plain-token", "other"), false);
    assert.strictEqual(secrets.matchesStored("042317", "042317"), true);
    assert.strictEqual(secrets.matchesStored("042318", "042317"), false);
  });

  console.log("\n═══ Password-reset code ═══\n");

  await test("issuing a code stores only its digest", () => {
    const user = freshUser();
    const otp = recovery.issueOtp(user, NOW);
    assert.match(otp, /^\d{6}$/);
    assert.notStrictEqual(user.resetOtp, otp);
    assert.ok(secrets.isDigest(user.resetOtp));
    assert.strictEqual(user.resetOtpExpires.getTime(), NOW + recovery.OTP_TTL_MINUTES * MINUTE);
    assert.strictEqual(user.resetOtpAttempts, 0);
    assert.strictEqual(user.resetOtpIssuedAt.getTime(), NOW);
    assert.ok(!JSON.stringify(user).includes(otp), "the plain code exists only in the e-mail");
  });

  await test("a code is accepted while it is live and refused once it expires", () => {
    const user = freshUser();
    const otp = recovery.issueOtp(user, NOW);
    assert.deepStrictEqual(recovery.evaluateOtp(user, otp, 1, NOW + MINUTE), { ok: true });
    assert.deepStrictEqual(recovery.evaluateOtp(user, otp, 1, NOW + (recovery.OTP_TTL_MINUTES + 1) * MINUTE), {
      ok: false,
      reason: "expired",
    });
    assert.deepStrictEqual(recovery.evaluateOtp(freshUser(), otp, 1, NOW), { ok: false, reason: "expired" });
  });

  await test("a wrong code is refused, and the fifth wrong guess burns the code", () => {
    const user = freshUser();
    const otp = recovery.issueOtp(user, NOW);
    const max = recovery.OTP_MAX_ATTEMPTS;
    for (let used = 1; used < max; used += 1) {
      assert.deepStrictEqual(recovery.evaluateOtp(user, "000000" === otp ? "111111" : "000000", used, NOW), {
        ok: false,
        reason: "invalid",
        burn: false,
      });
    }
    assert.deepStrictEqual(recovery.evaluateOtp(user, "999999", max, NOW), { ok: false, reason: "invalid", burn: true });
    // After the limit, nothing is evaluated at all — not even the right code.
    assert.deepStrictEqual(recovery.evaluateOtp(user, otp, max + 1, NOW), { ok: false, reason: "burned" });
    assert.deepStrictEqual(recovery.evaluateOtp(user, otp, max + 5000, NOW), { ok: false, reason: "burned" });
  });

  await test("parallel guesses cannot exceed the limit", () => {
    // The controller passes the counter returned by an atomic $inc, so fifty
    // simultaneous requests carry used = 1..50 and only the first MAX are even
    // compared. This is the property the old read-then-write code lacked.
    const user = freshUser();
    const otp = recovery.issueOtp(user, NOW);
    let evaluated = 0;
    for (let used = 1; used <= 50; used += 1) {
      const verdict = recovery.evaluateOtp(user, "000000", used, NOW);
      if (verdict.reason !== "burned") evaluated += 1;
    }
    assert.strictEqual(evaluated, recovery.OTP_MAX_ATTEMPTS);
  });

  await test("a legacy clear-text code is still accepted, then replaced", () => {
    const user = { resetOtp: "123456", resetOtpExpires: new Date(NOW + MINUTE) };
    assert.deepStrictEqual(recovery.evaluateOtp(user, "123456", 1, NOW), { ok: true });
    assert.strictEqual(recovery.evaluateOtp(user, "123457", 1, NOW).ok, false);
    const token = recovery.issueResetToken(user, NOW);
    assert.ok(secrets.isDigest(user.passwordResetToken));
    assert.strictEqual(user.resetOtp, undefined);
    assert.strictEqual(recovery.evaluateOtp(user, "123456", 1, NOW).ok, false, "the code is destroyed");
    assert.ok(token.length >= 32);
  });

  await test("a new code is rate-limited per account, not per request", () => {
    const user = freshUser();
    assert.strictEqual(recovery.canIssueOtp(user, NOW), true);
    recovery.issueOtp(user, NOW);
    assert.strictEqual(recovery.canIssueOtp(user, NOW + 1000), false);
    assert.strictEqual(recovery.canIssueOtp(user, NOW + recovery.OTP_RESEND_COOLDOWN_MS - 1), false);
    assert.strictEqual(recovery.canIssueOtp(user, NOW + recovery.OTP_RESEND_COOLDOWN_MS), true);
    // A brand-new account, and one whose code was issued long ago, are not blocked.
    assert.strictEqual(recovery.canIssueOtp(freshUser(), NOW), true);
    assert.strictEqual(recovery.canIssueOtp({ resetOtpIssuedAt: new Date(NOW - 10 * MINUTE) }, NOW), true);
  });

  await test("issuing a new code resets the guess counter", () => {
    const user = freshUser();
    recovery.issueOtp(user, NOW);
    user.resetOtpAttempts = 4;
    const otp = recovery.issueOtp(user, NOW + 2 * MINUTE);
    assert.strictEqual(user.resetOtpAttempts, 0);
    assert.deepStrictEqual(recovery.evaluateOtp(user, otp, 1, NOW + 2 * MINUTE), { ok: true });
  });

  console.log("\n═══ Reset token ═══\n");

  await test("the reset token is single-use, short-lived and stored as a digest", () => {
    const user = freshUser();
    recovery.issueOtp(user, NOW);
    const token = recovery.issueResetToken(user, NOW);
    assert.match(token, /^[0-9a-f]{48}$/);
    assert.ok(secrets.isDigest(user.passwordResetToken));
    assert.strictEqual(user.resetOtp, undefined);
    assert.strictEqual(user.resetOtpExpires, undefined);
    assert.strictEqual(user.resetOtpAttempts, 0);
    assert.strictEqual(user.passwordResetTokenExpires.getTime(), NOW + recovery.RESET_TOKEN_TTL_MINUTES * MINUTE);

    assert.strictEqual(recovery.resetTokenIsValid(user, token, NOW + MINUTE), true);
    assert.strictEqual(recovery.resetTokenIsValid(user, token + "x", NOW + MINUTE), false);
    assert.strictEqual(recovery.resetTokenIsValid(user, token, NOW + (recovery.RESET_TOKEN_TTL_MINUTES + 1) * MINUTE), false);

    recovery.clearResetToken(user);
    assert.strictEqual(recovery.resetTokenIsValid(user, token, NOW + MINUTE), false, "a spent token is dead");
  });

  console.log("\n═══ E-mail verification ═══\n");

  await test("the verification link carries a token whose digest is stored", () => {
    const user = freshUser();
    const token = recovery.issueEmailVerificationToken(user, NOW);
    assert.match(token, /^[0-9a-f]{36}$/);
    assert.ok(secrets.isDigest(user.emailVerifyToken));
    assert.strictEqual(user.emailVerifyExpires.getTime(), NOW + recovery.EMAIL_VERIFY_TTL_HOURS * 60 * MINUTE);
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, token, NOW + MINUTE), true);
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, "nope", NOW + MINUTE), false);
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, token, NOW + 25 * 60 * MINUTE), false);
    recovery.clearEmailVerificationToken(user);
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, token, NOW + MINUTE), false);
  });

  await test("a legacy clear-text verification link still verifies", () => {
    const user = { emailVerifyToken: "abc123", emailVerifyExpires: new Date(NOW + MINUTE) };
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, "abc123", NOW), true);
    assert.strictEqual(recovery.emailVerificationTokenIsValid(user, "abc124", NOW), false);
  });

  console.log("\n═══ Configuration ═══\n");

  await test("the limits are configurable and reject nonsense", () => {
    const modulePath = require.resolve("../services/account-recovery.service");
    const original = { ...process.env };
    try {
      process.env.OTP_MAX_ATTEMPTS = "3";
      process.env.OTP_RESEND_COOLDOWN_SECONDS = "0";
      process.env.OTP_TTL_MINUTES = "not-a-number";
      delete require.cache[modulePath];
      const tuned = require(modulePath);
      assert.strictEqual(tuned.OTP_MAX_ATTEMPTS, 3);
      assert.strictEqual(tuned.OTP_RESEND_COOLDOWN_MS, 60_000, "zero falls back to the default");
      assert.strictEqual(tuned.OTP_TTL_MINUTES, 10, "a non-number falls back to the default");
    } finally {
      for (const key of ["OTP_MAX_ATTEMPTS", "OTP_RESEND_COOLDOWN_SECONDS", "OTP_TTL_MINUTES"]) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
      delete require.cache[modulePath];
      require(modulePath);
    }
    assert.strictEqual(recovery.OTP_MAX_ATTEMPTS, 5);
  });

  console.log("\n═══ Wiring ═══\n");

  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

  await test("the controller hashes codes, counts guesses atomically and never compares in the query", () => {
    const source = read("controllers/auth.controller.js");
    assert.ok(source.includes("recovery.issueOtp(user)"), "codes are issued through the policy module");
    assert.ok(source.includes("recovery.issueResetToken(pending)"), "reset tokens are issued through it too");
    assert.ok(source.includes("recovery.issueEmailVerificationToken"), "verification tokens are issued through it");
    assert.ok(!/findOne\(\{\s*email,\s*resetOtp:\s*otp\s*\}\)/.test(source), "the code must not be matched in the query");
    assert.ok(!/findOne\(\{\s*email,\s*emailVerifyToken:\s*token\s*\}\)/.test(source), "nor the verification token");
    assert.ok(!/findOne\(\{\s*email,\s*passwordResetToken:\s*tempToken/.test(source), "nor the reset token");
    assert.ok(source.includes("$inc: { resetOtpAttempts: 1 }"), "a guess is counted with an atomic $inc");
    assert.ok(source.includes("recovery.evaluateOtp(user, otp, spent.resetOtpAttempts)"), "the limit uses the atomic count");
    assert.ok(!source.includes("'Invalid OTP'") && !source.includes("'OTP expired'"), "one generic answer for every failure");
    assert.ok(!source.includes("user.resetOtp = otp"), "the plain code is never stored");
    assert.ok(!source.includes("user.passwordResetToken = tempToken"), "the plain reset token is never stored");
  });

  await test("a completed reset ends every existing session", () => {
    const source = read("controllers/auth.controller.js");
    const reset = source.slice(source.indexOf("exports.resetPassword"), source.indexOf("exports.sendPasswordChangedEmail = async"));
    assert.ok(reset.includes("sessionService.revokeAllForUser(user._id, 'password_reset')"), "refresh sessions are revoked");
    assert.ok(reset.includes("user.tokenVersion = (user.tokenVersion || 0) + 1"), "issued access tokens stop working");
    assert.ok(
      reset.indexOf("$unset: { passwordResetToken: 1, passwordResetTokenExpires: 1 }") < reset.indexOf("hashPassword(newPassword)"),
      "the token is spent before the slow work, so it cannot be replayed in parallel"
    );
    assert.ok(reset.includes("exports.sendPasswordChangedEmail(user)"), "the owner is told");
    assert.ok(source.includes("exports.sendPasswordChangedEmail = async"), "and there is a template-backed sender");
    assert.ok(read("services/emailTemplates.js").includes("exports.passwordChanged"), "with a template");
  });

  await test("the recovery flow logs no addresses and no token material", () => {
    const source = read("controllers/auth.controller.js");
    const recoverySection = source.slice(source.indexOf("exports.requestPasswordReset"), source.indexOf("exports.sendPasswordChangedEmail"));
    assert.ok(!/console\.[a-z]+\([^)]*user\.email/.test(recoverySection), "no account address in recovery logs");
    // The word "email" inside a message ("code email FAILED") is fine; the
    // submitted address as a value or an interpolated variable is not.
    assert.ok(!/console\.[a-z]+\([^)]*(\$\{\s*email\b|\bemail\s*[,)]|\bemail\s*:)/.test(recoverySection), "nor the submitted address");
    assert.ok(!source.includes("🔐"), "the old debug logging is gone");
    assert.ok(!/newPasswordLength/.test(source), "password length is not logged");
    const signup = source.slice(source.indexOf("exports.signup"), source.indexOf("exports.sendVerificationEmail"));
    assert.ok(!/console\.[a-z]+\([^)]*user\.email/.test(signup), "nor in the signup mail path");
  });

  await test("the routes validate what the controller then trusts", () => {
    const routes = read("routes/auth.routes.js");
    assert.match(routes, /router\.post\('\/password\/verify-otp',[^]*?body\('otp'\)\.isLength\(\{ min: 6, max: 6 \}\)\.isNumeric\(\)/);
    assert.match(routes, /router\.post\('\/password\/reset',[^]*?body\('newPassword'\)\.isStrongPassword/);
    assert.match(routes, /router\.post\('\/password\/reset',[^]*?body\('tempToken'\)\.isLength/);
  });

  await test("the model and the sweeper know about the new fields", () => {
    const model = read("models/user.model.js");
    assert.ok(model.includes("resetOtpAttempts: { type: Number, default: 0 }"));
    assert.ok(model.includes("resetOtpIssuedAt: { type: Date, default: null }"));
    const sweeper = read("scripts/retention-sweeper.js");
    assert.ok(sweeper.includes("unset.resetOtpAttempts = \"\";"), "an expired code takes its counter with it");
    assert.ok(sweeper.includes("unset.resetOtpIssuedAt = \"\";"));
  });

  console.log(`\n  ACCOUNT RECOVERY: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("account recovery selftest crashed:", err);
  process.exit(1);
});
