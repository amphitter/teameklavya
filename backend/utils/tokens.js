/**
 * Session tokens — short-lived access JWTs and opaque refresh tokens.
 * ────────────────────────────────────────────────────────────────────────
 * Access token : JWT, 15 minutes, bound to one session (`sid`), with issuer
 *                and audience so it cannot be replayed against another service.
 * Refresh token: 256 bits of randomness, never a JWT. Only its SHA-256 hash is
 *                stored, so a database read cannot recover a usable token.
 *
 * Tokens issued before this module existed (7-day JWTs without `typ`, `sid`,
 * `iss` or `aud`) are rejected unless AUTH_ALLOW_LEGACY_TOKENS=true, which
 * exists only to ease a staged rollout.
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const ISSUER = "eventhub";
const AUDIENCE = "eventhub-web";
/**
 * The two-minute code Google sign-in hands to the browser is a JWT too, and
 * it is signed with the same key. A separate audience keeps the two kinds of
 * token disjoint: an exchange code is refused wherever an access token is
 * expected, and an access token is refused at the exchange — by the `aud`
 * claim, not by a `purpose` check somebody can forget.
 */
const OAUTH_CODE_AUDIENCE = "eventhub-oauth-code";
const ACCESS_TOKEN_TTL = process.env.ACCESS_TOKEN_TTL || "15m";
const REFRESH_TOKEN_TTL_DAYS = Number(process.env.REFRESH_TOKEN_TTL_DAYS || 30);
const ALLOW_LEGACY_TOKENS = process.env.AUTH_ALLOW_LEGACY_TOKENS === "true";

/** Seconds an access token is valid for — returned to clients as `expiresIn`. */
function accessTokenSeconds() {
  const match = /^(\d+)([smhd])$/.exec(ACCESS_TOKEN_TTL);
  if (!match) return 900;
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
  return Number(match[1]) * unit;
}

/**
 * @param {object} user
 * @param {string} sessionId
 * @param {{authMethod?: string, mfaVerified?: boolean}} [state]
 *   `amr` (RFC 8176) records HOW this session authenticated: `pwd` or `oauth`,
 *   plus `mfa` when the second factor was answered. It is informational — the
 *   session row is the authority and every gate reads it from there — but it
 *   makes a token self-describing for logs and for other services.
 */
function signAccessToken(user, sessionId, { authMethod = "pwd", mfaVerified = false } = {}) {
  if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
  const amr = [authMethod === "oauth" ? "oauth" : "pwd"];
  if (mfaVerified) amr.push("mfa");
  return jwt.sign(
    {
      sub: String(user._id),
      id: String(user._id),
      role: user.role,
      email: user.email,
      purpose: "auth",
      typ: "access",
      sid: String(sessionId),
      tokenVersion: user.tokenVersion || 0,
      amr,
      jti: crypto.randomUUID(),
    },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL, issuer: ISSUER, audience: AUDIENCE }
  );
}

/**
 * Verify an access token.
 * @returns {{ok: true, payload: object} | {ok: false, reason: string}}
 */
function verifyAccessToken(token) {
  if (typeof token !== "string" || !token) return { ok: false, reason: "missing" };
  if (!process.env.JWT_SECRET) return { ok: false, reason: "misconfigured" };
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { issuer: ISSUER, audience: AUDIENCE });
    if (payload.typ !== "access" || payload.purpose !== "auth" || !payload.sid) {
      return { ok: false, reason: "wrong_type" };
    }
    return { ok: true, payload };
  } catch (error) {
    if (ALLOW_LEGACY_TOKENS && error.name !== "TokenExpiredError") {
      // Rollout escape hatch: a pre-session token, accepted without iss/aud.
      try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        if (payload.purpose === "auth" && !payload.typ) return { ok: true, payload, legacy: true };
      } catch {
        /* fall through */
      }
    }
    return { ok: false, reason: error.name === "TokenExpiredError" ? "expired" : "invalid" };
  }
}

const hashRefreshToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

function generateRefreshToken() {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, hash: hashRefreshToken(token) };
}

function refreshTokenExpiry(from = new Date()) {
  return new Date(from.getTime() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
}

module.exports = {
  ISSUER,
  AUDIENCE,
  OAUTH_CODE_AUDIENCE,
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL_DAYS,
  ALLOW_LEGACY_TOKENS,
  accessTokenSeconds,
  signAccessToken,
  verifyAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  refreshTokenExpiry,
};
