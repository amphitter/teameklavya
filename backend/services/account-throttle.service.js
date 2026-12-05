/**
 * Per-account throttling.
 *
 * The HTTP limiters count by address. That leaves two holes:
 *
 *   - an attacker who rotates addresses gets a fresh budget for every guess
 *     against ONE account;
 *   - a campus behind one NAT shares one budget, so one person guessing
 *     passwords can lock out everyone else in the building.
 *
 * This counts by account instead. The key is a hash of the address, never the
 * address, and it is counted for addresses that do not exist too — otherwise
 * "too many attempts" would be an account-enumeration oracle. The answer for a
 * throttled account is therefore identical whether or not the account exists.
 *
 * It shares the sliding-window backend with the HTTP limiters, so it is
 * per-process in memory and cluster-wide when Redis is configured. Like them,
 * it fails open if the backend is unreachable: a limiter outage that blocks
 * every sign-in is worse than a few minutes without this one.
 */
const crypto = require("crypto");
const { rateLimitBackend } = require("../providers/redis/sliding-window.store");

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const LOGIN_MAX_FAILURES = positiveInt(process.env.LOGIN_ACCOUNT_MAX_FAILURES, 8);
const LOGIN_WINDOW_MS = positiveInt(process.env.LOGIN_ACCOUNT_WINDOW_MINUTES, 15) * 60_000;
/** How many reset codes one account may be sent per window — a mail cannon cap. */
const RESET_MAX_REQUESTS = positiveInt(process.env.RESET_ACCOUNT_MAX_REQUESTS, 5);
const RESET_WINDOW_MS = positiveInt(process.env.RESET_ACCOUNT_WINDOW_MINUTES, 60) * 60_000;

const keyFor = (email) => `acct:${crypto.createHash("sha256").update(String(email || "").toLowerCase().trim()).digest("hex")}`;

async function hit(kind, email, limit, windowMs) {
  const result = await rateLimitBackend().check(`${kind}:${keyFor(email)}`, limit, windowMs);
  const resetAt = result.resetTime instanceof Date ? result.resetTime.getTime() : Date.now() + windowMs;
  return {
    allowed: result.allowed !== false,
    retryAfterSeconds: Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)),
    degraded: Boolean(result.degraded),
  };
}

/**
 * Records one sign-in attempt. Called BEFORE the password is checked, so a
 * throttled account costs no Argon2 time — otherwise locking an account out
 * would also be a cheap way to burn the server's CPU.
 */
const loginAttempt = (email) => hit("login", email, LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);

/** A correct password clears the account's failure count. */
async function loginSucceeded(email) {
  await rateLimitBackend().reset(`login:${keyFor(email)}`);
}

/** Records one "send me a reset code" request for an account. */
const passwordResetRequest = (email) => hit("reset", email, RESET_MAX_REQUESTS, RESET_WINDOW_MS);

module.exports = {
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_MS,
  RESET_MAX_REQUESTS,
  RESET_WINDOW_MS,
  keyFor,
  loginAttempt,
  loginSucceeded,
  passwordResetRequest,
};
