/**
 * Session lifecycle — issue, rotate, revoke.
 * ────────────────────────────────────────────────────────────────────────
 * A session is a rotation chain ("family") of refresh tokens. Every use of a
 * refresh token issues a new one and marks the old one replaced. Presenting a
 * replaced token again means the token leaked, so the whole family is revoked
 * and the user's access tokens are invalidated (`tokenVersion` + 1).
 *
 * A short grace window after a rotation treats a near-simultaneous second
 * request as a benign race (two 401s, two refresh calls) rather than an attack:
 * it is answered with REFRESH_SUPERSEDED and nothing is revoked.
 */
const crypto = require("crypto");
const Session = require("../models/session.model");
const UsedCode = require("../models/usedCode.model");
const User = require("../models/user.model");
const {
  signAccessToken,
  generateRefreshToken,
  hashRefreshToken,
  refreshTokenExpiry,
} = require("../utils/tokens");

const ROTATION_GRACE_MS = Number(process.env.REFRESH_ROTATION_GRACE_MS || 10_000);

class SessionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SessionError";
    this.code = code;
  }
}

const metaOf = (meta = {}) => ({
  userAgent: String(meta.userAgent || "").slice(0, 300),
  ip: String(meta.ip || "").slice(0, 64),
  authMethod: meta.authMethod === "oauth" ? "oauth" : "pwd",
});

const signFor = (user, session) =>
  signAccessToken(user, session._id, {
    authMethod: session.authMethod,
    mfaVerified: Boolean(session.mfaVerifiedAt),
  });

/** Start a new session (new family) for a user who has just authenticated. */
async function issueSession(user, meta = {}) {
  const { token, hash } = generateRefreshToken();
  const session = await Session.create({
    userId: user._id,
    familyId: crypto.randomUUID(),
    tokenHash: hash,
    ...metaOf(meta),
    // Only set when the caller has just answered a second-factor challenge.
    mfaVerifiedAt: meta.mfaVerified ? new Date() : null,
    expiresAt: refreshTokenExpiry(),
  });
  return { accessToken: signFor(user, session), refreshToken: token, session };
}

async function revokeFamily(familyId, reason) {
  await Session.updateMany(
    { familyId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokeReason: reason } }
  );
}

/** Exchange a refresh token for a new pair, rotating the old token. */
async function rotateSession(refreshToken, meta = {}) {
  if (typeof refreshToken !== "string" || !refreshToken) {
    throw new SessionError("NO_REFRESH_TOKEN", "No refresh token");
  }
  const session = await Session.findOne({ tokenHash: hashRefreshToken(refreshToken) });
  if (!session) throw new SessionError("INVALID_REFRESH_TOKEN", "Invalid refresh token");

  if (session.replacedBy) {
    const age = Date.now() - new Date(session.updatedAt || session.createdAt).getTime();
    if (age <= ROTATION_GRACE_MS) {
      throw new SessionError("REFRESH_SUPERSEDED", "This refresh token has already been rotated");
    }
    // Replay of a token that should be dead: treat the whole chain as stolen.
    await revokeFamily(session.familyId, "refresh_token_reuse");
    await User.updateOne({ _id: session.userId }, { $inc: { tokenVersion: 1 } });
    throw new SessionError("REFRESH_TOKEN_REUSE", "Refresh token reuse detected");
  }
  if (session.revokedAt) throw new SessionError("SESSION_REVOKED", "Session has been revoked");
  if (session.expiresAt && session.expiresAt.getTime() <= Date.now()) {
    throw new SessionError("REFRESH_TOKEN_EXPIRED", "Refresh token expired");
  }

  const user = await User.findById(session.userId);
  if (!user) {
    await revokeFamily(session.familyId, "user_deleted");
    throw new SessionError("USER_NOT_FOUND", "Account no longer exists");
  }
  if (user.bannedAt || user.suspendedAt) {
    await revokeFamily(session.familyId, "account_restricted");
    throw new SessionError("ACCOUNT_RESTRICTED", "Account is suspended or banned");
  }

  const next = generateRefreshToken();
  session.replacedBy = next.hash;
  session.lastUsedAt = new Date();
  await session.save();

  const successor = await Session.create({
    userId: user._id,
    familyId: session.familyId,
    tokenHash: next.hash,
    ...metaOf(meta),
    // Rotation must not change what the session has proved.
    authMethod: session.authMethod,
    mfaVerifiedAt: session.mfaVerifiedAt,
    expiresAt: refreshTokenExpiry(),
  });
  return { accessToken: signFor(user, successor), refreshToken: next.token, session: successor };
}

/** End the session that owns this refresh token (and its rotation chain). */
async function revokeByRefreshToken(refreshToken, reason = "logout") {
  if (typeof refreshToken !== "string" || !refreshToken) return false;
  const session = await Session.findOne({ tokenHash: hashRefreshToken(refreshToken) });
  if (!session) return false;
  await revokeFamily(session.familyId, reason);
  return true;
}

