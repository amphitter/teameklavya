/**
 * Admin observability (Stage F4, consumed by C6).
 * ─────────────────────────────────────────────────
 * Four admin-only reads that answer "what is wrong, what happened, and what is
 * running?" without anyone opening a log drain or a database console:
 *
 *   GET /overview  readiness, error summary, the latest errors, job status
 *   GET /errors    the captured errors (ring buffer, newest first)
 *   GET /audit     the audit trail — ownership and moderation, filterable
 *   GET /jobs      which schedulers are running, and how they are driven
 *
 * Everything is read-only. Nothing here changes a record, and nothing here is
 * reachable without passing the admin guard (auth + role + MFA when the admin
 * has it enabled), which is applied in the router.
 */
"use strict";

const mongoose = require("mongoose");
const AuditLog = require("../models/auditLog.model");
const { ModerationAuditLog } = require("../models/moderationAuditLog.model");
const errorMonitor = require("../services/error-monitor.service");
const health = require("../services/health.service");
const logger = require("../utils/logger");

const MAX_LIMIT = 100;
const MAX_PAGE = 1000;
const MAX_DETAIL = 1000;

/* Digits only. `parseInt` would read "1e9" as 1 and "-3" as -3, which then
   clamp to the ends of the range — a request asking for page -3 should get
   the default, not the last page. */
function clampInt(value, fallback, min, max) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return fallback;
  return Math.max(min, Math.min(Number.parseInt(text, 10), max));
}

function isObjectId(value) {
  return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);
}

function parseDate(value) {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at);
}

function actorOf(raw) {
  if (!raw) return null;
  if (typeof raw === "string") return { id: raw, name: "Unknown", username: null };
  const name = [raw.firstName, raw.lastName].filter(Boolean).join(" ").trim();
  return { id: String(raw._id), name: name || raw.username || "Unknown", username: raw.username || null };
}

function ownershipEntry(doc) {
  return {
    id: String(doc._id),
    source: "ownership",
    at: doc.createdAt,
    action: doc.action,
    actor: actorOf(doc.actor),
    targetType: doc.organization ? "organization" : doc.community ? "community" : "platform",
    targetId: doc.organization ? String(doc.organization) : doc.community ? String(doc.community) : null,
    reason: "",
    details: String(doc.details || "").slice(0, MAX_DETAIL),
  };
}

function moderationEntry(doc) {
  return {
    id: String(doc._id),
    source: "moderation",
    at: doc.createdAt,
    action: doc.action,
    actor: actorOf(doc.actor),
    actorType: doc.actorType || "human",
    targetType: doc.targetType,
    targetId: doc.targetId ? String(doc.targetId) : null,
    reason: String(doc.reason || "").slice(0, MAX_DETAIL),
    policyCategory: doc.policyCategory || "",
    details: "",
  };
}

const OWNERSHIP_SELECT = "action details actor organization community createdAt";
const MODERATION_SELECT =
  "action actor actorType targetType targetId reason policyCategory createdAt";
const ACTOR_FIELDS = "firstName lastName username";

function buildFilter({ action, actor, targetType, from, to }, { moderation }) {
  const filter = {};
  if (action) filter.action = String(action).slice(0, 80);
  if (actor && isObjectId(actor)) filter.actor = new mongoose.Types.ObjectId(actor);
  if (moderation && targetType) filter.targetType = String(targetType).slice(0, 40);
  const start = parseDate(from);
  const end = parseDate(to);
  if (start || end) {
    filter.createdAt = {};
    if (start) filter.createdAt.$gte = start;
    if (end) filter.createdAt.$lte = end;
  }
  return filter;
}

async function queryOwnership(filter, { skip, limit }) {
  const [docs, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate("actor", ACTOR_FIELDS).select(OWNERSHIP_SELECT).lean(),
    AuditLog.countDocuments(filter),
  ]);
  return { entries: docs.map(ownershipEntry), total };
}

async function queryModeration(filter, { skip, limit }) {
  const [docs, total] = await Promise.all([
    ModerationAuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("actor", ACTOR_FIELDS)
      .select(MODERATION_SELECT)
      .lean(),
    ModerationAuditLog.countDocuments(filter),
  ]);
  return { entries: docs.map(moderationEntry), total };
}

