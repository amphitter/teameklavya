/**
 * Encryption at rest for the TOTP shared secret.
 *
 * Unlike a reset code, the TOTP secret must be recoverable — the server has to
 * recompute the code the user is typing. Stored in the clear, a database dump
 * hands the attacker every second factor on the platform. It is therefore
 * sealed with AES-256-GCM under a key that lives in the environment, so the
 * dump alone is useless.
 *
 * Key: `MFA_ENCRYPTION_KEY` when set, otherwise `AUTH_TOKEN_SECRET`, otherwise
 * `JWT_SECRET` — an existing deployment needs no new configuration. Rotating
 * the key makes existing secrets undecryptable, which is why the decrypt path
 * returns null (and the user is asked to re-enrol) instead of throwing.
 */
const crypto = require("crypto");

const VERSION = "v1";

const key = () => {
  const secret = process.env.MFA_ENCRYPTION_KEY || process.env.AUTH_TOKEN_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error("MFA_ENCRYPTION_KEY (or AUTH_TOKEN_SECRET / JWT_SECRET) is not configured");
  return crypto.createHash("sha256").update(`eventhub:mfa-secret:${secret}`).digest();
};

function encryptSecret(plaintext) {
  if (typeof plaintext !== "string" || !plaintext) throw new Error("Nothing to encrypt");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

/** Returns the plaintext, or null when the value is unreadable with this key. */
function decryptSecret(payload) {
  if (typeof payload !== "string" || !payload) return null;
  const [version, iv, tag, ciphertext] = payload.split(":");
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    // Wrong key, or the value was tampered with: the GCM tag does not verify.
    return null;
  }
}

module.exports = { encryptSecret, decryptSecret };
