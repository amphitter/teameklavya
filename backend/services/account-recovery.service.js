/**
 * Account recovery policy — the password-reset code, the reset token and the
 * e-mail verification token.
 *
 * Everything here is a pure function over a user-shaped object: the controller
 * owns the database, this module owns the rules. That split is what lets the
 * policy be tested without a database (tests/account-recovery.selftest.js) and
 * what keeps the rules in one place instead of scattered across handlers.
 *
 * The rules, and why:
 *   - Codes and tokens are stored as keyed digests (utils/secret-hash.js). A
 *     six-digit code in the clear is a password-equivalent for anyone who can
 *     read the database.
 *   - A code may be guessed a fixed number of times (OTP_MAX_ATTEMPTS) and is
 *     then destroyed. Without a limit, 10^6 candidates at a few hundred requests
 *     a second is a short afternoon.
 *   - A new code cannot be requested more often than once a minute. Otherwise
 *     "forgot password" is a mail cannon pointed at any address.
 *   - Every answer is a single generic message: "invalid" and "expired" must be
 *     indistinguishable, or the endpoint tells an attacker which addresses have
 *     accounts and which codes are real.
 */
const { generateOTP, generateToken } = require("../utils/crypto");
const { hashSecret, matchesStored } = require("../utils/secret-hash");

const number = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const OTP_LENGTH = 6;
const OTP_TTL_MINUTES = number(process.env.OTP_TTL_MINUTES, 10);
const OTP_MAX_ATTEMPTS = number(process.env.OTP_MAX_ATTEMPTS, 5);
const OTP_RESEND_COOLDOWN_MS = number(process.env.OTP_RESEND_COOLDOWN_SECONDS, 60) * 1000;
const RESET_TOKEN_TTL_MINUTES = number(process.env.RESET_TOKEN_TTL_MINUTES, 15);
const EMAIL_VERIFY_TTL_HOURS = number(process.env.EMAIL_VERIFY_TTL_HOURS, 24);

/** The one answer a caller gets for any code that is not accepted. */
const GENERIC_CODE_ERROR = "Invalid or expired code";
const GENERIC_LINK_ERROR = "This link is invalid or has expired";

const isFuture = (value, now) => value instanceof Date && value.getTime() > now;

/* ── password-reset code ──────────────────────────────────────────────── */

function clearOtp(user) {
  user.resetOtp = undefined;
  user.resetOtpExpires = undefined;
  user.resetOtpAttempts = 0;
  user.resetOtpIssuedAt = undefined;
}

function clearResetToken(user) {
  user.passwordResetToken = undefined;
  user.passwordResetTokenExpires = undefined;
}

/** May a new code be issued right now, or is the last one still too recent? */
function canIssueOtp(user, now = Date.now()) {
  const issuedAt = user.resetOtpIssuedAt ? new Date(user.resetOtpIssuedAt).getTime() : 0;
  return !(issuedAt > 0 && now - issuedAt < OTP_RESEND_COOLDOWN_MS);
}

/**
 * Writes a fresh code onto the user and returns it in the clear — the only
 * moment the plain code exists outside the e-mail.
 */
function issueOtp(user, now = Date.now()) {
  const otp = generateOTP(OTP_LENGTH);
  user.resetOtp = hashSecret(otp);
  user.resetOtpExpires = new Date(now + OTP_TTL_MINUTES * 60 * 1000);
  user.resetOtpAttempts = 0;
  user.resetOtpIssuedAt = new Date(now);
  return otp;
}

/**
 * Classifies a presented code. `attemptsUsed` is the number of guesses spent on
 * this code INCLUDING this one, as counted atomically by the caller — reading
 * it from the document would let parallel guesses all see "0".
 */
function evaluateOtp(user, presented, attemptsUsed, now = Date.now()) {
  if (!user.resetOtp || !isFuture(new Date(user.resetOtpExpires), now)) {
    return { ok: false, reason: "expired" };
  }
  if (attemptsUsed > OTP_MAX_ATTEMPTS) {
    return { ok: false, reason: "burned" };
  }
  if (!matchesStored(presented, user.resetOtp)) {
    return { ok: false, reason: "invalid", burn: attemptsUsed >= OTP_MAX_ATTEMPTS };
  }
  return { ok: true };
}

/**
 * Trades a verified code for a single-use reset token. Returns the plain token;
 * the code is destroyed, so a code can never be replayed for a second token.
 */
function issueResetToken(user, now = Date.now()) {
  const token = generateToken(24);
  clearOtp(user);
  user.passwordResetToken = hashSecret(token);
  user.passwordResetTokenExpires = new Date(now + RESET_TOKEN_TTL_MINUTES * 60 * 1000);
  return token;
}

function resetTokenIsValid(user, presented, now = Date.now()) {
  if (!user.passwordResetToken || !isFuture(new Date(user.passwordResetTokenExpires), now)) return false;
  return matchesStored(presented, user.passwordResetToken);
}

/* ── e-mail verification ──────────────────────────────────────────────── */

function clearEmailVerificationToken(user) {
  user.emailVerifyToken = undefined;
  user.emailVerifyExpires = undefined;
}

/** Returns the plain token for the verification link. */
function issueEmailVerificationToken(user, now = Date.now()) {
  const token = generateToken(18);
  user.emailVerifyToken = hashSecret(token);
  user.emailVerifyExpires = new Date(now + EMAIL_VERIFY_TTL_HOURS * 60 * 60 * 1000);
  return token;
}

function emailVerificationTokenIsValid(user, presented, now = Date.now()) {
  if (!user.emailVerifyToken || !isFuture(new Date(user.emailVerifyExpires), now)) return false;
  return matchesStored(presented, user.emailVerifyToken);
}

module.exports = {
  OTP_LENGTH,
  OTP_TTL_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  RESET_TOKEN_TTL_MINUTES,
  EMAIL_VERIFY_TTL_HOURS,
  GENERIC_CODE_ERROR,
  GENERIC_LINK_ERROR,
  clearOtp,
  clearResetToken,
  canIssueOtp,
  issueOtp,
  evaluateOtp,
  issueResetToken,
  resetTokenIsValid,
  clearEmailVerificationToken,
  issueEmailVerificationToken,
  emailVerificationTokenIsValid,
};
