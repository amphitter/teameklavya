// models/mfaChallenge.model.js
/**
 * The half-finished sign-in between "password accepted" and "second factor
 * accepted".
 *
 * It is a row rather than a signed token because a token cannot be revoked or
 * counted: a five-minute JWT with a six-digit code beside it would let an
 * attacker who captured it try as many codes as the IP limiter allows. Here
 * every wrong guess is counted against THIS challenge, and the row is deleted
 * the moment it is solved. The TTL index removes abandoned ones.
 */
const mongoose = require("mongoose");

const mfaChallengeSchema = new mongoose.Schema(
  {
    /** SHA-256 (keyed) of the opaque token handed to the client. */
    tokenHash: { type: String, required: true, unique: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    attempts: { type: Number, default: 0 },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

mfaChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("MfaChallenge", mfaChallengeSchema);