/**
 * GET /admin/observability/audit
 *
 * `source=ownership|moderation` pages through one trail. `source=all` (the
 * default) is a merged view of the most recent `limit` entries of each, sorted
 * by time — enough to see what has been happening, with the two trails one
 * click apart when an admin needs to go back.
 */
exports.getAudit = async (req, res) => {
  try {
    const source = String(req.query.source || "all").toLowerCase();
    const limit = clampInt(req.query.limit, 50, 1, MAX_LIMIT);
    const page = clampInt(req.query.page, 1, 1, MAX_PAGE);
    const skip = (page - 1) * limit;

    let entries;
    let total;
    let hasMore;

    if (source === "ownership") {
      const result = await queryOwnership(buildFilter(req.query, { moderation: false }), { skip, limit });
      entries = result.entries;
      total = result.total;
      hasMore = skip + entries.length < total;
    } else if (source === "moderation") {
      const result = await queryModeration(buildFilter(req.query, { moderation: true }), { skip, limit });
      entries = result.entries;
      total = result.total;
      hasMore = skip + entries.length < total;
    } else {
      const [ownership, moderation] = await Promise.all([
        queryOwnership(buildFilter(req.query, { moderation: false }), { skip: 0, limit }),
        queryModeration(buildFilter(req.query, { moderation: true }), { skip: 0, limit }),
      ]);
      entries = [...ownership.entries, ...moderation.entries]
        .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
        .slice(0, limit);
      total = ownership.total + moderation.total;
      hasMore = ownership.entries.length === limit || moderation.entries.length === limit;
    }

    res.set("Cache-Control", "private, no-store");
    return res.json({ success: true, source, page, limit, total, hasMore, entries });
  } catch (error) {
    errorMonitor.capture(error, { op: "GET /admin/observability/audit", status: 500 });
    return res.status(500).json({ success: false, message: "Failed to read the audit trail" });
  }
};

/** GET /admin/observability/errors */
exports.getErrors = (req, res) => {
  const limit = clampInt(req.query.limit, 50, 1, errorMonitor.MAX_EVENTS);
  const since = typeof req.query.since === "string" ? req.query.since : undefined;
  res.set("Cache-Control", "private, no-store");
  return res.json({
    success: true,
    summary: errorMonitor.summary(),
    errors: errorMonitor.recent({ limit, since }),
  });
};

/** Which schedulers exist, and what drives each one. */
function jobStatus() {
  const remindersDisabled = process.env.DISABLE_REMINDERS === "true";
  return {
    schedulers: [
      {
        name: "event-reminders",
        what: "e-mails attendees before their event starts",
        mode: remindersDisabled ? "disabled" : "in-process",
        intervalMin: Math.max(5, Number.parseInt(process.env.REMINDER_INTERVAL_MIN, 10) || 15),
        externalEndpoint: "/api/cron/reminders",
      },
      {
        name: "enforcement-expiry",
        what: "lifts suspensions and IP restrictions when they end",
        mode: "in-process",
      },
      {
        name: "weekly-digest",
        what: "the weekly e-mail digest",
        mode: "external-cron",
        externalEndpoint: "/api/cron/weekly-digest",
      },
    ],
    cronSecretConfigured: Boolean(process.env.CRON_SECRET),
    queues: [],
    note:
      "Schedulers run inside the API process. A durable queue with retries and a dead-letter list is Stage F2; until then the external cron endpoints are the way to drive a job when the instance may be asleep.",
  };
}

/** GET /admin/observability/jobs */
exports.getJobs = (req, res) => {
  res.set("Cache-Control", "private, no-store");
  return res.json({ success: true, ...jobStatus() });
};

/** GET /admin/observability/overview — one request for the whole page. */
exports.getOverview = async (req, res) => {
  try {
    const readiness = await health.readiness();
    res.set("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      health: readiness,
      errors: errorMonitor.summary(),
      recentErrors: errorMonitor.recent({ limit: 20 }),
      jobs: jobStatus(),
      log: { level: logger.level() },
    });
  } catch (error) {
    errorMonitor.capture(error, { op: "GET /admin/observability/overview", status: 500 });
    return res.status(500).json({ success: false, message: "Failed to build the observability overview" });
  }
};

exports._internals = { jobStatus, buildFilter, ownershipEntry, moderationEntry, clampInt, isObjectId };
