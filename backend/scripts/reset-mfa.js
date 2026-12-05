/**
 * EventHub — break-glass MFA reset from the command line.
 *
 * For the case the admin API cannot serve: the only administrator has lost
 * their authenticator AND their recovery codes, so there is nobody with a
 * verified session left to reset them through POST /admin/users/:id/mfa-reset.
 *
 *   MFA_RESET_EMAIL=admin@aynam.in node scripts/reset-mfa.js
 *
 * It needs access to the server's environment (MONGO_URI, JWT_SECRET), which
 * is the point: a password alone must not be able to remove a second factor.
 * Every session of the account is ended and its tokens invalidated, and the
 * owner is e-mailed — the account is back to password-only sign-in.
 */
const mongoose = require("mongoose");
require("dotenv").config();
const User = require("../models/user.model");
const mfaService = require("../services/mfa.service");
const sessionService = require("../services/session.service");
const emailService = require("../services/email.service");
const templates = require("../services/emailTemplates");

(async () => {
  const email = (process.env.MFA_RESET_EMAIL || "").toLowerCase().trim();
  if (!email) {
    console.error("✖ MFA_RESET_EMAIL is required.\n  Example: MFA_RESET_EMAIL=admin@aynam.in node scripts/reset-mfa.js");
    process.exit(1);
  }
  if (!process.env.MONGO_URI) {
    console.error("✖ MONGO_URI environment variable is required.");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);
  try {
    const user = await User.findOne({ email }).select("_id firstName email").lean();
    if (!user) {
      console.error(`✖ No account with that address.`);
      process.exitCode = 1;
      return;
    }

    const result = await mfaService.resetForUser(user._id);
    if (!result.wasEnabled) {
      console.log("ℹ Two-factor authentication was not on for that account. Nothing changed.");
      return;
    }

    await sessionService.revokeAllForUser(user._id, "mfa_reset");
    await User.updateOne({ _id: user._id }, { $inc: { tokenVersion: 1 } });

    const { html, text } = templates.mfaReset({ user, supportEmail: process.env.SUPPORT_EMAIL || "" });
    await emailService
      .send({ to: user.email, subject: "Two-factor authentication was reset on your EventHub account", html, text })
      .catch((error) => console.error(`⚠ The notice e-mail could not be sent: ${(error && error.message) || error}`));

    console.log("✅ Two-factor authentication reset. All sessions ended; the owner has been e-mailed.");
  } finally {
    await mongoose.disconnect();
  }
})().catch((error) => {
  console.error("✖ Reset failed:", error.message);
  process.exit(1);
});
