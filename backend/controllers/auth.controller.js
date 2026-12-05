const { validationResult } = require('express-validator');
const { hashPassword, verifyPassword, burnVerificationTime } = require('../utils/password');
const User = require('../models/user.model');
const emailService = require('../services/email.service');
const templates = require('../services/emailTemplates');
const recovery = require('../services/account-recovery.service');
const { hashSecret } = require('../utils/secret-hash');
const { frontendBaseUrl } = require('../utils/frontend-url');
const { isSuperAdminUser } = require('../services/ownership.service');
const sessionService = require('../services/session.service');
const mfaService = require('../services/mfa.service');
const accountThrottle = require('../services/account-throttle.service');
const signinAlert = require('../services/signin-alert.service');
const privileged = require('../services/privileged-access.service');
const { accessTokenSeconds, verifyAccessToken } = require('../utils/tokens');
const { setRefreshCookie, clearRefreshCookie, readRefreshCookie } = require('../utils/cookies');

const OTP_TTL_MINUTES = recovery.OTP_TTL_MINUTES;

/** A failed reset attempt never says which of the two fields was wrong. */
const RESET_ERROR = 'Invalid or expired reset request';

/**
 * Shown for a throttled account AND for an address that does not exist — the
 * counter runs for both, so the answer cannot be used to find out who has an
 * account.
 */
const LOGIN_THROTTLED = 'Too many failed sign-in attempts. Please wait a few minutes before trying again.';

/** Records the sign-in and tells the owner if the device is new. Never blocks. */
function noteSignIn(user, req) {
  signinAlert.observe(user, requestMeta(req)).catch((err) => {
    // No address, no IP: who signed in from where is not for the log.
    console.error(`[signin-alert] FAILED: ${(err && err.message) || err}`);
  });
}


exports.signup = async (req, res) => {
  // expected: firstName,lastName,email,password,confirmPassword,acceptTerms(boolean)
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { firstName, lastName, email, password, confirmPassword, acceptTerms } = req.body;
    if (!acceptTerms) return res.status(400).json({ message: 'You must accept terms & privacy' });
    if (password !== confirmPassword) return res.status(400).json({ message: 'Passwords do not match' });

    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ message: 'Email already registered' });

    const passwordHash = await hashPassword(password);

    /* The token goes into the link; only its digest is stored. The policy
       module writes onto a plain object so the same rules apply here, on
       resend, and in the selftest. */
    const pending = {};
    const verifyToken = recovery.issueEmailVerificationToken(pending);

    const user = await User.create({
      firstName, lastName, email, passwordHash,
      emailVerifyToken: pending.emailVerifyToken,
      emailVerifyExpires: pending.emailVerifyExpires
    });

    /* The account already exists by this point — User.create() succeeded above.
       If a mail failure threw here, the user would get a 500, assume signup
       failed, and retry straight into "Email already registered". They would
       be left with an unverified account they cannot use and, with no resend
       endpoint, cannot recover.
       So delivery is reported, not fatal. The response tells the client
       whether the mail went out, which is safe here — the user just created
       this account themselves, so there is nothing to enumerate. */
    const verifyUrl = `${frontendBaseUrl()}/verify-email?token=${verifyToken}&email=${encodeURIComponent(email)}`;

    let emailSent = true;
    try {
      const sent = await exports.sendVerificationEmail(user, verifyUrl);
      // No provider configured is not an exception — it resolves as skipped.
      if (sent && sent.skipped) emailSent = false;
    } catch (err) {
      emailSent = false;
      // No address in the log: who signed up is not something the log needs.
      console.error(`[signup] verification email FAILED: ${(err && err.message) || err}`);
    }

    return res.status(201).json({
      message: emailSent
        ? 'User registered. Please verify your email.'
        : 'Account created, but we could not send the verification email. Use "Resend verification" to try again.',
      emailSent,
      canResendVerification: true,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error' });
  }
};
// Send the signup verification email
exports.sendVerificationEmail = async (user, verifyUrl) => {
  const { html, text } = templates.verifyEmail({ user, verifyUrl });
  /* Returned rather than discarded: with no provider configured, send()
     resolves with { provider: "none", skipped: true } instead of throwing.
     Callers that only check for a rejection would report "sent" for an email
     that never left the process. */
  const result = await emailService.send({
    to: user.email,
    subject: "Verify your EventHub email",
    html,
    text,
  });
  if (result && result.skipped) {
    console.warn('[signup] verification email NOT SENT — no email provider configured');
  }
  return result;
};

/**
 * Resend the verification email.
 *
 * Without this, a delivery failure at signup strands the account permanently:
 * it exists, it is unverified, login refuses it, and there is no other path to
 * a verification link. The user is locked out of their own email address for
 * good.
 *
 * The response is identical whether or not the address exists — otherwise this
 * becomes a cleaner enumeration oracle than signup ever was.
 */
