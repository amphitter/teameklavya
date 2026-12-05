const express = require('express');
const { body } = require('express-validator');
const authCtrl = require('../controllers/auth.controller');
const { requireAuth, optionalUser } = require('../middleware/auth.middleware');
const { checkIpRestriction } = require('../middleware/ip-restriction.middleware');
const { limiters } = require('../config/rate-limits');
const { requireSameOrigin } = require('../utils/cookies');

const router = express.Router();

// IP restriction check for auth routes (after CORS, before rate limiting in route)
router.use(checkIpRestriction);

// Signup — strict per IP brute-force protection (15/15m)
router.post('/signup', limiters.authLogin, [
  body('firstName').isLength({ min: 1 }).trim().escape(),
  body('lastName').isLength({ min: 1 }).trim().escape(),
  body('email').isEmail().normalizeEmail(),
  // minSymbols defaults to 1 in express-validator; spelled out so the rule the
  // frontend checklist shows and the rule enforced here cannot drift apart.
  body('password').isStrongPassword({ minLength: 8, minUppercase: 1, minLowercase: 1, minNumbers: 1, minSymbols: 1 }),
  body('confirmPassword').exists(),
  body('acceptTerms').isBoolean(),
], authCtrl.signup);

// Email verify (GET with token — standard verification-link pattern)
router.get('/verify-email', authCtrl.verifyEmail);

// Login — strict per IP (15/15m) to prevent brute force, but generous enough for legitimate retries
router.post('/login', limiters.authLogin, [
  body('email').isEmail().normalizeEmail(),
  body('password').exists(),
], authCtrl.login);

// Second factor. `code` is either a six-digit TOTP code or a ten-character
// recovery code (with or without its dash), so both shapes pass validation and
// the service decides which one it was.
const mfaCode = () =>
  body('code')
    .trim()
    .matches(/^(\d{6}|[A-Za-z2-9]{5}-?[A-Za-z2-9]{5})$/)
    .withMessage('Enter the 6-digit code from your authenticator app, or a recovery code');

// The second half of a sign-in. Public: the challenge token is the credential.
router.post('/mfa/login', limiters.authMfa, [
  body('challengeToken').isLength({ min: 32, max: 128 }),
  mfaCode(),
], authCtrl.mfaLogin);

// Enrolment and management — a signed-in user only. The limiter comes after
// `requireAuth` so its bucket is per user rather than per shared address.
router.get('/mfa/status', limiters.authMe, requireAuth, authCtrl.mfaStatus);
router.post('/mfa/setup', limiters.authMe, requireAuth, authCtrl.mfaSetup);
router.post('/mfa/verify', requireAuth, limiters.authMfa, [mfaCode()], authCtrl.mfaVerify);
router.post('/mfa/disable', requireAuth, limiters.authMfa, [
  body('password').exists(),
  mfaCode(),
], authCtrl.mfaDisable);
router.post('/mfa/backup-codes', requireAuth, limiters.authMfa, [mfaCode()], authCtrl.mfaBackupCodes);

// Password reset flows — very strict (5/15m) to prevent abuse
router.post('/resend-verification', limiters.authPassword, [body('email').isEmail().normalizeEmail()], authCtrl.resendVerification);
router.post('/password/forgot', limiters.authPassword, [body('email').isEmail().normalizeEmail()], authCtrl.requestPasswordReset);
router.post('/password/verify-otp', limiters.authPassword, [
  body('email').isEmail().normalizeEmail(),
  body('otp').isLength({ min: 6, max: 6 }).isNumeric(),
], authCtrl.verifyResetOtp);
// The new password must satisfy the same rule as signup — a reset is not a
// way around it.
router.post('/password/reset', limiters.authPassword, [
  body('email').isEmail().normalizeEmail(),
  body('tempToken').isLength({ min: 16, max: 128 }),
  body('newPassword').isStrongPassword({ minLength: 8, minUppercase: 1, minLowercase: 1, minNumbers: 1, minSymbols: 1 }),
  body('confirmPassword').exists(),
], authCtrl.resetPassword);

// Session lifecycle. `refresh` and `logout` authenticate with the HttpOnly
// refresh cookie, so they are CSRF-guarded; the rest use the access token.
router.post('/refresh', limiters.authRefresh, requireSameOrigin, authCtrl.refresh);
router.post('/logout', limiters.authMe, requireSameOrigin, authCtrl.logout);
router.post('/logout-all', limiters.authMe, requireAuth, authCtrl.logoutAll);
router.get('/sessions', limiters.authMe, requireAuth, authCtrl.listSessions);
router.delete('/sessions/:id', limiters.authMe, requireAuth, authCtrl.revokeSession);

// Profile routes (protected) — generous per-user limit (120/min) for dashboard polling
router.get('/me', limiters.authMe, requireAuth, authCtrl.getProfile);
router.put('/me/profile', limiters.authMe, requireAuth, authCtrl.updateProfile);
// Public: the signup/edit form checks availability while typing.
router.get('/username-availability', limiters.authMe, optionalUser, authCtrl.checkUsername);

module.exports = router;
