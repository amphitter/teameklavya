/**
 * Which accounts are "privileged", and whether they have satisfied a second
 * factor.
 *
 * A password alone must not be enough to suspend a user, delete an event, read
 * every attendee's registration answers, or drive a live session as an
 * organizer. These are the actions whose abuse is not recoverable by resetting
 * a password afterwards, so an account that has opted into MFA cannot use them
 * on a session that never passed the second factor.
 *
 * The rule is opt-in for now (see SECURITY_AUDIT.md, SEC-03): the platform has
 * one permanent administrator and no enforced enrolment yet, and an admin who
 * is locked out of their own platform cannot fix anything. Enrolment is
 * verified, and this gate makes an enrolled second factor actually mean
 * something. Flipping the default to required is one environment variable —
 * `MFA_REQUIRE_PRIVILEGED=1` — once enrolment has happened.
 */
const User = require("../models/user.model");
const OrganizationMembership = require("../models/organizationMembership.model");
const { ERROR_CODES } = require("../utils/app-error");
const { isSuperAdminEmail } = require("./ownership.service");

/** Org roles that can manage an event (matches event-permissions.service.js). */
const ORGANIZATION_EVENT_ROLES = new Set(["OWNER", "ADMIN", "EVENT_MANAGER"]);

const isRequired = () => String(process.env.MFA_REQUIRE_PRIVILEGED || "").toLowerCase() === "1";

/** False only when explicitly disabled — the escape hatch for an incident. */
const isEnforced = () => String(process.env.MFA_ENFORCEMENT || "1").toLowerCase() !== "0";

function hasPrivilegedFlag(user) {
  if (!user) return false;
  if (user.role === "admin") return true;
  return Boolean(user.email && isSuperAdminEmail(user.email));
}

/** True for a platform admin, a super admin, or a manager of any organization. */
async function isPrivilegedUser(user) {
  if (!user) return false;
  if (hasPrivilegedFlag(user)) return true;
  const userId = user.id || user._id;
  if (!userId) return false;
  const membership = await OrganizationMembership.findOne({
    userId,
    status: "ACTIVE",
    role: { $in: [...ORGANIZATION_EVENT_ROLES] },
  })
    .select("_id")
    .lean();
  return Boolean(membership);
}

/**
 * The one rule every caller shares.
 *
 *   - an account that has MFA switched on may only act on a session that
 *     answered the second factor;
 *   - when enrolment is mandatory (`requireEnrollment`, or
 *     MFA_REQUIRE_PRIVILEGED=1) a privileged account that has not enrolled is
 *     refused until it does.
 *
 * `mfaVerified` comes from the session row (services/session.service.js
 * `sessionAuthState`), never from the request body or a client-held value.
 *
 * @returns {Promise<{allowed: boolean, enrolled: boolean}>}
 */
async function evaluateAccess(userId, mfaVerified, { requireEnrollment = false } = {}) {
  if (!isEnforced()) return { allowed: true, enrolled: false };
  if (!userId) return { allowed: false, enrolled: false };

  const account = await User.findById(userId).select("email role mfa.enabled").lean();
  // An unknown account is `requireAuth`'s problem, not this one's.
  if (!account) return { allowed: true, enrolled: false };

  const enrolled = Boolean(account.mfa && account.mfa.enabled);
  if (enrolled) return mfaVerified ? { allowed: true, enrolled } : { allowed: false, enrolled };
  if (!requireEnrollment && !isRequired()) return { allowed: true, enrolled };

  const privileged = await isPrivilegedUser({ id: userId, role: account.role, email: account.email });
  return privileged ? { allowed: false, enrolled } : { allowed: true, enrolled };
}

/** `evaluateAccess` as a yes/no — for the socket and live-state call sites. */
async function isMfaSatisfied(userId, mfaVerified) {
  return (await evaluateAccess(userId, mfaVerified)).allowed;
}

/** The two refusals, worded once so every gate answers the same way. */
function refusal(verdict) {
  return verdict.enrolled
    ? {
        message: "This action needs two-factor verification. Please sign in again with your authenticator code.",
        mfaEnrolled: true,
      }
    : {
        message: "Two-factor authentication is required for this account before you can use this action.",
        mfaEnrolled: false,
      };
}

function errorBody(message, extra = {}) {
  return { success: false, message, error: { code: ERROR_CODES.MFA_REQUIRED, message }, ...extra };
}

/**
 * Express guard for privileged routes. Runs after `requireAuth`.
 *
 * Refuses with 403 `MFA_REQUIRED` in two cases:
 *   - the account has MFA, and this session did not pass the second factor;
 *   - `requireEnrollment` is set (or MFA_REQUIRE_PRIVILEGED=1), the account is
 *     privileged, and it has not enrolled.
 */
function requireMfaIfPrivileged({ requireEnrollment = false } = {}) {
  return async function mfaGate(req, res, next) {
    try {
      const userId = req.user && req.user.id;
      if (!userId) return next(); // requireAuth already rejected

      const verdict = await evaluateAccess(userId, Boolean(req.session && req.session.mfaVerified), { requireEnrollment });
      if (verdict.allowed) return next();

      const { message, mfaEnrolled } = refusal(verdict);
      return res.status(403).json(errorBody(message, { mfaRequired: true, mfaEnrolled }));
    } catch (error) {
      // Fail closed: an authorization check that could not run is not a pass.
      console.error("[mfa] privileged access check failed:", (error && error.message) || error);
      return res.status(500).json({
        success: false,
        message: "Authorization check failed",
        error: { code: "INTERNAL_ERROR", message: "Authorization check failed" },
      });
    }
  };
}

module.exports = {
  ORGANIZATION_EVENT_ROLES,
  isRequired,
  isEnforced,
  hasPrivilegedFlag,
  isPrivilegedUser,
  evaluateAccess,
  isMfaSatisfied,
  refusal,
  requireMfaIfPrivileged,
};
