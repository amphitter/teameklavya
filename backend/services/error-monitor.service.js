/**
 * Error monitor (Stage F4).
 * ─────────────────────────
 * Every 5xx and every unhandled rejection is captured here, once, with the
 * context that makes it diagnosable (request id, operation, user id, status)
 * and none of the context that makes it a liability (no bodies, no headers, no
 * tokens — the logger's redaction is applied to everything).
 *
 * Three things happen to a captured error:
 *
 *   1. It is written to the structured log (so the log drain sees it).
 *   2. It goes into a bounded in-memory ring (the last 200), which the admin
 *      observability page reads. Bounded on purpose: an error loop must not
 *      turn the process's memory into the incident.
 *   3. It is forwarded to `ERROR_MONITOR_WEBHOOK_URL` when one is set. The
 *      transport is fire-and-forget with a timeout and a circuit breaker: an
 *      unreachable monitor must never slow a request down, and a monitor that
 *      is itself failing must not receive a retry storm of the same failure.
 *
 * There is no vendor SDK. A webhook is the smallest thing that works with any
 * collector (Sentry's inbound webhook, a log drain, a Slack relay); swapping in
 * an SDK later means changing `transport` and nothing else.
 */
"use strict";

const crypto = require("crypto");
const logger = require("../utils/logger");

const MAX_EVENTS = 200;
const MAX_FINGERPRINTS = 500;
const MAX_MESSAGE = 500;
const MAX_STACK = 4000;
const WEBHOOK_TIMEOUT_MS = 3000;
const BREAKER_FAILURES = 5;
const BREAKER_OPEN_MS = 60_000;

const events = []; // oldest first
const fingerprints = new Map(); // fingerprint -> { count, firstSeen, lastSeen, name, message }
let total = 0;
let lastAt = null;

/* Forwarding state. `transport` is replaceable so the selftest can observe
   what would have been sent without opening a socket. */
let transport = defaultTransport;
let consecutiveFailures = 0;
let breakerOpenUntil = 0;
const forwarding = { sent: 0, failed: 0, dropped: 0 };

function defaultTransport(url, payload, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}

/**
 * Same error, same fingerprint — so "500 of these in a minute" is one row and
 * not five hundred. Numbers and ids in the message are normalised away (a
 * message that embeds an ObjectId is the same bug every time).
 */
function fingerprintOf(error) {
  const name = String(error?.name || "Error");
  const message = String(error?.message || error || "")
    .replace(/[0-9a-f]{24}/gi, "<id>")
    .replace(/\d+/g, "<n>")
    .slice(0, 200);
  const frames = String(error?.stack || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, 3)
    .map((line) => line.replace(/:\d+:\d+\)?$/, ""))
    .join("|");
  return crypto.createHash("sha1").update(`${name}|${message}|${frames}`).digest("hex").slice(0, 16);
}

function forward(record) {
  const url = process.env.ERROR_MONITOR_WEBHOOK_URL;
  if (!url) return;
  if (Date.now() < breakerOpenUntil) {
    forwarding.dropped += 1;
    return;
  }
  const payload = { service: "eventhub-api", environment: process.env.NODE_ENV || "development", event: record };
  forwarding.sent += 1;
  Promise.resolve()
    .then(() => transport(url, payload, WEBHOOK_TIMEOUT_MS))
    .then(
      (response) => {
        if (response && response.ok === false) throw new Error(`monitor answered ${response.status}`);
        consecutiveFailures = 0;
      },
      (error) => {
        forwarding.failed += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= BREAKER_FAILURES) {
          breakerOpenUntil = Date.now() + BREAKER_OPEN_MS;
          logger.warn("error monitor circuit opened", { failures: consecutiveFailures, reason: String(error?.message || error) });
        }
      }
    );
}

/**
 * Record one error. Never throws and never rejects: it runs on the failure
 * path, where a second failure helps nobody.
 *
 * @param {unknown} error
 * @param {object} [context]  requestId, op, userId, status, route — anything
 *                           else is redacted, and secrets are removed.
 */
function capture(error, context = {}) {
  try {
    const now = new Date().toISOString();
    const fingerprint = fingerprintOf(error);
    const known = fingerprints.get(fingerprint);
    const count = (known?.count || 0) + 1;
    if (known) {
      known.count = count;
      known.lastSeen = now;
    } else {
      if (fingerprints.size >= MAX_FINGERPRINTS) fingerprints.delete(fingerprints.keys().next().value);
      fingerprints.set(fingerprint, {
        count: 1,
        firstSeen: now,
        lastSeen: now,
        name: String(error?.name || "Error"),
        message: logger.scrubText(String(error?.message || error || "")).slice(0, MAX_MESSAGE),
      });
    }

    const record = {
      id: crypto.randomUUID(),
      at: now,
      fingerprint,
      count,
      name: String(error?.name || "Error"),
      message: logger.scrubText(String(error?.message || error || "")).slice(0, MAX_MESSAGE),
      stack: logger.scrubText(String(error?.stack || "")).slice(0, MAX_STACK),
      context: logger.redact(context) || {},
    };

    events.push(record);
    if (events.length > MAX_EVENTS) events.shift();
    total += 1;
    lastAt = now;

    logger.error("captured error", { fingerprint, name: record.name, message: record.message, context: record.context });
    forward(record);
    return record;
  } catch {
    return null;
  }
}

/** Newest first. `limit` is capped at MAX_EVENTS; `since` is an ISO timestamp. */
function recent({ limit = 50, since } = {}) {
  const cap = Math.max(1, Math.min(Number(limit) || 50, MAX_EVENTS));
  let list = events;
  if (since) {
    const from = Date.parse(since);
    if (!Number.isNaN(from)) list = list.filter((event) => Date.parse(event.at) >= from);
  }
  return list.slice(-cap).reverse();
}

/** The shape the admin page leads with: how many, how many kinds, which kinds. */
function summary() {
  const top = [...fingerprints.entries()]
    .map(([fingerprint, entry]) => ({ fingerprint, ...entry }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  return {
    total,
    distinct: fingerprints.size,
    buffered: events.length,
    capacity: MAX_EVENTS,
    lastAt,
    forwarding: {
      configured: Boolean(process.env.ERROR_MONITOR_WEBHOOK_URL),
      circuitOpen: Date.now() < breakerOpenUntil,
      ...forwarding,
    },
    top,
  };
}

module.exports = {
  capture,
  recent,
  summary,
  fingerprintOf,
  MAX_EVENTS,
  /** Test hooks. */
  reset: () => {
    events.length = 0;
    fingerprints.clear();
    total = 0;
    lastAt = null;
    consecutiveFailures = 0;
    breakerOpenUntil = 0;
    forwarding.sent = forwarding.failed = forwarding.dropped = 0;
  },
  _setTransport: (fn) => {
    transport = fn || defaultTransport;
  },
  _breaker: { BREAKER_FAILURES, BREAKER_OPEN_MS },
};
