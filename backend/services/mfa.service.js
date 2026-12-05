/**
 * Multi-factor authentication — TOTP enrolment, verification, recovery codes
 * and the sign-in challenge.
 *
 * What the rules are, and why:
 *   - The shared secret is sealed at rest (utils/secret-box.js); the recovery
 *     codes are stored as keyed digests. A database dump yields neither.
 *   - A code is single-use. The accepted time step is recorded atomically, so
 *     a code cannot be replayed inside its 30-second window, even by two
 *     requests arriving together.
 *   - Enrolment is only complete once the user proves a code from the secret
 *     being enrolled — otherwise a typo in the QR code locks them out later.
 *   - A sign-in challenge is a database row with its own attempt counter. Five
 *     wrong guesses end it; solving it deletes it.
 *   - Turning MFA on ends every other session: those were created without a
 *     second factor, and the point of enrolment is that none remain.
 */
const crypto = require("crypto");
const User = require("../models/user.model");
const MfaChallenge = require("../models/mfaChallenge.model");
const totp = require("../utils/totp");
const { encryptSecret, decryptSecret } = require("../utils/secret-box");
const { hashSecret, safeEqual } = require("../utils/secret-hash");

const positive = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const CHALLENGE_TTL_MS = positive(process.env.MFA_CHALLENGE_TTL_SECONDS, 300) * 1000;
const CHALLENGE_MAX_ATTEMPTS = positive(process.env.MFA_CHALLENGE_MAX_ATTEMPTS, 5);
const SETUP_TTL_MS = positive(process.env.MFA_SETUP_TTL_SECONDS, 900) * 1000;
const BACKUP_CODE_COUNT = 10;
const BACKUP_CODE_LENGTH = 10;

/** No I, O, 0 or 1: these codes are read off a screen and typed by hand. */
const BACKUP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const ISSUER = "EventHub";

