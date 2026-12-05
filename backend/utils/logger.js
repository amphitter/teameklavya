/**
 * Structured logger (Stage F4).
 * ────────────────────────────
 * One JSON line per event, on stdout (info/debug) or stderr (warn/error), so a
 * log drain can index it without a parser. Every log line in the app should
 * come from here rather than `console.*`, for two reasons:
 *
 *   1. Levels. `LOG_LEVEL` decides what is emitted; a debug line costs nothing
 *      when the level is info.
 *   2. Redaction. A log is the easiest place to leak a token, a password or an
 *      address, and the hardest to take back. Whatever a caller passes is
 *      scrubbed here: keys that name a secret are replaced, e-mail addresses
 *      and token-shaped strings are masked inside free text, and values are
 *      capped in size and depth.
 *
 * The rules mirror the access log (§56): never log request bodies, headers or
 * query strings. This module cannot enforce that — it does not see the request
 * — so call sites pass only ids, counts, durations and messages.
 */
"use strict";

const LEVELS = { silent: 99, error: 0, warn: 1, info: 2, debug: 3 };

function levelFromEnv() {
  const raw = String(process.env.LOG_LEVEL || "").toLowerCase();
  if (raw in LEVELS) return LEVELS[raw];
  // A test run produces thousands of lines nobody reads; a failure that needs a
  // log sets LOG_LEVEL and gets one.
  if (process.env.NODE_ENV === "test") return LEVELS.silent;
  return LEVELS.info;
}

let threshold = levelFromEnv();

/* Keys whose VALUE is a secret whatever it holds. Matched anywhere in the key,
   so `refreshToken`, `x-api-key`, `passwordHash` and `cookie` all match. */
const SECRET_KEY = /pass(word|phrase)?|token|secret|authorization|cookie|api[-_]?key|otp|credential|signature|private[-_]?key|session[-_]?id/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/* JWTs and long hex strings (32+ characters: reset tokens, digests, UUIDs
   without dashes) are treated as secrets — they are either credentials or
   capability URLs. A 24-character Mongo id is NOT masked: it is an
   identifier, and "which user" is the first question anyone asks a log. */
const TOKENISH = /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}\b|\b[0-9a-f]{32,}\b/gi;

const MAX_STRING = 2000;
const MAX_DEPTH = 4;
const MAX_KEYS = 50;
const MAX_ARRAY = 50;

function scrubText(text) {
  return text
    .replace(EMAIL, "[email]")
    .replace(TOKENISH, "[redacted]")
    .slice(0, MAX_STRING);
}

function redact(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;

  if (type === "string") return scrubText(value);
  if (type === "number" || type === "boolean") return value;
  if (type === "bigint") return String(value);
  if (type === "function" || type === "symbol") return `[${type}]`;

  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubText(String(value.message || "")),
      ...(value.code !== undefined ? { code: redact(value.code, depth + 1, seen) } : {}),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[buffer ${value.length}b]`;

  if (type === "object") {
    if (seen.has(value)) return "[circular]";
    if (depth >= MAX_DEPTH) return "[depth]";
    seen.add(value);

    if (Array.isArray(value)) {
      const out = value.slice(0, MAX_ARRAY).map((item) => redact(item, depth + 1, seen));
      if (value.length > MAX_ARRAY) out.push(`…${value.length - MAX_ARRAY} more`);
      return out;
    }

    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_KEYS)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(value[key], depth + 1, seen);
    }
    if (keys.length > MAX_KEYS) out["…"] = `${keys.length - MAX_KEYS} more keys`;
    return out;
  }

  return String(value);
}

function write(level, line) {
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}
const streamWrite = write;

/**
 * @param {string} level  error | warn | info | debug
 * @param {string} message  what happened, in words
 * @param {object} [fields]  structured context; scrubbed before it is written
 */
function log(level, message, fields = {}, bindings = {}) {
  // `silent` is above every level, so the comparison alone would let errors
  // through; it has to be named.
  if (!(level in LEVELS) || level === "silent" || threshold >= LEVELS.silent || LEVELS[level] > threshold) return;
  let line;
  try {
    line = JSON.stringify({
      t: new Date().toISOString(),
      level,
      msg: scrubText(String(message ?? "")),
      ...redact(bindings),
      ...redact(fields),
    });
  } catch {
    // A field that cannot be serialised must not take the request down with it.
    line = JSON.stringify({ t: new Date().toISOString(), level, msg: "log line could not be serialised" });
  }
  write(level, line);
}

/** A logger that adds `bindings` to every line — a request id, a job name. */
function child(bindings = {}) {
  const safe = redact(bindings) || {};
  return {
    error: (message, fields) => log("error", message, fields, safe),
    warn: (message, fields) => log("warn", message, fields, safe),
    info: (message, fields) => log("info", message, fields, safe),
    debug: (message, fields) => log("debug", message, fields, safe),
    child: (more) => child({ ...safe, ...more }),
  };
}

module.exports = {
  LEVELS,
  log,
  error: (message, fields) => log("error", message, fields),
  warn: (message, fields) => log("warn", message, fields),
  info: (message, fields) => log("info", message, fields),
  debug: (message, fields) => log("debug", message, fields),
  child,
  redact,
  scrubText,
  level: () => Object.keys(LEVELS).find((name) => LEVELS[name] === threshold) || "custom",
  setLevel: (name) => {
    if (!(name in LEVELS)) throw new Error(`unknown log level: ${name}`);
    threshold = LEVELS[name];
  },
  /** Test hook: send every line to `fn(line, level)` instead of the streams. */
  _setSink: (fn) => {
    write = fn ? (level, line) => fn(line, level) : streamWrite;
  },
};
