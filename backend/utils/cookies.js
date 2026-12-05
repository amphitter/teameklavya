/**
 * Refresh-token cookie and the CSRF guard for cookie-authenticated routes.
 * ─────────────────────────────────────────────────────────────────────────
 * The refresh token lives in an HttpOnly cookie so script running in the page
 * cannot read it. Two independent defences protect the routes that accept it:
 *
 *   1. SameSite (Lax by default) — a cross-site POST never carries the cookie.
 *   2. requireSameOrigin — the request must carry `X-Requested-With`, which a
 *      cross-site form cannot set, and its `Origin`, when present, must be in
 *      the CORS allowlist.
 *
 * The cookie is scoped to `/api/auth`, so it is not attached to ordinary API
 * calls (those use the short-lived access token in the Authorization header).
 */
const { expandOrigins } = require("../config/cors-origins");
const { REFRESH_TOKEN_TTL_DAYS } = require("./tokens");
const { ERROR_CODES } = require("./app-error");

const REFRESH_COOKIE = "eh_refresh";

const allowedOrigins = new Set(
  expandOrigins(
    (process.env.FRONTEND_URL || "http://localhost:3000")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  )
);

function cookieOptions() {
  const sameSite = (process.env.COOKIE_SAMESITE || "lax").toLowerCase();
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production" || sameSite === "none",
    sameSite: sameSite === "none" ? "none" : sameSite === "strict" ? "strict" : "lax",
    path: "/api/auth",
    maxAge: REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE, token, cookieOptions());
}

function clearRefreshCookie(res) {
  const { maxAge, ...rest } = cookieOptions();
  res.clearCookie(REFRESH_COOKIE, rest);
}

/** Minimal cookie-header parser (no cookie-parser dependency). */
function parseCookies(header) {
  const out = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      out[key] = part.slice(index + 1).trim();
    }
  }
  return out;
}

function readRefreshCookie(req) {
  return parseCookies(req.headers?.cookie)[REFRESH_COOKIE] || null;
}

/** Express guard for routes that authenticate with the refresh cookie. */
function requireSameOrigin(req, res, next) {
  const origin = req.headers?.origin;
  if (origin && !allowedOrigins.has(origin)) {
    return res.status(403).json({ success: false, code: ERROR_CODES.CSRF_ORIGIN, message: "Origin not allowed" });
  }
  if (req.headers?.["x-requested-with"] !== "XMLHttpRequest") {
    return res.status(403).json({
      success: false,
      code: ERROR_CODES.CSRF_HEADER,
      message: "X-Requested-With: XMLHttpRequest is required",
    });
  }
  return next();
}

module.exports = {
  REFRESH_COOKIE,
  allowedOrigins,
  cookieOptions,
  setRefreshCookie,
  clearRefreshCookie,
  parseCookies,
  readRefreshCookie,
  requireSameOrigin,
};
