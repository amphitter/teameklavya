const express = require("express");
const router = express.Router();

const { requireAuth, requireAdmin } = require("../middleware/auth.middleware");
const { requireMfaIfPrivileged } = require("../services/privileged-access.service");

// Platform administration is the highest-value target on the site. An admin
// who has switched MFA on reaches none of it from a password-only session —
// the gate runs after `requireAuth`, which is what tells it which session the
// request belongs to.
const adminGuard = [requireAuth, requireAdmin, requireMfaIfPrivileged()];
const { limiters } = require("../config/rate-limits");
const adminController = require("../controllers/admin.controller");
const communicationController = require("../controllers/communication.controller");


router.get("/stats", ...adminGuard, adminController.getDashboardStats);
router.get("/users", ...adminGuard, adminController.getAllUsers);
router.get("/users/export", ...adminGuard, adminController.exportUsersCSV);
router.get("/events", ...adminGuard, adminController.getAdminEvents);
router.get("/activity", ...adminGuard, adminController.getRecentActivity);
router.get("/analytics", ...adminGuard, adminController.getAnalytics);
// Part 5, Phase 7 (§59/§60/§61) — admin-only; exposes provider budgets
router.get("/infrastructure", ...adminGuard, adminController.getInfrastructure);

// Part 8 — platform-wide communications and recipient-level delivery history.
router.get("/communications", ...adminGuard, communicationController.listAdminCommunications);
router.get("/communications/:communicationId/deliveries", ...adminGuard, communicationController.listDeliveries);
router.post("/communications/platform", ...adminGuard, limiters.communication, communicationController.sendPlatformMessage);

// Break-glass: an admin who lost their authenticator and recovery codes.
router.post("/users/:id/mfa-reset", ...adminGuard, adminController.resetUserMfa);
module.exports = router;
