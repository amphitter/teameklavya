// models/usedCode.model.js
/**
 * One-time codes that have already been spent (OAuth exchange codes, and any
 * other single-use token). The unique hash makes a replay fail; the TTL index
 * removes the record once the code could no longer be valid anyway.
 */
const mongoose = require("mongoose");

const usedCodeSchema = new mongoose.Schema(
  {
    codeHash: { type: String, required: true, unique: true },
    purpose: { type: String, default: "" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

usedCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("UsedCode", usedCodeSchema);