function generateBackupCodes(count = BACKUP_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(BACKUP_CODE_LENGTH);
    let raw = "";
    for (const byte of bytes) raw += BACKUP_ALPHABET[byte % BACKUP_ALPHABET.length];
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

function normalizeBackupCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const mfaOf = (user) => {
  if (!user.mfa) user.mfa = {};
  return user.mfa;
};

/** Is the second factor on for this account? */
async function isEnabled(userId) {
  if (!userId) return false;
  const account = await User.findById(userId).select("mfa.enabled").lean();
  return Boolean(account && account.mfa && account.mfa.enabled);
}

/** How many unused recovery codes remain. */
function backupCodesRemaining(user) {
  const codes = (user.mfa && user.mfa.backupCodes) || [];
  return codes.filter((code) => !code.usedAt).length;
}

/* ── Enrolment ─────────────────────────────────────────────────────────── */

/** Starts (or restarts) enrolment. Returns the secret and the URI to scan. */
async function beginSetup(user) {
  const mfa = mfaOf(user);
  const secret = totp.generateSecret();
  mfa.pendingSecret = encryptSecret(secret);
  mfa.pendingExpires = new Date(Date.now() + SETUP_TTL_MS);
  await user.save();
  return {
    secret,
    otpauthUrl: totp.otpauthUrl({ secret, accountName: user.email, issuer: ISSUER }),
    expiresIn: SETUP_TTL_MS / 1000,
  };
}

/**
 * Completes enrolment with a code from the secret being enrolled.
 * Returns the recovery codes in the clear — the only time they exist that way.
 */
async function confirmSetup(user, presented) {
  const mfa = mfaOf(user);
  const sealed = mfa.pendingSecret;
  const expires = mfa.pendingExpires ? new Date(mfa.pendingExpires).getTime() : 0;
  if (!sealed || !(expires > Date.now())) return { ok: false, reason: "expired" };
  const secret = decryptSecret(sealed);
  if (!secret) return { ok: false, reason: "unreadable" };

  const step = totp.verifyTotp(secret, String(presented || ""));
  if (step === null) return { ok: false, reason: "invalid" };

  const codes = generateBackupCodes();
  mfa.secret = sealed;
  mfa.enabled = true;
  mfa.enabledAt = new Date();
  mfa.lastStep = step;
  mfa.pendingSecret = undefined;
  mfa.pendingExpires = undefined;
  mfa.backupCodes = codes.map((code) => ({ hash: hashSecret(normalizeBackupCode(code)), usedAt: null }));
  await user.save();
  return { ok: true, backupCodes: codes };
}

/* ── Verification ──────────────────────────────────────────────────────── */

/**
 * Checks a TOTP code or a recovery code.
 *
 * The caller must have selected the hidden fields
 * (`+mfa.secret +mfa.backupCodes +mfa.lastStep`).
 */
async function verifyCode(user, presented) {
  const mfa = user && user.mfa;
  if (!mfa || !mfa.enabled) return { ok: false, reason: "disabled" };

  const secret = decryptSecret(mfa.secret);
  if (secret) {
    const step = totp.verifyTotp(secret, String(presented || ""));
    if (step !== null) {
      // Single use: only the request that moves the marker forward wins. Two
      // requests with the same code both read lastStep, but only one matches
      // the condition below.
      const claimed = await User.updateOne(
        { _id: user._id, "mfa.lastStep": { $lt: step } },
        { $set: { "mfa.lastStep": step } }
      );
      if (!claimed || claimed.modifiedCount !== 1) return { ok: false, reason: "replayed" };
      mfa.lastStep = step;
      return { ok: true, method: "totp", step };
    }
  }

  const normalized = normalizeBackupCode(presented);
  if (normalized.length === BACKUP_CODE_LENGTH) {
    const digest = hashSecret(normalized);
    const entry = (mfa.backupCodes || []).find((code) => !code.usedAt && safeEqual(code.hash, digest));
    if (entry) {
      const spent = await User.updateOne(
        { _id: user._id, "mfa.backupCodes": { $elemMatch: { hash: digest, usedAt: null } } },
        { $set: { "mfa.backupCodes.$.usedAt": new Date() } }
      );
      if (spent && spent.modifiedCount === 1) {
        entry.usedAt = new Date();
        return { ok: true, method: "backup" };
      }
    }
  }

  return { ok: false, reason: "invalid" };
}

/* ── Turning it off, and new recovery codes ────────────────────────────── */

function clearMfa(user) {
  const mfa = mfaOf(user);
  mfa.enabled = false;
  mfa.enabledAt = null;
  mfa.secret = undefined;
  mfa.pendingSecret = undefined;
  mfa.pendingExpires = undefined;
  mfa.backupCodes = [];
  mfa.lastStep = 0;
}

/**
 * Turns MFA off. `check` is the caller's own proof — a function the service
 * calls with the user, so the controller decides whether that is a password,
 * a code, or both.
 */
async function disable(user, check) {
  if (!user.mfa || !user.mfa.enabled) return { ok: false, reason: "disabled" };
  if (!(await check(user))) return { ok: false, reason: "unverified" };
  clearMfa(user);
  await user.save();
  return { ok: true };
}

/** Replaces the recovery codes. Requires a TOTP code — a recovery code cannot mint more. */
async function regenerateBackupCodes(user, presented) {
  if (!user.mfa || !user.mfa.enabled) return { ok: false, reason: "disabled" };
  const secret = decryptSecret(user.mfa.secret);
  if (!secret) return { ok: false, reason: "unreadable" };
  const step = totp.verifyTotp(secret, String(presented || ""));
  if (step === null) return { ok: false, reason: "invalid" };
  const claimed = await User.updateOne(
    { _id: user._id, "mfa.lastStep": { $lt: step } },
    { $set: { "mfa.lastStep": step } }
  );
  if (!claimed || claimed.modifiedCount !== 1) return { ok: false, reason: "replayed" };

  const codes = generateBackupCodes();
  user.mfa.backupCodes = codes.map((code) => ({ hash: hashSecret(normalizeBackupCode(code)), usedAt: null }));
  user.mfa.lastStep = step;
  await user.save();
  return { ok: true, backupCodes: codes };
}

/** Operator break-glass: clears the second factor for an account. */
async function resetForUser(userId) {
  const user = await User.findById(userId).select("+mfa.secret +mfa.pendingSecret +mfa.backupCodes +mfa.lastStep");
  if (!user) return { ok: false, reason: "not_found" };
  const wasEnabled = Boolean(user.mfa && user.mfa.enabled);
  clearMfa(user);
  await user.save();
  return { ok: true, wasEnabled };
}

/* ── The sign-in challenge ─────────────────────────────────────────────── */

async function createChallenge(user, meta = {}) {
  const token = crypto.randomBytes(32).toString("base64url");
  await MfaChallenge.create({
    tokenHash: hashSecret(token),
    userId: user._id,
    ip: String(meta.ip || "").slice(0, 64),
    userAgent: String(meta.userAgent || "").slice(0, 300),
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });
  return { token, expiresIn: Math.round(CHALLENGE_TTL_MS / 1000) };
}

/**
 * Spends a challenge. On success the row is deleted and the user document is
 * returned (with the hidden MFA fields selected, so the caller can issue the
 * session); on failure the attempt is counted against the challenge.
 */
async function consumeChallenge(token, presented) {
  if (typeof token !== "string" || !token) return { ok: false, reason: "invalid" };
  const challenge = await MfaChallenge.findOne({ tokenHash: hashSecret(token) });
  if (!challenge) return { ok: false, reason: "invalid" };
  if (!(new Date(challenge.expiresAt).getTime() > Date.now())) {
    await MfaChallenge.deleteOne({ _id: challenge._id });
    return { ok: false, reason: "expired" };
  }
  if (challenge.attempts >= CHALLENGE_MAX_ATTEMPTS) {
    await MfaChallenge.deleteOne({ _id: challenge._id });
    return { ok: false, reason: "burned" };
  }

  const user = await User.findById(challenge.userId).select("+mfa.secret +mfa.backupCodes +mfa.lastStep");
  if (!user || !user.mfa || !user.mfa.enabled) {
    await MfaChallenge.deleteOne({ _id: challenge._id });
    return { ok: false, reason: "disabled" };
  }

  const verdict = await verifyCode(user, presented);
  if (!verdict.ok) {
    const counted = await MfaChallenge.findOneAndUpdate(
      { _id: challenge._id },
      { $inc: { attempts: 1 } },
      { new: true, projection: { attempts: 1 } }
    );
    const attempts = counted ? counted.attempts : challenge.attempts + 1;
    if (attempts >= CHALLENGE_MAX_ATTEMPTS) {
      await MfaChallenge.deleteOne({ _id: challenge._id });
      return { ok: false, reason: "burned" };
    }
    return { ok: false, reason: verdict.reason, attemptsLeft: CHALLENGE_MAX_ATTEMPTS - attempts };
  }

  await MfaChallenge.deleteOne({ _id: challenge._id });
  return { ok: true, user, method: verdict.method };
}

module.exports = {
  CHALLENGE_TTL_MS,
  CHALLENGE_MAX_ATTEMPTS,
  SETUP_TTL_MS,
  BACKUP_CODE_COUNT,
  ISSUER,
  generateBackupCodes,
  normalizeBackupCode,
  isEnabled,
  backupCodesRemaining,
  beginSetup,
  confirmSetup,
  verifyCode,
  disable,
  regenerateBackupCodes,
  resetForUser,
  createChallenge,
  consumeChallenge,
};