/** End every session of a user; `exceptFamilyId` keeps the caller's own device. */
async function revokeAllForUser(userId, reason = "logout_all", { exceptFamilyId = null } = {}) {
  const filter = { userId, revokedAt: null };
  if (exceptFamilyId) filter.familyId = { $ne: exceptFamilyId };
  const result = await Session.updateMany(filter, { $set: { revokedAt: new Date(), revokeReason: reason } });
  return result.modifiedCount ?? result.nModified ?? 0;
}

async function revokeById(userId, sessionId, reason = "revoked_by_user") {
  const session = await Session.findOne({ _id: sessionId, userId });
  if (!session) return false;
  await revokeFamily(session.familyId, reason);
  return true;
}

/** Active sessions of a user, newest use first — one row per device. */
async function listSessions(userId) {
  return Session.find({ userId, revokedAt: null, replacedBy: null })
    .select("_id familyId userAgent ip createdAt lastUsedAt expiresAt")
    .sort({ lastUsedAt: -1 })
    .lean();
}

/** Is the session an access token was minted for still alive? */
async function isSessionActive(sessionId) {
  if (!sessionId) return false;
  return Boolean(await Session.exists({ _id: sessionId, revokedAt: null }));
}

/** Liveness plus "has this session answered a second factor?" in one read. */
async function sessionAuthState(sessionId) {
  if (!sessionId) return { active: false, mfaVerified: false };
  const session = await Session.findById(sessionId).select("revokedAt mfaVerifiedAt").lean();
  if (!session || session.revokedAt) return { active: false, mfaVerified: false };
  return { active: true, mfaVerified: Boolean(session.mfaVerifiedAt) };
}

/** Record that this session has answered a second-factor challenge. */
async function markMfaVerified(sessionId) {
  if (!sessionId) return false;
  const result = await Session.updateOne(
    { _id: sessionId, revokedAt: null },
    { $set: { mfaVerifiedAt: new Date() } }
  );
  return Boolean(result && result.modifiedCount === 1);
}

/**
 * End every session of a user except the one named. Used when the security of
 * the account changes (MFA on or off): the other devices were authenticated
 * under the old rules, so they start again. An unknown session id revokes all
 * of them — the safe direction.
 */
async function revokeOtherSessions(userId, sessionId, reason) {
  const current = sessionId ? await Session.findById(sessionId).select("familyId").lean() : null;
  return revokeAllForUser(userId, reason, { exceptFamilyId: current ? current.familyId : null });
}

/**
 * The second caller of a near-simultaneous rotation (two tabs of the same
 * browser refreshing at once). It presented a token that was valid a moment
 * ago, and the browser already received the successor cookie from the first
 * response, so nothing is rotated and nothing is cleared: the caller gets an
 * access token for the live successor session.
 *
 * Returns null when there is no live successor to resume — the chain rotated
 * again in the meantime, the session was revoked, or the window has passed.
 * The caller should then answer "retry with the newer cookie", never a logout.
 */
async function resumeSupersededSession(refreshToken) {
  if (typeof refreshToken !== "string" || !refreshToken) return null;
  const session = await Session.findOne({ tokenHash: hashRefreshToken(refreshToken) });
  if (!session || !session.replacedBy) return null;
  const age = Date.now() - new Date(session.updatedAt || session.createdAt).getTime();
  if (age > ROTATION_GRACE_MS) return null;

  const successor = await Session.findOne({
    tokenHash: session.replacedBy,
    familyId: session.familyId,
    revokedAt: null,
    replacedBy: null,
  });
  if (!successor) return null;
  if (successor.expiresAt && successor.expiresAt.getTime() <= Date.now()) return null;

  const user = await User.findById(session.userId);
  if (!user || user.bannedAt || user.suspendedAt) return null;
  return { accessToken: signFor(user, successor), session: successor };
}

/**
 * Record a one-time code as spent. Returns false when it was already used —
 * the unique index makes the second write fail, so a replay cannot race in.
 */
async function consumeOneTimeCode(codeId, ttlMs, purpose = "") {
  try {
    await UsedCode.create({
      codeHash: hashRefreshToken(`code:${codeId}`),
      purpose,
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return true;
  } catch (error) {
    if (error && error.code === 11000) return false;
    throw error;
  }
}

module.exports = {
  SessionError,
  ROTATION_GRACE_MS,
  issueSession,
  rotateSession,
  resumeSupersededSession,
  revokeByRefreshToken,
  revokeAllForUser,
  revokeById,
  listSessions,
  isSessionActive,
  sessionAuthState,
  markMfaVerified,
  revokeOtherSessions,
  consumeOneTimeCode,
};
