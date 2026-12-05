"use strict";
/**
 * An access token the way the server issues one: bound to a real session row.
 *
 *   const token = await sessionTokenFor(user);
 *
 * Since the session work, an access token is only half of a credential. It
 * names a session (`sid`), and `requireAuth` refuses it unless that session
 * exists and has not been revoked — so "log this user in" in a test means
 * creating the session too.
 *
 * Several suites predate that and still sign `{ id, role, purpose: "auth" }`
 * with jsonwebtoken. Those tokens are now rejected by design (they are exactly
 * what a stolen pre-session token looks like), which is why those suites fail
 * at the first request with 401 "Invalid token" and report nothing about
 * authorization. They import this instead.
 */
const crypto = require("crypto");
const { signAccessToken } = require("../../utils/tokens");
const Session = require("../../models/session.model");

const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

/**
 * @param user            a User document (or anything with _id, role, email)
 * @param {object} [opts]
 * @param {boolean} [opts.mfaVerified=false]  true for a session that answered
 *        the second factor. An ordinary password sign-in is false; the
 *        privileged-access gate only cares when the account has MFA switched on.
 */
async function sessionTokenFor(user, { mfaVerified = false } = {}) {
  const session = await Session.create({
    userId: user._id,
    familyId: crypto.randomUUID(),
    tokenHash: crypto.randomBytes(32).toString("hex"),
    expiresAt: new Date(Date.now() + THIRTY_DAYS),
    authMethod: "pwd",
    mfaVerifiedAt: mfaVerified ? new Date() : null,
  });
  return signAccessToken(user, session._id, { mfaVerified });
}

module.exports = { sessionTokenFor };
