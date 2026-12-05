const crypto = require('crypto');
const express = require('express');
const passport = require('passport');
const router = express.Router();
const jwt = require('jsonwebtoken');
const sessionService = require('../services/session.service');
const mfaService = require('../services/mfa.service');
const signinAlert = require('../services/signin-alert.service');
const { ISSUER, AUDIENCE, accessTokenSeconds } = require('../utils/tokens');
const { setRefreshCookie } = require('../utils/cookies');
const User = require('../models/user.model');
const { isSuperAdminUser } = require('../services/ownership.service');
const { frontendBaseUrl } = require('../utils/frontend-url');
const { googleOAuthConfigured } = require('../config/google-oauth');

// Google sign-in is optional. Without credentials the strategy is never
// registered, so answer with a clear 503 instead of passport's generic
// "Unknown authentication strategy" 500.
function requireGoogleOAuth(req, res, next) {
  if (googleOAuthConfigured()) return next();
  return res.status(503).json({
    success: false,
    message: 'Google sign-in is not configured on this server',
  });
}

// Start Google OAuth flow
router.get('/google', requireGoogleOAuth, passport.authenticate('google', { scope: ['profile', 'email'], session: false }));

// Google OAuth callback.
// SECURITY: we never put a long-lived session token in the URL.
// Instead we issue a SHORT-LIVED (2 min) one-time exchange code, which the
// frontend immediately exchanges for a real token via an authenticated POST.
// failureRedirect is an absolute path on this API (the route below is mounted
// at /api/auth) — "/auth/google/fail" used to send the user to a 404.
router.get('/google/callback',
  requireGoogleOAuth,
  passport.authenticate('google', { failureRedirect: '/api/auth/google/fail', session: false }),
  (req, res) => {
    const code = jwt.sign(
      { purpose: 'oauth_code', id: req.user._id, role: req.user.role, jti: crypto.randomUUID() },
      process.env.JWT_SECRET,
      { expiresIn: '2m', issuer: ISSUER, audience: AUDIENCE }
    );
    const redirectUrl = `${frontendBaseUrl()}/oauth-callback?code=${code}`;
    res.redirect(redirectUrl);
  }
);

// Exchange the short-lived OAuth code for a real session token (POST body only).
router.post('/google/exchange', async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code) {
      return res.status(400).json({ success: false, message: 'code is required' });
    }

    const decoded = jwt.verify(code, process.env.JWT_SECRET, { issuer: ISSUER, audience: AUDIENCE });
    if (decoded.purpose !== 'oauth_code' || !decoded.jti) {
      return res.status(400).json({ success: false, message: 'Invalid code' });
    }
    // One-time use: a code that reaches this line twice is a replay.
    if (!(await sessionService.consumeOneTimeCode(decoded.jti, 2 * 60 * 1000 + 10_000, 'oauth_code'))) {
      return res.status(400).json({ success: false, message: 'Login code has already been used' });
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      return res.status(401).json({ success: false, message: 'User no longer exists' });
    }

    // Moderation (Part 3, Phase 10): suspended accounts can't get a session
    if (user.suspendedAt) {
      return res.status(403).json({
        success: false,
        suspended: true,
        message: user.suspensionReason
          ? `Your account has been suspended: ${user.suspensionReason}`
          : 'Your account has been suspended.',
      });
    }

    // Google proves the first factor; it says nothing about the second. An
    // account with MFA gets a challenge here exactly as it would after a
    // password — otherwise "sign in with Google" would be a way around MFA.
    if (user.mfa && user.mfa.enabled) {
      const challenge = await mfaService.createChallenge(user, {
        userAgent: req.headers['user-agent'] || '',
        ip: req.ip || req.socket?.remoteAddress || '',
      });
      return res.json({
        success: true,
        mfaRequired: true,
        challengeToken: challenge.token,
        expiresIn: challenge.expiresIn,
      });
    }

    const { accessToken: token, refreshToken } = await sessionService.issueSession(user, {
      userAgent: req.headers['user-agent'] || '',
      ip: req.ip || req.socket?.remoteAddress || '',
      authMethod: 'oauth',
    });
    setRefreshCookie(res, refreshToken);

    signinAlert
      .observe(user, { userAgent: req.headers['user-agent'] || '', ip: req.ip || req.socket?.remoteAddress || '' })
      .catch((err) => console.error(`[signin-alert] FAILED: ${(err && err.message) || err}`));

    return res.json({
      success: true,
      token,
      expiresIn: accessTokenSeconds(),
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        role: user.role,
        isSuperAdmin: isSuperAdminUser(user),
        mfaEnabled: false,
      },
    });
  } catch (error) {
    const message = error.name === 'TokenExpiredError'
      ? 'Login code expired — please try again'
      : 'Invalid login code';
    return res.status(400).json({ success: false, message });
  }
});

router.get('/google/fail', (req, res) => {
  res.status(401).json({ success: false, message: 'Google authentication failed' });
});

module.exports = router;
