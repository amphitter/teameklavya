/**
 * LOGIN SECURITY — per-account throttling and new-device alerts, as policy.
 *
 *   node tests/login-security.selftest.js
 *
 * No database, no HTTP. The counters run on the real sliding-window backend
 * (in memory here), so what is checked is the policy itself: what counts, what
 * clears, what is stored, and what the user-agent and network helpers make of
 * a request. The end-to-end behaviour is in tests/login-security-flow.selftest.js.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "selftest-secret-not-for-production-0123456789";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const throttle = require("../services/account-throttle.service");
const alerts = require("../services/signin-alert.service");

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
const uniqueEmail = (label) => `${label}-${Math.random().toString(36).slice(2, 10)}@example.com`;

(async () => {
  console.log("\n═══ Per-account throttling ═══\n");

  await test("an account gets its own budget, whatever address the guesses come from", async () => {
    const email = uniqueEmail("budget");
    const limit = throttle.LOGIN_MAX_FAILURES;
    assert.strictEqual(limit, 8, "the default is eight");
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const result = await throttle.loginAttempt(email);
      assert.strictEqual(result.allowed, true, `attempt ${attempt} is allowed`);
    }
    const blocked = await throttle.loginAttempt(email);
    assert.strictEqual(blocked.allowed, false, "the ninth is refused");
    assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 15 * 60);
  });

  await test("one account's failures do not touch another", async () => {
    const locked = uniqueEmail("locked");
    const other = uniqueEmail("other");
    for (let attempt = 0; attempt <= throttle.LOGIN_MAX_FAILURES; attempt += 1) await throttle.loginAttempt(locked);
    assert.strictEqual((await throttle.loginAttempt(locked)).allowed, false);
    assert.strictEqual((await throttle.loginAttempt(other)).allowed, true);
  });

  await test("a correct password clears the count", async () => {
    const email = uniqueEmail("cleared");
    for (let attempt = 0; attempt < throttle.LOGIN_MAX_FAILURES - 1; attempt += 1) await throttle.loginAttempt(email);
    await throttle.loginSucceeded(email);
    for (let attempt = 0; attempt < throttle.LOGIN_MAX_FAILURES; attempt += 1) {
      assert.strictEqual((await throttle.loginAttempt(email)).allowed, true, `attempt ${attempt + 1} after a success`);
    }
  });

  await test("the key is a hash: no address is stored, and case and spacing do not matter", () => {
    const key = throttle.keyFor("  Ada@Example.COM ");
    assert.match(key, /^acct:[0-9a-f]{64}$/);
    assert.ok(!key.toLowerCase().includes("ada"), "the address is not in the key");
    assert.strictEqual(key, throttle.keyFor("ada@example.com"));
    assert.notStrictEqual(key, throttle.keyFor("ada@example.co"));
  });

  await test("reset codes are capped per account", async () => {
    const email = uniqueEmail("reset");
    for (let attempt = 1; attempt <= throttle.RESET_MAX_REQUESTS; attempt += 1) {
      assert.strictEqual((await throttle.passwordResetRequest(email)).allowed, true, `request ${attempt}`);
    }
    assert.strictEqual((await throttle.passwordResetRequest(email)).allowed, false);
    assert.strictEqual(throttle.RESET_MAX_REQUESTS, 5);
    assert.strictEqual(throttle.RESET_WINDOW_MS, 60 * 60 * 1000);
  });

  await test("the limits are configurable", () => {
    const resolved = require.resolve("../services/account-throttle.service");
    const saved = { ...process.env };
    try {
      process.env.LOGIN_ACCOUNT_MAX_FAILURES = "3";
      process.env.LOGIN_ACCOUNT_WINDOW_MINUTES = "5";
      process.env.RESET_ACCOUNT_MAX_REQUESTS = "2";
      delete require.cache[resolved];
      const configured = require("../services/account-throttle.service");
      assert.strictEqual(configured.LOGIN_MAX_FAILURES, 3);
      assert.strictEqual(configured.LOGIN_WINDOW_MS, 5 * 60 * 1000);
      assert.strictEqual(configured.RESET_MAX_REQUESTS, 2);
      // Nonsense is ignored rather than becoming a lockout or a free pass.
      process.env.LOGIN_ACCOUNT_MAX_FAILURES = "0";
      delete require.cache[resolved];
      assert.strictEqual(require("../services/account-throttle.service").LOGIN_MAX_FAILURES, 8);
    } finally {
      for (const key of ["LOGIN_ACCOUNT_MAX_FAILURES", "LOGIN_ACCOUNT_WINDOW_MINUTES", "RESET_ACCOUNT_MAX_REQUESTS"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      delete require.cache[resolved];
    }
  });

  console.log("\n═══ Recognising a device ═══\n");

  await test("a user-agent becomes a name a person recognises", () => {
    const cases = [
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36", "Chrome on Windows"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", "Safari on macOS"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1", "Safari on iOS"],
      ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36", "Chrome on Android"],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0", "Firefox on Linux"],
      // Edge and Opera both claim to be Chrome; the more specific name wins.
      ["Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0", "Edge on Windows"],
      ["Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 OPR/106.0", "Opera on Windows"],
      ["curl/8.4.0", "curl"],
      ["", "Unknown device"],
      ["something-we-have-never-seen", "Unknown device"],
    ];
    for (const [ua, expected] of cases) {
      assert.strictEqual(alerts.describeUserAgent(ua), expected, ua.slice(0, 40));
    }
  });

  await test("an address is reduced to its network — never stored whole", () => {
    const cases = [
      ["203.0.113.5", "203.0.113.0/24"],
      ["203.0.113.200", "203.0.113.0/24"],
      ["::ffff:203.0.113.5", "203.0.113.0/24"],
      ["2001:db8:abcd:1234:5678::1", "2001:db8:abcd::/48"],
      ["2001:db8:abcd:9999::9", "2001:db8:abcd::/48"],
      ["2001:db8::1", "2001:db8:0::/48"],
      ["2001:0db8:0000:0000:0000:0000:0000:0001", "2001:0db8:0000::/48"],
      ["fe80::1%eth0", "fe80:0:0::/48"],
      ["[2001:db8:1::1]", "2001:db8:1::/48"],
      ["1:2:3:4:5:6:7:8:9", ""],
      ["garbage", ""],
      ["", ""],
    ];
    for (const [ip, expected] of cases) {
      assert.strictEqual(alerts.ipPrefixOf(ip), expected, ip);
    }
    assert.ok(!alerts.ipPrefixOf("203.0.113.5").includes(".5"), "the host part is gone");
  });

  await test("the same browser is the same device, however the header is spaced", () => {
    const ua = "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0";
    assert.strictEqual(alerts.hashUserAgent(ua), alerts.hashUserAgent(`  ${ua.replace(/ /g, "  ")}  `));
    assert.notStrictEqual(alerts.hashUserAgent(ua), alerts.hashUserAgent(`${ua} Edg/120.0`));
    assert.match(alerts.hashUserAgent(ua), /^[0-9a-f]{64}$/);
    assert.strictEqual(alerts.normalizeUserAgent("x".repeat(500)).length, 300, "and it is bounded");
  });

  await test("an account gets a limited number of alerts per hour", async () => {
    const userId = `budget-${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < alerts.MAX_ALERTS_PER_HOUR; i += 1) {
      assert.strictEqual(await alerts.withinAlertBudget(userId), true, `alert ${i + 1}`);
    }
    assert.strictEqual(await alerts.withinAlertBudget(userId), false);
    assert.strictEqual(alerts.MAX_ALERTS_PER_HOUR, 3);
  });

  console.log("\n═══ Wiring ═══\n");

  await test("the sign-in throttle runs before the password is checked", () => {
    const source = read("controllers/auth.controller.js");
    const login = source.slice(source.indexOf("exports.login"), source.indexOf("function sessionUserPayload"));
    assert.ok(
      login.indexOf("accountThrottle.loginAttempt") < login.indexOf("verifyPassword"),
      "a throttled account must not cost an Argon2 verification"
    );
    assert.ok(login.includes("accountThrottle.loginSucceeded"), "and a correct password clears the count");
    assert.match(login, /res\.status\(429\)/);
    assert.match(login, /Retry-After/);
  });

  await test("the throttle message is the same for an account that exists and one that does not", () => {
    const source = read("controllers/auth.controller.js");
    assert.ok(source.includes("const LOGIN_THROTTLED ="));
    const login = source.slice(source.indexOf("exports.login"), source.indexOf("function sessionUserPayload"));
    const throttledBranch = login.slice(
      login.indexOf("!throttle.allowed"),
      login.indexOf("const user = await User.findOne")
    );
    assert.ok(!throttledBranch.includes("findOne"), "the account is not even looked up");
    assert.ok(!throttledBranch.includes("user"), "and nothing about it can leak");
  });

  await test("every way in records the device", () => {
    const controller = read("controllers/auth.controller.js");
    const login = controller.slice(controller.indexOf("exports.login"), controller.indexOf("function sessionUserPayload"));
    const mfa = controller.slice(controller.indexOf("exports.mfaLogin"), controller.indexOf("exports.mfaStatus"));
    assert.ok(login.includes("noteSignIn(user, req)"), "password sign-in");
    assert.ok(mfa.includes("noteSignIn(user, req)"), "second-factor sign-in");
    assert.ok(read("routes/google.routes.js").includes("signinAlert"), "Google sign-in");
    assert.match(controller, /function noteSignIn[\s\S]*signinAlert\.observe[\s\S]*\.catch/);
  });

  await test("a reset request is capped per account, with the same generic answer", () => {
    const source = read("controllers/auth.controller.js");
    const reset = source.slice(source.indexOf("exports.requestPasswordReset"), source.indexOf("exports.verifyResetOtp"));
    assert.ok(reset.includes("accountThrottle.passwordResetRequest"));
    const capped = reset.slice(reset.indexOf("!budget.allowed"), reset.indexOf("User.findOne"));
    assert.ok(capped.includes("res.status(200)"), "still 200");
    assert.ok(capped.includes("GENERIC"), "still the generic sentence");
  });

  await test("a device is recorded once per account", () => {
    const KnownDevice = require("../models/knownDevice.model");
    const indexes = KnownDevice.schema.indexes();
    assert.ok(
      indexes.some(([fields, options]) => fields.userId === 1 && fields.uaHash === 1 && options.unique === true),
      "unique on (userId, uaHash)"
    );
    assert.ok(!KnownDevice.schema.path("ip"), "the full address is not stored — only its network");
    assert.ok(KnownDevice.schema.path("ipPrefix"));
  });

  await test("the alert says what happened and what to do", () => {
    const templates = require("../services/emailTemplates");
    const mail = templates.newSignIn({
      user: { firstName: "Ada" },
      device: "Chrome on Windows",
      ip: "203.0.113.5",
      when: new Date("2026-12-05T10:00:00Z"),
      resetUrl: "https://eventhub.aynam.in/auth/forgot-password",
    });
    assert.ok(mail.text.includes("Chrome on Windows"));
    assert.ok(mail.text.includes("203.0.113.5"));
    assert.ok(mail.text.includes("Sat, 05 Dec 2026 10:00:00 UTC"));
    assert.ok(mail.text.includes("https://eventhub.aynam.in/auth/forgot-password"));
    assert.ok(mail.html.includes("https://eventhub.aynam.in/auth/forgot-password"));

    const escaped = templates.newSignIn({ user: { firstName: "<b>x</b>" }, device: "<i>dev</i>", ip: "1.2.3.4", when: new Date() });
    assert.ok(!escaped.html.includes("<b>x</b>") && !escaped.html.includes("<i>dev</i>"), "no HTML injection through the device name");
  });

  await test("the environment variables are documented", () => {
    const env = read(".env.example");
    for (const name of [
      "LOGIN_ACCOUNT_MAX_FAILURES",
      "LOGIN_ACCOUNT_WINDOW_MINUTES",
      "RESET_ACCOUNT_MAX_REQUESTS",
      "RESET_ACCOUNT_WINDOW_MINUTES",
      "SIGNIN_ALERT_MAX_PER_HOUR",
      "SIGNIN_ALERT_ON_NEW_IP",
    ]) {
      assert.ok(env.includes(name), `${name} is in .env.example`);
    }
  });

  console.log(`\n  LOGIN SECURITY: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("login security selftest crashed:", err);
  process.exit(1);
});
