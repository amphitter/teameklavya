const crypto = require("crypto");
const express = require("express");
const router = express.Router();
const { reminderTick } = require("../services/reminder.service");
const { generateWeeklyDigest } = require("../services/weekly-digest.service");

/**
 * External cron endpoint for Render sleep mitigation.
 * Claude #2: in-process scheduler won't fire if instance asleep.
 * Use external cron (e.g., Upstash QStash, Render cron, GitHub Actions)
 * hitting POST /api/cron/reminders with header x-cron-secret = CRON_SECRET env.
 * Idempotent via Event.reminderSent timestamps — safe to call frequently.
 */

/**
 * CRON_SECRET is the only thing between "the scheduler" and "anyone on the
 * internet". One POST to /api/cron/weekly-digest sends mail to every user the
 * digest is due for and answers with the count; /reminders does the same for
 * event reminders. So a missing secret is not a degraded mode, it is an open
 * mail relay with a JSON response.
 *
 * It used to be one: without CRON_SECRET the reminders endpoint logged a
 * warning and ran anyway, and the digest endpoint did not even warn. That is
 * the configuration nobody notices — the jobs run, the mail goes out, and the
 * endpoint stays open. In production the secret is now required, and a server
 * without one refuses the request and says why.
 *
 * Outside production an unset secret still means "open", so a developer can
 * curl the endpoint on localhost.
 */
function cronVerdict(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV === "production" ? "unconfigured" : "open";
  const provided = req.headers["x-cron-secret"] || req.query.secret;
  if (typeof provided !== "string" || !provided) return "denied";
  // Hash first so the comparison is over equal-length buffers whatever the
  // length of the attempt, and so its timing does not depend on where the
  // first differing byte is.
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(provided), digest(secret)) ? "open" : "denied";
}

function refuseCron(res, verdict) {
  if (verdict === "unconfigured") {
    console.error(
      "[cron] CRON_SECRET is not set in production — refusing the request. " +
        "Set CRON_SECRET and give the same value to the scheduler."
    );
    return res.status(503).json({
      success: false,
      message: "Cron is not configured on this server",
      error: { code: "CRON_NOT_CONFIGURED", message: "Cron is not configured on this server" },
    });
  }
  return res.status(401).json({
    success: false,
    message: "Invalid cron secret",
    error: { code: "UNAUTHORIZED", message: "Invalid cron secret" },
  });
}

router.post("/reminders", async (req, res) => {
  const verdict = cronVerdict(req);
  if (verdict !== "open") return refuseCron(res, verdict);

  try {
    await reminderTick();
    return res.json({ success: true, message: "Reminder tick executed" });
  } catch (err) {
    console.error("[cron] reminder tick failed:", err.message);
    return res.status(500).json({
      success: false,
      message: "Reminder tick failed",
      error: { code: "INTERNAL", message: err.message },
    });
  }
});

// Weekly digest trigger
router.post("/weekly-digest", async (req, res) => {
  const verdict = cronVerdict(req);
  if (verdict !== "open") return refuseCron(res, verdict);

  try {
    const count = await generateWeeklyDigest();
    return res.json({ success: true, sent: count });
  } catch (err) {
    console.error("[cron] weekly digest failed:", err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Health for cron monitoring — no side effect, so no secret.
router.get("/health", (req, res) => {
  res.json({ status: "OK", service: "cron", timestamp: new Date().toISOString() });
});

module.exports = router;
