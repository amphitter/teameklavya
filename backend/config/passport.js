const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const User = require('../models/user.model');
const { generateToken } = require('../utils/crypto');
const { googleOAuthConfigured, missingGoogleOAuthVars } = require('./google-oauth');

async function verifyGoogleProfile(accessToken, refreshToken, profile, done) {
  try {
    const emailEntry = profile.emails?.[0];
    const email = emailEntry?.value?.toLowerCase();
    if (!email) return done(null, false, { message: 'No email from Google' });

    // An account is matched to Google by address, and a match is a full
    // sign-in. That is only sound if Google vouches for the address, so an
    // unverified one (possible in some Workspace setups) is refused rather
    // than trusted.
    const verified = emailEntry.verified === true || profile._json?.email_verified === true;
    if (!verified) return done(null, false, { message: 'Google email is not verified' });

    let user = await User.findOne({ email });
    if (!user) {
      user = await User.create({
        firstName: profile.name?.givenName || 'User',
        lastName: profile.name?.familyName || '',
        email,
        emailVerified: true,
        oauthProviders: [{ provider: 'google', providerId: profile.id }]
      });
    } else {
      // attach provider if not present
      if (!user.oauthProviders.some(p => p.provider === 'google' && p.providerId === profile.id)) {
        user.oauthProviders.push({ provider: 'google', providerId: profile.id });
        await user.save();
      }
    }

    return done(null, user);
  } catch (err) {
    return done(err, null);
  }
}

// Register the strategy only when it is fully configured. Constructing it with
// missing credentials throws at require() time and takes the whole server down
// before it can bind a port — see config/google-oauth.js.
if (googleOAuthConfigured()) {
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: process.env.GOOGLE_CALLBACK_URL
  }, verifyGoogleProfile));
} else {
  console.warn(
    `[auth] Google sign-in disabled — missing ${missingGoogleOAuthVars().join(', ')}. ` +
      'Email/password auth is unaffected; /api/auth/google returns 503 until they are set.'
  );
}

module.exports = passport;
