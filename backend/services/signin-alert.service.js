/**
 * New-device sign-in alerts.
 *
 * Every other control on this platform assumes the person holding the session
 * is the account's owner. A stolen password defeats all of them silently. This
 * is the one control that tells the owner it happened: the first time a
 * browser we have not seen signs in, the account's e-mail address gets a note
 * saying which device, from where, and when.
 *
 * Decisions worth knowing about:
 *
 *   - "New" means a user-agent this account has not used before. A known
 *     browser on a different network (a phone moving between towers) is NOT
 *     new — alerting on that would train people to ignore the mail. Set
 *     SIGNIN_ALERT_ON_NEW_IP=true to include it anyway.
 *   - A brand-new account's first sign-in is not news.
 *   - At most SIGNIN_ALERT_MAX_PER_HOUR alerts per account per hour, so a
 *     burst of sign-ins cannot be turned into a mail bomb against the owner.
 *   - Nothing here can block a sign-in. A failure to record or to send is
 *     logged (without the address) and the sign-in proceeds.
 */
const crypto = require("crypto");
const KnownDevice = require("../models/knownDevice.model");
const emailService = require("./email.service");
const templates = require("./emailTemplates");
const { frontendBaseUrl } = require("../utils/frontend-url");
const { rateLimitBackend } = require("../providers/redis/sliding-window.store");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const MAX_ALERTS_PER_HOUR = positiveInt(process.env.SIGNIN_ALERT_MAX_PER_HOUR, 3);
const alertOnNewIp = () => String(process.env.SIGNIN_ALERT_ON_NEW_IP || "").toLowerCase() === "true";

/** "Chrome on Windows" from a user-agent, without a parser dependency. */
function describeUserAgent(userAgent) {
  const ua = String(userAgent || "");
  if (!ua) return "Unknown device";
  const os = /Windows NT/.test(ua)
    ? "Windows"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Mac OS X|Macintosh/.test(ua)
            ? "macOS"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  // Order matters: Edge and Opera say they are Chrome, Chrome says it is Safari.
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /SamsungBrowser/.test(ua)
        ? "Samsung Internet"
        : /Firefox\/|FxiOS/.test(ua)
          ? "Firefox"
          : /Chrome\/|CriOS/.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : /curl\//i.test(ua)
                ? "curl"
                : /Postman/i.test(ua)
                  ? "Postman"
                  : "";
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "Unknown device";
}

/** The network an address belongs to: an IPv4 /24 or an IPv6 /48. */
function ipPrefixOf(ip) {
  let address = String(ip || "").trim();
  if (!address) return "";
  address = address.replace(/^\[|\]$/g, "").split("%")[0];
  if (address.startsWith("::ffff:")) address = address.slice(7); // IPv4-mapped
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return `${address.split(".").slice(0, 3).join(".")}.0/24`;
  if (address.includes(":")) {
    const groups = expandIpv6(address);
    if (!groups) return "";
    return `${groups.slice(0, 3).join(":")}::/48`;
  }
  return "";
}

/** `2001:db8::1` → eight groups. Null when it is not an IPv6 address. */
function expandIpv6(address) {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const zeros = halves.length === 2 ? new Array(missing).fill("0") : [];
  return [...head, ...zeros, ...tail].map((group) => (group || "0").toLowerCase());
}

const normalizeUserAgent = (userAgent) => String(userAgent || "").replace(/\s+/g, " ").trim().slice(0, 300);
const hashUserAgent = (userAgent) => crypto.createHash("sha256").update(normalizeUserAgent(userAgent)).digest("hex");

/** May this account receive another alert right now? */
async function withinAlertBudget(userId) {
  const result = await rateLimitBackend().check(`signin-alert:${String(userId)}`, MAX_ALERTS_PER_HOUR, HOUR_MS);
  return result.allowed !== false;
}

/**
 * Records a sign-in and, when the device is new, e-mails the owner.
 * Never throws for an expected condition; the caller still catches.
 *
 * @returns {Promise<{isNewDevice: boolean, isNewLocation: boolean, alerted: boolean}>}
 */
async function observe(user, meta = {}) {
  const userAgent = normalizeUserAgent(meta.userAgent);
  const uaHash = hashUserAgent(userAgent);
  const ip = String(meta.ip || "");
  const prefix = ipPrefixOf(ip);
  const label = describeUserAgent(userAgent);

  const existing = await KnownDevice.findOne({ userId: user._id, uaHash }).lean();
  let isNewDevice = false;
  let isNewLocation = false;

  if (!existing) {
    isNewDevice = true;
    try {
      await KnownDevice.create({
        userId: user._id,
        uaHash,
        userAgent,
        label,
        ipPrefix: prefix,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      });
    } catch (error) {
      // Two sign-ins from one new device at the same moment: the second one is
      // not new, and must not send a second mail.
      if (error && error.code === 11000) isNewDevice = false;
      else throw error;
    }
  } else {
    isNewLocation = Boolean(prefix && existing.ipPrefix && prefix !== existing.ipPrefix);
    await KnownDevice.updateOne(
      { _id: existing._id },
      { $set: { lastSeenAt: new Date(), userAgent, label, ...(prefix ? { ipPrefix: prefix } : {}) } }
    );
  }

  const shouldAlert = isNewDevice || (isNewLocation && alertOnNewIp());
  if (!shouldAlert) return { isNewDevice, isNewLocation, alerted: false };

  // Someone who signed up an hour ago and is signing in for the first time
  // does not need to be told their own device is new.
  const createdAt = user.createdAt ? new Date(user.createdAt).getTime() : 0;
  if (isNewDevice && createdAt && Date.now() - createdAt < DAY_MS) {
    return { isNewDevice, isNewLocation, alerted: false };
  }

  if (!(await withinAlertBudget(user._id))) return { isNewDevice, isNewLocation, alerted: false };

  const { html, text } = templates.newSignIn({
    user,
    device: label,
    ip,
    when: new Date(),
    isNewLocation,
    resetUrl: `${frontendBaseUrl()}/auth/forgot-password`,
  });
  await emailService.send({
    to: user.email,
    subject: "New sign-in to your EventHub account",
    html,
    text,
  });
  return { isNewDevice, isNewLocation, alerted: true };
}

module.exports = {
  MAX_ALERTS_PER_HOUR,
  describeUserAgent,
  ipPrefixOf,
  normalizeUserAgent,
  hashUserAgent,
  withinAlertBudget,
  observe,
};
