/**
 * One-way digests for short-lived secrets that must be verified but never
 * stored in the clear: the password-reset code, the reset token and the
 * e-mail verification token.
 *
 * Keyed (HMAC-SHA256) rather than a bare SHA-256 because the reset code is six
 * digits. A plain hash of "042317" can be reversed from a database dump in
 * milliseconds — there are only a million candidates. With a server-side key,
 * the dump on its own is useless; the attacker also needs the key, which lives
 * in the environment and never in the database.
 *
 * The key is `AUTH_TOKEN_SECRET`, falling back to `JWT_SECRET` so an existing
 * deployment needs no new configuration. Rotating either invalidates codes that
 * are in flight, which costs a user one extra "send me a new code" at worst.
 */
const crypto = require("crypto");

const DIGEST_PREFIX = "d1:";

const key = () => {
  const secret = process.env.AUTH_TOKEN_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error("AUTH_TOKEN_SECRET (or JWT_SECRET) is not configured");
  // Domain-separated from the JWT signing key so the same secret never produces
  // the same bytes for two different purposes.
  return crypto.createHash("sha256").update(`eventhub:account-token:${secret}`).digest();
};

/** The digest that is stored for `value`. Deterministic, so it can be compared. */
function hashSecret(value) {
  return DIGEST_PREFIX + crypto.createHmac("sha256", key()).update(String(value)).digest("hex");
}

/** Was this string written by hashSecret()? */
function isDigest(stored) {
  return typeof stored === "string" && stored.startsWith(DIGEST_PREFIX) && stored.length === DIGEST_PREFIX.length + 64;
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Does `presented` match what is stored?
 *
 * Handles both the digest written since this release and a value written in
 * the clear by an earlier one — an e-mail already sitting in someone's inbox
 * must keep working across the deploy — in constant time either way.
 */
function matchesStored(presented, stored) {
  if (typeof presented !== "string" || !presented) return false;
  if (typeof stored !== "string" || !stored) return false;
  if (isDigest(stored)) return safeEqual(hashSecret(presented), stored);
  return safeEqual(presented, stored);
}

module.exports = { DIGEST_PREFIX, hashSecret, isDigest, matchesStored, safeEqual };