exports.resendVerification = async (req, res) => {
  const GENERIC = 'If that address needs verification, a new link has been sent.';
  try {
    const email = String(req.body?.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ message: 'Email required' });

    const user = await User.findOne({ email });
    if (!user) return res.json({ message: GENERIC });
    if (user.emailVerified) return res.json({ message: GENERIC });

    // Rotate the token: the old one may have been the thing that never arrived.
    const verifyToken = recovery.issueEmailVerificationToken(user);
    await user.save();

    const verifyUrl = `${frontendBaseUrl()}/verify-email?token=${verifyToken}&email=${encodeURIComponent(email)}`;

    await exports.sendVerificationEmail(user, verifyUrl);
    return res.json({ message: GENERIC });
  } catch (err) {
    /* A mail outage is not an internal error — that is a provider failure the
       user did not cause and cannot fix. Log it, and answer with the same
       generic response so an outage cannot be used to probe for accounts. */
    console.error('[resend-verification] failed:', (err && err.message) || err);
    return res.json({ message: GENERIC });
  }
};

exports.verifyEmail = async (req, res) => {
  try {
    const { token, email } = req.query;
    if (!token || !email) return res.status(400).send('Missing token or email');

    /* The lookup is by address, then a constant-time digest comparison. "Wrong
       token" and "expired token" get the same answer so the endpoint cannot be
       used to tell a live link from a dead one. */
    const user = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (!user || !recovery.emailVerificationTokenIsValid(user, String(token))) {
      return res.status(400).send(recovery.GENERIC_LINK_ERROR);
    }

    user.emailVerified = true;
    recovery.clearEmailVerificationToken(user);
    await user.save();

    // Redirect to frontend success page or return JSON
    return res.redirect(`${frontendBaseUrl()}/verify-success`);
  } catch (err) {
    console.error(err);
    return res.status(500).send('Server error');
  }
};

exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;
    /* Counted per ACCOUNT, before the password is checked: an attacker who
       rotates addresses cannot get a fresh budget, and a throttled account
       costs no Argon2 time. */
    const throttle = await accountThrottle.loginAttempt(email);
    if (!throttle.allowed) {
      res.set('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ message: LOGIN_THROTTLED });
    }

    const user = await User.findOne({ email });
    if (!user) {
      // Same work as a real check, so timing does not reveal registered e-mails.
      await burnVerificationTime(password);
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    // if password not set (oauth user) ask to login with provider or set password
    if (!user.passwordHash) return res.status(403).json({ message: 'No local password set. Login with OAuth provider or set password.' });

    const { valid, needsRehash } = await verifyPassword(user.passwordHash, password);
    if (!valid) return res.status(401).json({ message: 'Invalid credentials' });

    // The password was right: the failures that led here were someone else's,
    // or a typo that has now been corrected.
    await accountThrottle.loginSucceeded(email);

    // Legacy bcrypt hash: the password is correct, so upgrade it in place.
    if (needsRehash) {
      user.passwordHash = await hashPassword(password);
      await user.save();
    }

    if (!user.emailVerified) {
      // optional: enforce email verification before allowing full login
      return res.status(403).json({ message: 'Please verify your email before logging in.' });
    }

    // Moderation (Part 3, Phase 10 + Trust & Safety): banned and suspended checks
    if (user.bannedAt) {
      return res.status(403).json({
        banned: true,
        message: user.banReason ? `Your account has been permanently banned: ${user.banReason}` : 'Your account has been permanently banned.',
      });
    }
    if (user.suspendedAt) {
      if (user.suspensionExpiresAt && new Date(user.suspensionExpiresAt).getTime() < Date.now()) {
        // auto-expire: clear suspension
        user.suspendedAt = null;
        user.suspensionReason = "";
        user.suspensionExpiresAt = null;
        await user.save();
      } else {
        return res.status(403).json({
          suspended: true,
          expiresAt: user.suspensionExpiresAt,
          message: user.suspensionReason
            ? `Your account has been suspended: ${user.suspensionReason}`
            : 'Your account has been suspended.',
        });
      }
    }

    // The password is correct — but on an account with a second factor that is
    // only the first half. No session, no cookie and no access token are issued
    // here; the caller gets a short-lived challenge to answer instead.
    if (user.mfa && user.mfa.enabled) {
      const challenge = await mfaService.createChallenge(user, requestMeta(req));
      return res.json({
        mfaRequired: true,
        challengeToken: challenge.token,
        expiresIn: challenge.expiresIn,
      });
    }

    const { accessToken: token, refreshToken } = await sessionService.issueSession(user, requestMeta(req));
    setRefreshCookie(res, refreshToken);
    noteSignIn(user, req);
    return res.json({
      token,
      expiresIn: accessTokenSeconds(),
      user: sessionUserPayload(user),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * The identity a sign-in returns.
 *
 * `_id` is the canonical key — /auth/me and every other endpoint return it, and
 * the frontend compares against it to decide ownership (sent vs received
 * messages, post authorship, follow state). Returning only `id` meant the
 * stored session user had no `_id` at all, so every one of those comparisons
 * silently evaluated false. `id` is kept for clients that already depend on it.
 *
 * `profile` is included because the shell renders the account avatar, the nav
 * avatar and every cached author label from this payload — the only identity
 * the client stores. Leaving it out meant a member with a photo saw their
 * initials in the header next to a profile page that showed the photo, for the
 * whole session, with nothing to refresh it.
 */
function sessionUserPayload(user) {
  return {
    _id: user._id,
    id: user._id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    username: user.username,
    role: user.role,
    isSuperAdmin: isSuperAdminUser(user),
    profile: user.profile,
    mfaEnabled: Boolean(user.mfa && user.mfa.enabled),
  };
}

/** A suspended or banned account gets a 403 body, or null when it may proceed. */
function restrictionResponse(user) {
  if (user.bannedAt) {
    return {
      banned: true,
      message: user.banReason ? `Your account has been permanently banned: ${user.banReason}` : 'Your account has been permanently banned.',
    };
  }
  if (user.suspendedAt) {
    const expired = user.suspensionExpiresAt && new Date(user.suspensionExpiresAt).getTime() < Date.now();
    if (!expired) {
      return {
        suspended: true,
        expiresAt: user.suspensionExpiresAt,
        message: user.suspensionReason
          ? `Your account has been suspended: ${user.suspensionReason}`
          : 'Your account has been suspended.',
      };
    }
  }
  return null;
}

/* ── Multi-factor authentication ───────────────────────────────────────────
 * Every answer a user can give is one of two things: a six-digit TOTP code,
 * or a ten-character recovery code. The route validators accept both shapes;
 * the service decides which it was.
 */
const MFA_CODE_INVALID = 'That code is not valid. Check your authenticator app, or use a recovery code.';
const MFA_SELECT = '+mfa.secret +mfa.backupCodes +mfa.lastStep +mfa.pendingSecret +mfa.pendingExpires';

/** Answers 400 with the validator's messages when the body is malformed. */
function rejectInvalid(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ errors: errors.array() });
  return true;
}

/**
 * POST /auth/mfa/login — the second half of a sign-in.
 * Public: the challenge token is the credential, and it is spent on success.
 */
exports.mfaLogin = async (req, res) => {
  const GENERIC = 'Invalid or expired verification code';
  if (rejectInvalid(req, res)) return;
  try {
    const { challengeToken, code } = req.body || {};
    const result = await mfaService.consumeChallenge(challengeToken, code);
    if (!result.ok) {
      if (result.reason === 'burned') {
        return res.status(401).json({ message: 'Too many attempts. Please sign in again.', mfaExpired: true });
      }
      if (result.reason === 'expired') {
        return res.status(401).json({ message: 'This sign-in attempt expired. Please sign in again.', mfaExpired: true });
      }
      return res.status(401).json({
        message: GENERIC,
        ...(typeof result.attemptsLeft === 'number' ? { attemptsLeft: result.attemptsLeft } : {}),
      });
    }

    const user = result.user;
    // The account can be restricted while the challenge is open.
    const restricted = restrictionResponse(user);
    if (restricted) return res.status(403).json(restricted);

    const { accessToken: token, refreshToken } = await sessionService.issueSession(user, {
      ...requestMeta(req),
      mfaVerified: true,
    });
    setRefreshCookie(res, refreshToken);
    noteSignIn(user, req);
    return res.json({
      token,
      expiresIn: accessTokenSeconds(),
      user: sessionUserPayload(user),
    });
  } catch (err) {
    console.error('[mfa] sign-in failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** GET /auth/mfa/status — what the security settings screen shows. */
exports.mfaStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('+mfa.backupCodes email role mfa.enabled mfa.enabledAt');
    if (!user) return res.status(404).json({ message: 'User not found' });
    return res.json({
      success: true,
      enabled: Boolean(user.mfa && user.mfa.enabled),
      enabledAt: (user.mfa && user.mfa.enabledAt) || null,
      backupCodesRemaining: user.mfa && user.mfa.enabled ? mfaService.backupCodesRemaining(user) : 0,
      // Not enforced anywhere yet — but an organizer or admin should be told.
      recommended: await privileged.isPrivilegedUser({ id: user._id, role: user.role, email: user.email }),
      // A session that did not answer the second factor cannot use privileged
      // actions; the screen says so instead of leaving the user to find out
      // from a 403.
      sessionVerified: Boolean(req.session && req.session.mfaVerified),
    });
  } catch (err) {
    console.error('[mfa] status failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** POST /auth/mfa/setup — start enrolment. The secret is not active until verified. */
exports.mfaSetup = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(MFA_SELECT);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.mfa && user.mfa.enabled) {
      return res.status(409).json({ message: 'Two-factor authentication is already on.' });
    }
    const setup = await mfaService.beginSetup(user);
    return res.json({ success: true, ...setup });
  } catch (err) {
    console.error('[mfa] setup failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /auth/mfa/verify — prove a code from the secret being enrolled.
 * On success the caller is told the recovery codes exactly once.
 */
exports.mfaVerify = async (req, res) => {
  if (rejectInvalid(req, res)) return;
  try {
    const user = await User.findById(req.user.id).select(MFA_SELECT);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.mfa && user.mfa.enabled) {
      return res.status(409).json({ message: 'Two-factor authentication is already on.' });
    }
    const result = await mfaService.confirmSetup(user, req.body?.code);
    if (!result.ok) {
      const message =
        result.reason === 'expired'
          ? 'This setup expired. Start again and scan the new code.'
          : MFA_CODE_INVALID;
      return res.status(400).json({ message, reason: result.reason });
    }

    // This session just proved the second factor; the others never did, so they
    // are signed out rather than silently upgraded.
    await sessionService.markMfaVerified(req.session?.id);
    await sessionService.revokeOtherSessions(req.user.id, req.session?.id, 'mfa_enabled');

    exports.sendMfaChangedEmail(user, true).catch((err) => {
      console.error(`[mfa] change notice FAILED: ${(err && err.message) || err}`);
    });

    return res.json({ success: true, backupCodes: result.backupCodes });
  } catch (err) {
    console.error('[mfa] verify failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /auth/mfa/disable — turn it off.
 * Needs the password AND a current code: a stolen session alone, or a stolen
 * password alone, must not be enough to remove the second factor.
 */
exports.mfaDisable = async (req, res) => {
  if (rejectInvalid(req, res)) return;
  try {
    const user = await User.findById(req.user.id).select(`+passwordHash ${MFA_SELECT}`);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!user.mfa || !user.mfa.enabled) {
      return res.status(409).json({ message: 'Two-factor authentication is not on.' });
    }

    const { password, code } = req.body || {};
    if (!user.passwordHash) {
      return res.status(400).json({ message: 'Set a password first, then turn off two-factor authentication.' });
    }
    const { valid } = await verifyPassword(user.passwordHash, password || '');
    if (!valid) return res.status(401).json({ message: 'Password is incorrect.' });

    const result = await mfaService.disable(user, (account) => mfaService.verifyCode(account, code).then((r) => r.ok));
    if (!result.ok) {
      return res.status(401).json({ message: result.reason === 'unverified' ? MFA_CODE_INVALID : 'Could not turn off two-factor authentication.' });
    }

    await sessionService.revokeOtherSessions(req.user.id, req.session?.id, 'mfa_disabled');
    exports.sendMfaChangedEmail(user, false).catch((err) => {
      console.error(`[mfa] change notice FAILED: ${(err && err.message) || err}`);
    });
    return res.json({ success: true });
  } catch (err) {
    console.error('[mfa] disable failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** POST /auth/mfa/backup-codes — replace the recovery codes. Needs a TOTP code. */
exports.mfaBackupCodes = async (req, res) => {
  if (rejectInvalid(req, res)) return;
  try {
    const user = await User.findById(req.user.id).select(MFA_SELECT);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const result = await mfaService.regenerateBackupCodes(user, req.body?.code);
    if (!result.ok) {
      return res.status(result.reason === 'disabled' ? 409 : 401).json({
        message: result.reason === 'disabled' ? 'Two-factor authentication is not on.' : MFA_CODE_INVALID,
      });
    }
    return res.json({ success: true, backupCodes: result.backupCodes });
  } catch (err) {
    console.error('[mfa] backup codes failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** "Two-factor authentication was turned on/off" — the owner's only warning. */
exports.sendMfaChangedEmail = async (user, enabled) => {
  const { html, text } = templates.mfaChanged({ user, enabled, supportEmail: process.env.SUPPORT_EMAIL || '' });
  return emailService.send({
    to: user.email,
    subject: enabled ? 'Two-factor authentication is on for your EventHub account' : 'Two-factor authentication was turned off',
    html,
    text,
  });
};

// Forgot password -> generate OTP and send email (or send reset link)
exports.requestPasswordReset = async (req, res) => {
  const GENERIC = 'If the email exists, an OTP has been sent.';
  try {
    const email = String(req.body?.email || '').toLowerCase().trim();
    if (!email) return res.status(400).json({ message: 'Email required' });

    /* Per ACCOUNT, not per address: five reset codes an hour is plenty for a
       person and useless for a mail cannon. Counted for addresses that do not
       exist too, and answered identically, so the cap cannot be used to find
       out who has an account. */
    const budget = await accountThrottle.passwordResetRequest(email);
    if (!budget.allowed) return res.status(200).json({ message: GENERIC });

    const user = await User.findOne({ email });
    // don't reveal existence — and answer the same way when the last code was
    // issued moments ago, so "forgot password" cannot be used as a mail cannon.
    if (!user) return res.status(200).json({ message: GENERIC });
    if (!recovery.canIssueOtp(user)) return res.status(200).json({ message: GENERIC });

    const otp = recovery.issueOtp(user);
    await user.save();

    /* Deliberately NOT awaited.
       Two reasons, and the first is a security one:
       1. If a mail failure produced a 500 here, the endpoint would leak
          whether the account exists — 200 for "no such user" above, 500 for
          "user exists but mail is down". That turns the anti-enumeration
          measure on the line above into an enumeration oracle. The response
          MUST be identical either way.
       2. The provider timeout is ~25s. Awaiting it means the user stares at a
          spinner for 26 seconds and then gets an error, for a problem that is
          not theirs and that they cannot fix.
       This is fire-and-forget done correctly: the outcome cannot change the
       response, so not awaiting loses nothing — but the rejection is handled
       explicitly so a failed send is logged instead of vanishing. */
    exports.sendResetOtpEmail(user, otp, OTP_TTL_MINUTES).catch((err) => {
      // No address: a reset request is itself sensitive.
      console.error(`[password-reset] code email FAILED: ${(err && err.message) || err}`);
    });

    return res.json({ message: GENERIC });
  } catch (err) {
    console.error('[password-reset] request failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};
// Send the password-reset OTP email
exports.sendResetOtpEmail = async (user, otp, ttlMinutes) => {
  const { html, text } = templates.passwordResetOtp({ user, otp, ttlMinutes });
  await emailService.send({
    to: user.email,
    subject: "Your EventHub password reset code",
    html,
    text,
  });
};

exports.verifyResetOtp = async (req, res) => {
  const INVALID = recovery.GENERIC_CODE_ERROR;
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ message: INVALID, errors: errors.array() });

    const email = String(req.body?.email || '').toLowerCase().trim();
    const otp = String(req.body?.otp || '').trim();

    const user = await User.findOne({ email });
    if (!user || !user.resetOtp) {
      // Hash anyway: a caller must not learn from timing whether the account
      // (or a live code) exists.
      hashSecret(otp);
      return res.status(400).json({ message: INVALID });
    }
    if (!(new Date(user.resetOtpExpires).getTime() > Date.now())) {
      return res.status(400).json({ message: INVALID });
    }

    /* Spend one guess, atomically. Reading the counter from the document and
       incrementing it afterwards would let fifty parallel requests all see
       "0 used" and each get a free guess; $inc + the returned value makes the
       limit hold no matter how many arrive at once, and a document written
       before the counter existed simply starts at 1. */
    const spent = await User.findOneAndUpdate(
      { _id: user._id, resetOtp: user.resetOtp },
      { $inc: { resetOtpAttempts: 1 } },
      { new: true, projection: { resetOtpAttempts: 1 } }
    );
    if (!spent) return res.status(400).json({ message: INVALID });

    const verdict = recovery.evaluateOtp(user, otp, spent.resetOtpAttempts);
    if (!verdict.ok) {
      if (verdict.burn) {
        // Out of guesses: destroy the code. The next one must be requested.
        await User.updateOne(
          { _id: user._id },
          { $unset: { resetOtp: 1, resetOtpExpires: 1 }, $set: { resetOtpAttempts: 0, resetOtpIssuedAt: null } }
        );
      }
      return res.status(400).json({ message: INVALID });
    }

    // success — a single-use token that allows the password to be set
    const pending = {};
    const tempToken = recovery.issueResetToken(pending);
    const claimed = await User.updateOne(
      { _id: user._id, resetOtp: user.resetOtp },
      {
        $set: {
          passwordResetToken: pending.passwordResetToken,
          passwordResetTokenExpires: pending.passwordResetTokenExpires,
          resetOtpAttempts: 0,
          resetOtpIssuedAt: null,
        },
        $unset: { resetOtp: 1, resetOtpExpires: 1 },
      }
    );
    // A parallel request with the same correct code may have won the race.
    if (claimed.modifiedCount !== 1) return res.status(400).json({ message: INVALID });

    return res.json({ tempToken, message: 'Code verified. Use the token to set a new password.' });
  } catch (err) {
    console.error('[password-reset] code check failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        message: 'Password must be at least 8 characters and include an uppercase letter, a lowercase letter, a number and a symbol.',
        errors: errors.array(),
      });
    }

    const { email, tempToken, newPassword, confirmPassword } = req.body;

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' });
    }

    const user = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (!user || !recovery.resetTokenIsValid(user, String(tempToken || ''))) {
      return res.status(400).json({ message: RESET_ERROR });
    }

    /* Spend the token before doing anything slow, and only once: two parallel
       requests carrying the same token must not both reset the password. */
    const consumed = await User.updateOne(
      { _id: user._id, passwordResetToken: user.passwordResetToken },
      { $unset: { passwordResetToken: 1, passwordResetTokenExpires: 1 } }
    );
    if (consumed.modifiedCount !== 1) {
      return res.status(400).json({ message: RESET_ERROR });
    }

    user.passwordHash = await hashPassword(newPassword);
    recovery.clearResetToken(user);
    recovery.clearOtp(user);
    /* Whoever reset the password may not be whoever was signed in. Bumping the
       version invalidates every access token already issued, and the session
       service ends every refresh token — a stolen session does not survive a
       password change. */
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    await sessionService.revokeAllForUser(user._id, 'password_reset');

    // Tell the account owner. Fire-and-forget: the password is already changed,
    // and a mail outage must not turn a successful reset into a 500.
    exports.sendPasswordChangedEmail(user).catch((err) => {
      console.error(`[password-reset] change notice FAILED: ${(err && err.message) || err}`);
    });

    return res.json({
      success: true,
      message: 'Password updated successfully'
    });
  } catch (err) {
    console.error('[password-reset] reset failed:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error during password reset' });
  }
};

/** "Your password was changed" — the owner's only warning if it was not them. */
exports.sendPasswordChangedEmail = async (user) => {
  const { html, text } = templates.passwordChanged({ user, supportEmail: process.env.SUPPORT_EMAIL || '' });
  return emailService.send({
    to: user.email,
    subject: "Your EventHub password was changed",
    html,
    text,
  });
};

/** What a session records about the device it was started on. */
function requestMeta(req) {
  return { userAgent: req.headers?.['user-agent'] || '', ip: req.ip || req.socket?.remoteAddress || '' };
}

/**
 * POST /auth/refresh — rotate the refresh cookie for a new access token.
 * The cookie is the only credential here; requireSameOrigin protects the route.
 */
exports.refresh = async (req, res) => {
  const presented = readRefreshCookie(req);
  try {
    const { accessToken, refreshToken } = await sessionService.rotateSession(presented, requestMeta(req));
    setRefreshCookie(res, refreshToken);
    return res.json({ success: true, token: accessToken, expiresIn: accessTokenSeconds() });
  } catch (err) {
    if (err instanceof sessionService.SessionError && err.code === 'REFRESH_SUPERSEDED') {
      // Two tabs refreshed at once and this request carried the token the other
      // one had just rotated. The cookie jar already holds its successor, so it
      // must NOT be cleared here — that would log both tabs out.
      const resumed = await sessionService.resumeSupersededSession(presented);
      if (resumed) {
        return res.json({ success: true, token: resumed.accessToken, expiresIn: accessTokenSeconds(), resumed: true });
      }
      return res.status(409).json({
        success: false,
        code: 'REFRESH_SUPERSEDED',
        message: 'This refresh token was just rotated; retry with the newer one',
      });
    }
    clearRefreshCookie(res);
    if (err instanceof sessionService.SessionError) {
      if (err.code === 'REFRESH_TOKEN_REUSE') {
        console.warn('[auth] refresh token reuse detected — session family revoked');
      }
      return res.status(401).json({ success: false, code: err.code, message: err.message });
    }
    console.error('Refresh error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

/** POST /auth/logout — end this device's session. Works with an expired access token. */
exports.logout = async (req, res) => {
  try {
    const cookieToken = readRefreshCookie(req);
    let revoked = false;
    if (cookieToken) {
      revoked = await sessionService.revokeByRefreshToken(cookieToken, 'logout');
    } else {
      // No cookie (API client, or it expired): fall back to the access token's session.
      const bearer = req.headers.authorization?.split(' ')[1];
      const verified = verifyAccessToken(bearer);
      if (verified.ok && verified.payload.sid) {
        revoked = await sessionService.revokeById(verified.payload.id, verified.payload.sid, 'logout');
      }
    }
    clearRefreshCookie(res);
    return res.json({ success: true, revoked });
  } catch (err) {
    clearRefreshCookie(res);
    console.error('Logout error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

/** POST /auth/logout-all — end every session of this account. */
exports.logoutAll = async (req, res) => {
  try {
    const count = await sessionService.revokeAllForUser(req.user.id, 'logout_all');
    // Also invalidates access tokens that were minted before this call.
    await User.updateOne({ _id: req.user.id }, { $inc: { tokenVersion: 1 } });
    clearRefreshCookie(res);
    return res.json({ success: true, revoked: count });
  } catch (err) {
    console.error('Logout-all error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

/** GET /auth/sessions — the devices currently signed in. */
exports.listSessions = async (req, res) => {
  try {
    const sessions = await sessionService.listSessions(req.user.id);
    return res.json({
      success: true,
      sessions: sessions.map((s) => ({
        id: String(s._id),
        userAgent: s.userAgent,
        ip: s.ip,
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        expiresAt: s.expiresAt,
        current: String(s._id) === String(req.user.sid),
      })),
    });
  } catch (err) {
    console.error('List sessions error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

/** DELETE /auth/sessions/:id — sign a specific device out. */
exports.revokeSession = async (req, res) => {
  try {
    const revoked = await sessionService.revokeById(req.user.id, req.params.id, 'revoked_by_user');
    if (!revoked) return res.status(404).json({ success: false, message: 'Session not found' });
    if (String(req.params.id) === String(req.user.sid)) clearRefreshCookie(res);
    return res.json({ success: true, revoked: true });
  } catch (err) {
    console.error('Revoke session error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

exports.getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-passwordHash -resetOtp -passwordResetToken -emailVerifyToken');
    if (!user) return res.status(404).json({ message: 'User not found' });
    
    /* Part 8 §56 — the client propagates identity (header, nav avatar, post
       author, mentions) from this payload, so it carries the full canonical
       shape: `_id` plus every field the profile editor can write. Returning
       only part of it forced a second fetch and let the nav avatar go stale
       after an edit. */
    return res.json({ 
      success: true,
      user: {
        _id: user._id,
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        username: user.username,
        role: user.role,
        isSuperAdmin: isSuperAdminUser(user),
        verified: user.verified,
        profile: user.profile,
        socialSettings: user.socialSettings,
        emailVerified: user.emailVerified,
        mfaEnabled: Boolean(user.mfa && user.mfa.enabled)
      }
    });
  } catch (err) {
    console.error("❌ getProfile error:", err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/* ── Profile update ───────────────────────────────────────────────────────
 * Writes are an EXPLICIT ALLOWLIST. Never spread req.body onto the document:
 * User carries `role` and `points`, so a blind spread is a privilege
 * escalation and a self-serve points mint in one line.
 *
 * The previous implementation accepted only institution/course/year, so the
 * avatar, cover, username, display name, bio, location, interests and privacy
 * settings the UI sends were all discarded — silently, with a 200 OK. Every
 * one of those fields already exists on the User schema; they simply had no
 * write path. */
const USERNAME_RE = /^[a-z0-9_]{3,30}$/;
const BIO_MAX = 280;
const NAME_MAX = 50;
const LOCATION_MAX = 80;
const WEBSITE_MAX = 200;
const INTERESTS_MAX = 10;
const URL_MAX = 500;

/**
 * Accepts an http(s) URL, a server-relative upload path, or '' to clear.
 * Rejects javascript:, data:, protocol-relative //host, etc.
 *
 * The relative case is not a nicety: with no Cloudinary credentials the storage
 * provider falls back to local disk and hands back `/uploads/avatars/x.png`.
 * Requiring an absolute URL there meant an upload could succeed and then be
 * rejected by the very next call — "Profile photo must be a valid http(s) URL"
 * for a photo that was already on the server. The frontend has always known how
 * to resolve these paths (`getImageUrl`), so the API was the inconsistent one.
 *
 * Only paths under `/uploads/` are allowed, and only as a single leading slash:
 * `//evil.com/x.png` is a protocol-relative URL to another host, which is why
 * the check is an explicit prefix and not "starts with /".
 */
function sanitizeUrl(value) {
  if (value === '' || value == null) return '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > URL_MAX) return null;
  if (trimmed.startsWith('/uploads/')) {
    // No traversal, no query-string tricks, no second slash after the host.
    if (trimmed.includes('..') || trimmed.includes('//')) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Sentinel for "present but not usable" — distinct from `null` (cleared). */
const INVALID = Symbol('invalid-crop');

/**
 * Parse a stored crop: four finite fractions in 0–1, ordered and non-empty.
 *
 * `null` is meaningful and passes through — it means "clear the crop" (the
 * photo was removed, or a legacy image is being replaced).
 */
function parseCrop(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return INVALID;
  const nums = ['x', 'y', 'w', 'h'].map((k) => Number(value[k]));
  if (nums.some((n) => !Number.isFinite(n))) return INVALID;
  const [x, y, w, h] = nums;
  if (w <= 0 || h <= 0) return INVALID;
  if (x < 0 || y < 0 || x + w > 1.0001 || y + h > 1.0001) return INVALID;
  return { x, y, w, h };
}

exports.updateProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!user.profile) user.profile = {};
    if (!user.socialSettings) user.socialSettings = {};

    const b = req.body || {};
    const fail = (message) => res.status(400).json({ message });

    // ── Identity ────────────────────────────────────────────────────────
    if (b.firstName !== undefined) {
      if (typeof b.firstName !== 'string' || !b.firstName.trim()) return fail('First name is required');
      if (b.firstName.trim().length > NAME_MAX) return fail(`First name must be ${NAME_MAX} characters or fewer`);
      user.firstName = b.firstName.trim();
    }
    if (b.lastName !== undefined) {
      if (typeof b.lastName !== 'string') return fail('Last name must be a string');
      if (b.lastName.trim().length > NAME_MAX) return fail(`Last name must be ${NAME_MAX} characters or fewer`);
      user.lastName = b.lastName.trim();
    }

    // ── Username: validated + uniqueness-checked against other users ────
    if (b.username !== undefined) {
      const username = String(b.username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(username)) {
        return fail('Username must be 3-30 characters: letters, numbers and underscore only');
      }
      const taken = await User.findOne({ username, _id: { $ne: user._id } }).select('_id').lean();
      if (taken) return res.status(409).json({ message: 'That username is already taken', field: 'username' });
      user.username = username;
    }

    // ── Profile sub-document ────────────────────────────────────────────
    if (b.avatar !== undefined) {
      const avatar = sanitizeUrl(b.avatar);
      if (avatar === null) return fail('Profile photo must be a valid http(s) URL');
      user.profile.avatar = avatar;
      // Removing the photo discards its crop, for the same reason the banner
      // does: a crop that outlives its image silently applies to the next one.
      if (!avatar) user.profile.avatarCrop = null;
    }
    /* §6 — the crop the canonical render came from.
     * Validated as fractions rather than trusted: a crop outside 0–1 would
     * re-open the editor on a region that does not exist, and NaN would break
     * the geometry silently. Rejected loudly here — the one place that can
     * still tell the user something useful — while the UI clamps at the edge. */
    if (b.avatarCrop !== undefined) {
      const crop = parseCrop(b.avatarCrop);
      if (crop === INVALID) return fail('Profile photo crop must be four fractions between 0 and 1');
      user.profile.avatarCrop = crop;
    }
    if (b.avatarVersion !== undefined) {
      const v = Number(b.avatarVersion);
      if (!Number.isFinite(v) || v < 0) return fail('Avatar version must be a positive number');
      user.profile.avatarVersion = Math.floor(v);
    }
    if (b.coverCrop !== undefined) {
      const crop = parseCrop(b.coverCrop);
      if (crop === INVALID) return fail('Cover crop must be four fractions between 0 and 1');
      user.profile.coverCrop = crop;
    }
    if (b.coverVersion !== undefined) {
      const v = Number(b.coverVersion);
      if (!Number.isFinite(v) || v < 0) return fail('Cover version must be a positive number');
      user.profile.coverVersion = Math.floor(v);
    }
    /* Cover focal point (§7 — "repositionable"). Clamped rather than
     * rejected: an out-of-range number is a client bug, and clamping keeps
     * the banner visible instead of failing the whole save.
     *
     * Evaluated BEFORE coverImage, deliberately. The edit sheet can send both
     * in one request — the user drags the crop, then removes the banner — and
     * the focal point belongs to the image being removed. Applying it after
     * the removal would store a crop for a photo that no longer exists, which
     * then silently applies to the NEXT upload. */
    if (b.coverPosition !== undefined) {
      const pos = Number(b.coverPosition);
      if (!Number.isFinite(pos)) return fail('Cover position must be a number');
      user.profile.coverPosition = Math.min(100, Math.max(0, Math.round(pos)));
    }
    if (b.coverImage !== undefined) {
      const cover = sanitizeUrl(b.coverImage);
      if (cover === null) return fail('Cover image must be a valid http(s) URL');
      user.profile.coverImage = cover;
      // Removing the banner resets its focal point AND its crop, so a later
      // upload starts clean instead of inheriting the previous photo's framing.
      if (!cover) {
        user.profile.coverPosition = 50;
        user.profile.coverCrop = null;
      }
    }
    if (b.bio !== undefined) {
      if (typeof b.bio !== 'string') return fail('Bio must be a string');
      if (b.bio.length > BIO_MAX) return fail(`Bio must be ${BIO_MAX} characters or fewer`);
      user.profile.bio = b.bio;
    }
    if (b.location !== undefined) {
      if (typeof b.location !== 'string') return fail('Location must be a string');
      if (b.location.length > LOCATION_MAX) return fail(`Location must be ${LOCATION_MAX} characters or fewer`);
      user.profile.location = b.location;
    }
    if (b.website !== undefined) {
      if (typeof b.website !== 'string') return fail('Website must be a string');
      if (b.website.length > WEBSITE_MAX) return fail(`Website must be ${WEBSITE_MAX} characters or fewer`);
      /* Normalised through the same sanitizer as the media URLs: a profile
       * link is rendered as a clickable href, so `javascript:` must not
       * survive. Empty string stays valid — it is how a link is removed. */
      const site = sanitizeUrl(b.website);
      if (site === null) return fail('Website must be a valid http(s) URL');
      user.profile.website = site;
    }
    if (b.interests !== undefined) {
      if (!Array.isArray(b.interests)) return fail('Interests must be an array');
      const cleaned = [
        ...new Set(
          b.interests
            .filter((i) => typeof i === 'string')
            .map((i) => i.trim().toLowerCase())
            .filter(Boolean)
        ),
      ].slice(0, INTERESTS_MAX);
      if (cleaned.length > INTERESTS_MAX) return fail(`You can add up to ${INTERESTS_MAX} interests`);
      user.profile.interests = cleaned;
    }
    if (b.institution !== undefined) {
      if (typeof b.institution !== 'string') return fail('Institution must be a string');
      user.profile.institution = b.institution;
    }
    if (b.course !== undefined) {
      if (typeof b.course !== 'string') return fail('Course must be a string');
      user.profile.course = b.course;
    }
    if (b.year !== undefined) {
      if (typeof b.year !== 'string') return fail('Year must be a string');
      user.profile.year = b.year;
    }

    // ── Privacy / notification settings (enum-guarded) ──────────────────
    if (b.profileVisibility !== undefined) {
      if (!['public', 'followers', 'private'].includes(b.profileVisibility)) return fail('Invalid profile visibility');
      user.socialSettings.profileVisibility = b.profileVisibility;
    }
    if (b.allowMessagesFrom !== undefined) {
      if (!['everyone', 'followers', 'nobody'].includes(b.allowMessagesFrom)) return fail('Invalid messaging preference');
      user.socialSettings.allowMessagesFrom = b.allowMessagesFrom;
    }
    if (b.showAttendance !== undefined) user.socialSettings.showAttendance = Boolean(b.showAttendance);
    if (b.showAchievements !== undefined) user.socialSettings.showAchievements = Boolean(b.showAchievements);

    await user.save();

    /* Return the full updated user, not just `profile`. The client needs to
       propagate the new identity into the header, nav avatar, post author
       labels and cached profile in one pass (Part 8 §56) — returning only the
       sub-document forces a second round-trip and a reload. */
    return res.json({
      success: true,
      message: 'Profile updated',
      user: {
        _id: user._id,
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
        email: user.email,
        verified: user.verified,
        profile: user.profile,
        socialSettings: user.socialSettings,
      },
    });
  } catch (err) {
    // Unique-index collision on username races a concurrent update.
    if (err && err.code === 11000) {
      return res.status(409).json({ message: 'That username is already taken', field: 'username' });
    }
    console.error('updateProfile error:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** GET /api/auth/username-availability?username=foo — public, debounced by the client. */
exports.checkUsername = async (req, res) => {
  try {
    const username = String(req.query.username || '').trim().toLowerCase();
    if (!username) return res.status(400).json({ message: 'Username required' });
    if (!USERNAME_RE.test(username)) {
      return res.json({ available: false, reason: 'invalid', message: '3-30 characters: letters, numbers, underscore' });
    }
    const me = req.user?.id;
    /* Already yours? Answer without touching the database.
     *
     * The edit sheet skips the call when the field is untouched, but the check
     * still arrives when someone retypes their own handle or lands back on it
     * after trying another. That request can only ever answer "available", and
     * this endpoint is on the typing path — so it is the wrong place to spend
     * a round trip. */
    if (me) {
      const mine = await User.findById(me).select('username').lean();
      if (mine?.username && mine.username === username) {
        return res.json({ available: true, reason: 'same' });
      }
    }
    const existing = await User.findOne(
      me ? { username, _id: { $ne: me } } : { username }
    )
      .select('_id')
      .lean();
    if (existing) return res.json({ available: false, reason: 'taken', message: 'That username is already taken' });
    return res.json({ available: true });
  } catch (err) {
    console.error('checkUsername error:', (err && err.message) || err);
    return res.status(500).json({ message: 'Server error' });
  }
};