/**
 * Socket.IO authentication middleware — Trust & Safety hardened.
 * Identity is ALWAYS derived from the JWT in the handshake.
 * Suspended/banned accounts blocked, tokenVersion revocation enforced.
 */
const User = require("../models/user.model");
const { verifyAccessToken } = require("../utils/tokens");
const { sessionAuthState } = require("../services/session.service");

async function socketAuth(socket, next) {
  try {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) {
      return next(new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Authentication required" })));
    }
    const verified = verifyAccessToken(token);
    if (!verified.ok) {
      return next(new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Invalid or expired token" })));
    }
    const decoded = verified.payload;
    let mfaVerified = false;
    if (decoded.sid) {
      const state = await sessionAuthState(decoded.sid);
      if (!state.active) {
        return next(new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Session revoked" })));
      }
      mfaVerified = state.mfaVerified;
    }

    const user = await User.findById(decoded.id).select("suspendedAt suspensionExpiresAt bannedAt banReason tokenVersion").lean();
    if (!user) {
      return next(new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Account no longer exists" })));
    }
    if (user.bannedAt) {
      return next(new Error(JSON.stringify({ code: "NOT_AUTHORIZED", message: user.banReason ? `Banned: ${user.banReason}` : "Account banned" })));
    }
    if (user.suspendedAt) {
      if (user.suspensionExpiresAt && new Date(user.suspensionExpiresAt).getTime() < Date.now()) {
        // expired suspension - allow, cleanup job will clear
      } else {
        return next(new Error(JSON.stringify({ code: "NOT_AUTHORIZED", message: "Your account has been suspended" })));
      }
    }
    if (decoded.tokenVersion !== undefined && user.tokenVersion !== undefined) {
      if (decoded.tokenVersion !== user.tokenVersion) {
        return next(new Error(JSON.stringify({ code: "AUTH_FAILED", message: "Session revoked" })));
      }
    }

    socket.data.user = { id: String(decoded.id), tokenVersion: decoded.tokenVersion, sessionId: decoded.sid || null };
    socket.data.mfaVerified = mfaVerified;
    next();
  } catch (error) {
    next(new Error(JSON.stringify({ code: "INTERNAL", message: "Authentication check failed" })));
  }
}

module.exports = { socketAuth };
