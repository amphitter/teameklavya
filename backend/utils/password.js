/**
 * Password hashing — Argon2id, with a transparent upgrade path for bcrypt.
 * ────────────────────────────────────────────────────────────────────────
 * New hashes are Argon2id (memory-hard) with the OWASP-recommended cost:
 * 19 MiB, 2 passes, 1 lane. Existing bcrypt hashes keep working; the first
 * successful sign-in re-hashes them with Argon2id, so no migration script and
 * no forced reset are needed.
 */
const crypto = require("crypto");
const argon2 = require("@node-rs/argon2");
const bcrypt = require("bcryptjs");

const ARGON2_OPTIONS = {
  algorithm: argon2.Algorithm.Argon2id,
  memoryCost: 19456, // KiB
  timeCost: 2,
  parallelism: 1,
};

const isArgon2 = (hash) => typeof hash === "string" && hash.startsWith("$argon2id$");
const isBcrypt = (hash) => typeof hash === "string" && /^\$2[aby]\$\d{2}\$/.test(hash);

/** Hash a plaintext password with Argon2id. */
async function hashPassword(plain) {
  if (typeof plain !== "string" || plain.length === 0) {
    throw new Error("hashPassword: a non-empty string is required");
  }
  return argon2.hash(plain, ARGON2_OPTIONS);
}

/**
 * Check a password against a stored hash.
 * @returns {Promise<{valid: boolean, needsRehash: boolean}>} `needsRehash` is
 *          true when the password is correct but the hash is a legacy bcrypt one.
 */
async function verifyPassword(hash, plain) {
  if (typeof hash !== "string" || typeof plain !== "string" || !hash || !plain) {
    return { valid: false, needsRehash: false };
  }
  try {
    if (isArgon2(hash)) {
      return { valid: await argon2.verify(hash, plain), needsRehash: false };
    }
    if (isBcrypt(hash)) {
      return { valid: await bcrypt.compare(plain, hash), needsRehash: true };
    }
  } catch {
    /* malformed or truncated hash — treat as a failed attempt */
  }
  return { valid: false, needsRehash: false };
}

let dummyHash = null;
/**
 * Spend the same time as a real verification when there is no account to
 * check, so response time does not reveal whether an e-mail is registered.
 */
async function burnVerificationTime(plain) {
  try {
    if (!dummyHash) dummyHash = await hashPassword(crypto.randomBytes(32).toString("hex"));
    await verifyPassword(dummyHash, typeof plain === "string" ? plain : "");
  } catch {
    /* never let this affect the response */
  }
}

module.exports = { hashPassword, verifyPassword, burnVerificationTime, isArgon2, isBcrypt, ARGON2_OPTIONS };
