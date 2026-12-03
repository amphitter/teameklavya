'use strict';

/**
 * Google OAuth is OPTIONAL — email/password auth works without it.
 *
 * passport-google-oauth20 throws while it is being constructed if the client id
 * or secret is missing, and that construction happened at the top of
 * config/passport.js, i.e. while server.js was still loading. So a deploy that
 * left the Google variables blank (which backend/.env.example calls optional)
 * never bound its port: Render saw a crash loop and the only clue was
 * "OAuth2Strategy requires a clientID option" in the build log.
 *
 * Everything that touches Google auth asks this first, and the strategy is
 * only registered when all three variables are present.
 */

const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL'];

function googleOAuthConfigured() {
  return REQUIRED.every((key) => Boolean(process.env[key]));
}

function missingGoogleOAuthVars() {
  return REQUIRED.filter((key) => !process.env[key]);
}

module.exports = { googleOAuthConfigured, missingGoogleOAuthVars, GOOGLE_OAUTH_REQUIRED_VARS: REQUIRED };
