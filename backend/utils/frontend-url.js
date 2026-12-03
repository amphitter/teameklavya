'use strict';

/**
 * FRONTEND_URL does two different jobs in this codebase:
 *
 *   1. The CORS / Socket.IO allowlist — which accepts a COMMA-SEPARATED list
 *      (see config/cors-origins.js).
 *   2. The base for links handed to humans: verification emails, event URLs,
 *      RSVP links and the Google OAuth redirect.
 *
 * Job 2 needs exactly ONE origin. Interpolating process.env.FRONTEND_URL
 * directly turns a multi-origin allowlist into
 *
 *   "https://eventhub.ayanam.in,https://www.eventhub.ayanam.in/verify-email?token=…"
 *
 * — a dead link in a user's inbox. So every link builder goes through this
 * helper, which returns the first valid origin with trailing slashes stripped.
 *
 * Returns '' when FRONTEND_URL is unset or malformed. Callers keep working
 * (relative paths), and production logs a warning so the misconfiguration is
 * visible instead of silently shipping broken emails.
 */
function frontendBaseUrl() {
  const raw = String(process.env.FRONTEND_URL || '').trim();

  if (raw) {
    for (const part of raw.split(',')) {
      const candidate = part.trim().replace(/\/+$/, '');
      if (/^https?:\/\//i.test(candidate)) return candidate;
    }
  }

  if (process.env.NODE_ENV === 'production') {
    console.warn(
      '[frontend-url] FRONTEND_URL is not set (or has no http(s) origin) — ' +
        'email links and OAuth redirects will be relative and will not work. ' +
        'Set FRONTEND_URL to your deployed frontend URL, e.g. https://eventhub.ayanam.in'
    );
  }

  return '';
}

module.exports = { frontendBaseUrl };
