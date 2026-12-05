/**
 * Liveness and readiness (Stage F4).
 * ───────────────────────────────────
 * Two different questions, two different endpoints — a distinction that
 * matters when a platform restarts a container on a failed health check:
 *
 *   liveness   "is this process still able to serve?"  Never touches a
 *              dependency. If it fails, the process is wedged and restarting
 *              it is the right answer.
 *   readiness  "should traffic be routed here right now?"  Checks the
 *              dependencies. A failed *required* dependency means 503, so the
 *              load balancer stops sending requests while the process recovers
 *              — without killing it, which would lose in-flight work and warm
 *              caches for a blip.
 *
 * A dependency that is *optional* by design (Redis, which every caller falls
 * back from) can only make the service "degraded", never "down": returning 503
 * because an optional cache is unreachable would turn a graceful degradation
 * into an outage.
 *
 * No detail leaks. A check reports a status, a latency and a short reason
 * ("not connected", "ping failed") — never an error message, which for a
 * database would carry the connection string.
 */
"use strict";

const mongoose = require("mongoose");

const CHECK_TIMEOUT_MS = 2000;
const HEAP_DEGRADED_PERCENT = 90;
const LOOP_LAG_DEGRADED_MS = 250;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ── Probes ───────────────────────────────────────────────────────────────
   Each returns { status, detail?, latencyMs? } and must never throw. */

async function mongoProbe() {
  const state = mongoose.connection.readyState; // 0 disconnected · 1 connected · 2 connecting · 3 disconnecting
  if (state !== 1) {
    return { status: state === 2 ? "degraded" : "down", detail: state === 2 ? "connecting" : "not connected" };
  }
  const started = Date.now();
  try {
    await withTimeout(mongoose.connection.db.admin().ping(), CHECK_TIMEOUT_MS);
    return { status: "ok", latencyMs: Date.now() - started };
  } catch (error) {
    return {
      status: "down",
      latencyMs: Date.now() - started,
      detail: error?.message === "timeout" ? "ping timed out" : "ping failed",
    };
  }
}

function memoryProbe() {
  const { heapUsed, heapTotal, rss } = process.memoryUsage();
  const percent = heapTotal ? Math.round((heapUsed / heapTotal) * 100) : 0;
  return {
    status: percent >= HEAP_DEGRADED_PERCENT ? "degraded" : "ok",
    percent,
    rssMb: Math.round(rss / 1048576),
    detail: percent >= HEAP_DEGRADED_PERCENT ? "heap nearly full" : undefined,
  };
}

/* The delay before a `setImmediate` callback runs is the cheapest honest
   measure of a blocked event loop: if the loop is busy, the callback is late. */
function eventLoopProbe() {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    setImmediate(() => {
      const lagMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
      resolve({
        status: lagMs > LOOP_LAG_DEGRADED_MS ? "degraded" : "ok",
        latencyMs: lagMs,
        detail: lagMs > LOOP_LAG_DEGRADED_MS ? "event loop is slow" : undefined,
      });
    });
  });
}

async function redisProbe() {
  // Read defensively: a missing or half-initialised cache must not break the
  // readiness endpoint — reporting on degradation is the whole point.
  try {
    const cacheService = require("./cache.service");
    const provider = cacheService.provider;
    if (!provider || (provider.name || "memory") === "memory") {
      return { status: "ok", detail: "not configured (memory)" };
    }
    if (provider.state === "open") return { status: "degraded", detail: "circuit open, falling back to memory" };
    return { status: "ok", detail: String(provider.name) };
  } catch {
    return { status: "ok", detail: "not configured (memory)" };
  }
}

const CHECKS = [
  { name: "mongo", required: true, probe: mongoProbe },
  { name: "redis", required: false, probe: redisProbe },
  { name: "memory", required: false, probe: memoryProbe },
  { name: "eventLoop", required: false, probe: eventLoopProbe },
];

const RANK = { ok: 0, degraded: 1, down: 2 };

async function runCheck(check) {
  const started = Date.now();
  try {
    const result = (await check.probe()) || { status: "down" };
    return {
      name: check.name,
      required: check.required,
      status: RANK[result.status] === undefined ? "down" : result.status,
      latencyMs: result.latencyMs ?? Date.now() - started,
      ...(result.percent !== undefined ? { percent: result.percent } : {}),
      ...(result.rssMb !== undefined ? { rssMb: result.rssMb } : {}),
      ...(result.detail ? { detail: String(result.detail) } : {}),
    };
  } catch {
    return { name: check.name, required: check.required, status: "down", latencyMs: Date.now() - started, detail: "check failed" };
  }
}

/** "ok" → nothing to do; any required check down → "down"; anything else → "degraded". */
function overall(checks) {
  if (checks.some((c) => c.required && c.status === "down")) return "down";
  if (checks.some((c) => c.status !== "ok")) return "degraded";
  return "ok";
}

function liveness() {
  return {
    status: "ok",
    service: "eventhub-api",
    timestamp: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
  };
}

async function readiness({ checks = CHECKS } = {}) {
  const results = await Promise.all(checks.map(runCheck));
  return {
    ...liveness(),
    status: overall(results),
    checks: results,
  };
}

/** The HTTP status a readiness result should be sent with. */
function httpStatus(status) {
  return status === "down" ? 503 : 200;
}

module.exports = {
  liveness,
  readiness,
  overall,
  httpStatus,
  CHECKS,
  CHECK_TIMEOUT_MS,
  /** Test hook: run the logic over a fixed set of checks. */
  _run: async (checks) => readiness({ checks }),
};
