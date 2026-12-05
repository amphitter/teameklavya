// models/knownDevice.model.js
/**
 * One row per (account, browser) that has signed in.
 *
 * A session row is not enough to answer "have we seen this device before?":
 * sessions expire after 30 days and `logout-all` leaves nothing to compare
 * against, so a user who signs out everywhere would get a "new device" mail on
 * every sign-in. This is the durable record the sign-in alert reads.
 *
 * The user-agent is stored so the account's device list can be shown later;
 * it is a browser string, not a credential.
 */
const mongoose = require("mongoose");

const knownDeviceSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    /** SHA-256 of the normalized user-agent — the identity of the device. */
    uaHash: { type: String, required: true },
    userAgent: { type: String, default: "" },
    /** "Chrome on Windows" — what the alert e-mail says. */
    label: { type: String, default: "" },
    /** Last seen network: an IPv4 /24 or an IPv6 /48, never a full address. */
    ipPrefix: { type: String, default: "" },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

knownDeviceSchema.index({ userId: 1, uaHash: 1 }, { unique: true });

module.exports = mongoose.model("KnownDevice", knownDeviceSchema);
