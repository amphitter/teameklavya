const express = require('express');
const passport = require('passport');
const router = express.Router();
const jwt = require('jsonwebtoken');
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
      { purpose: 'oauth_code', id: req.user._id, role: req.user.role },
      process.env.JWT_SECRET,
      { expiresIn: '2m' }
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

    const decoded = jwt.verify(code, process.env.JWT_SECRET);
    if (decoded.purpose !== 'oauth_code') {
      return res.status(400).json({ success: false, message: 'Invalid code' });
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

    const token = jwt.sign(
      { id: user._id, role: user.role, purpose: 'auth' },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    return res.json({
      success: true,
      token,
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        role: user.role,
        isSuperAdmin: isSuperAdminUser(user),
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
