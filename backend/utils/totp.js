/**
 * TOTP (RFC 6238) — the six-digit codes an authenticator app shows.
 *
 * Implemented here rather than pulled in as a dependency: it is one HMAC and a
 * truncation, the RFC publishes test vectors to check it against, and a library
 * would bring its own release cadence for a security-critical primitive. The
 * vectors are asserted in tests/mfa.selftest.js.
 */
const crypto = require("crypto");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEFAULT_STEP_SECONDS = 30;
const DEFAULT_DIGITS = 6;
/** How many steps either side of "now" are accepted, for clock drift. */
const DEFAULT_WINDOW = 1;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input) {
  const cleaned = String(input).toUpperCase().replace(/[\s=-]/g, "");
  if (!cleaned) throw new Error("Empty base32 secret");
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid base32 character");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A new shared secret: 160 bits, the RFC's recommended size. */
function generateSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

/** RFC 4226 HOTP: the code for one counter value. */
function hotp(secret, counter, digits = DEFAULT_DIGITS) {
  const key = typeof secret === "string" ? base32Decode(secret) : secret;
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", key).update(message).digest();
  // Dynamic truncation (RFC 4226 §5.3): the low nibble of the last byte picks
  // the 4 bytes to read; the top bit is masked off so the value is positive.
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The counter (time step) a timestamp falls in. */
function stepFor(timestamp = Date.now(), stepSeconds = DEFAULT_STEP_SECONDS) {
  return Math.floor(timestamp / 1000 / stepSeconds);
}

function totp(secret, { timestamp = Date.now(), stepSeconds = DEFAULT_STEP_SECONDS, digits = DEFAULT_DIGITS } = {}) {
  return hotp(secret, stepFor(timestamp, stepSeconds), digits);
}

function constantTimeEquals(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Checks a presented code and returns the time step it matched, or null.
 *
 * The step is what makes a code single-use: the caller stores it and refuses
 * any code from the same or an earlier step, so a code seen over someone's
 * shoulder cannot be replayed inside its 30-second window.
 */
function verifyTotp(
  secret,
  presented,
  { timestamp = Date.now(), stepSeconds = DEFAULT_STEP_SECONDS, digits = DEFAULT_DIGITS, window = DEFAULT_WINDOW } = {}
) {
  if (typeof presented !== "string") return null;
  const code = presented.replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) return null;
  const current = stepFor(timestamp, stepSeconds);
  // Compare every candidate even after a match so the answer's timing does not
  // reveal which step was right.
  let matched = null;
  for (let delta = -window; delta <= window; delta += 1) {
    const step = current + delta;
    if (step < 0) continue;
    if (constantTimeEquals(hotp(secret, step, digits), code) && matched === null) matched = step;
  }
  return matched;
}

/** The otpauth:// URI an authenticator app scans. */
function otpauthUrl({ secret, accountName, issuer = "EventHub", digits = DEFAULT_DIGITS, stepSeconds = DEFAULT_STEP_SECONDS }) {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(digits),
    period: String(stepSeconds),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

module.exports = {
  DEFAULT_STEP_SECONDS,
  DEFAULT_DIGITS,
  DEFAULT_WINDOW,
  base32Encode,
  base32Decode,
  generateSecret,
  hotp,
  totp,
  stepFor,
  verifyTotp,
  otpauthUrl,
};
