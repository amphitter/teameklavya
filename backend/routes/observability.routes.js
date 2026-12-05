/**
 * Admin observability routes (Stage F4).
 * ─────────────────────────────────────────
 * Mounted at /api/admin/observability. Every route passes the same guard as
 * the rest of /api/admin — authentication, the admin role, and MFA when the
 * admin has it enabled — because an error list and an audit trail are exactly
 * what an attacker who has taken an account would look for.
 */
"use strict";

const express = require("express");
const router = express.Router();

const { requireAuth, requireAdmin } = require("../middleware/auth.middleware");
const { requireMfaIfPrivileged } = require("../services/privileged-access.service");
const controller = require("../controllers/observability.controller");

const adminGuard = [requireAuth, requireAdmin, requireMfaIfPrivileged()];

router.get("/overview", ...adminGuard, controller.getOverview);
router.get("/errors", ...adminGuard, controller.getErrors);
router.get("/audit", ...adminGuard, controller.getAudit);
router.get("/jobs", ...adminGuard, controller.getJobs);

module.exports = router;
