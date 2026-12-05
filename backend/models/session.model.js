// models/session.model.js
/**
 * One row per issued refresh token. Rotation keeps the replaced row (with
 * `replacedBy` set) so that a replayed token is detectable; the TTL index
 * removes it once the token's natural lifetime is over.
 */
const mongoose = require("mongoose");

const sessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    /** Shared by every token in one rotation chain; revoking the family logs the device out. */
    familyId: { type: String, required: true, index: true },
    /** SHA-256 of the refresh token — the token itself is never stored. */
    tokenHash: { type: String, required: true, unique: true },
    replacedBy: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, default: null },
    userAgent: { type: String, default: "" },
    ip: { type: String, default: "" },
    lastUsedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    /** How the first factor was answered: "pwd" or "oauth". Inherited on rotation. */
    authMethod: { type: String, default: "pwd" },
    /**
     * When this session answered the second factor. Null for a session that
     * only ever presented a password — including every session created before
     * MFA was switched on. The privileged-access gate reads this, so a stolen
     * password cannot be traded for admin rights on an account that has MFA.
     */
    mfaVerifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ userId: 1, revokedAt: 1, lastUsedAt: -1 });

module.exports = mongoose.model("Session", sessionSchema);
