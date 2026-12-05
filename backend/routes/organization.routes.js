/**
 * EventHub Organization Routes
 * ─────────────────────────────
 *  POST /api/organizations                 create (admin)
 *  GET  /api/organizations?q=              public list + counts
 *  GET  /api/organizations/mine            orgs I can attach events to (auth)
 *  GET  /api/organizations/mine/followed   communities in my sidebar (auth)
 *  GET  /api/organizations/:slug           public profile (viewer-aware)
 *  GET  /api/organizations/:slug/events    public events of the org
 *  PUT  /api/organizations/:id             update (creator/admin)
 *  POST /api/organizations/:id/follow      toggle follow (auth)
 */
const express = require("express");
const router = express.Router();
const orgController = require("../controllers/organization.controller");
const { requireAuth, requireAdmin, optionalUser, requireSuperAdmin } = require("../middleware/auth.middleware");
const { requireMfaIfPrivileged } = require("../services/privileged-access.service");

// Changing who runs an organization, or its affiliations, is an organizer
// action: an account with MFA on does it only from a verified session.
const managerGuard = [requireAuth, requireMfaIfPrivileged()];

router.post("/", requireAuth, requireAdmin, orgController.createOrganization);
router.get("/categories", orgController.getOrganizationCategories);
router.get("/", optionalUser, orgController.getOrganizations);
router.get("/mine", requireAuth, orgController.getMyOrganizations);
router.get("/mine/followed", requireAuth, orgController.getFollowedOrganizations);
router.get("/suggested", requireAuth, orgController.getSuggestedOrganizations);
router.get("/:id/parent-options", requireAuth, orgController.getOrganizationParentOptions);
router.get("/:id/members", requireAuth, orgController.getOrganizationMembers);
router.post("/:id/members", ...managerGuard, orgController.inviteOrganizationMember);
router.post("/:id/members/invitations/:action", requireAuth, orgController.resolveOrganizationInvitation);
router.patch("/:id/members/:userId", ...managerGuard, orgController.updateOrganizationMemberRole);
router.delete("/:id/members/:userId", ...managerGuard, orgController.revokeOrganizationMember);
router.get("/:slug/children", orgController.getOrganizationChildren);
router.get("/:slug", optionalUser, orgController.getOrganizationBySlug);
router.get("/:slug/events", orgController.getOrganizationEvents);
router.get("/:slug/posts", optionalUser, orgController.getOrganizationPosts);
router.get("/:slug/communities", orgController.getOrganizationCommunities);
router.put("/:id", ...managerGuard, orgController.updateOrganization);
router.post("/:id/follow", requireAuth, orgController.toggleFollowOrg);

/* ── Affiliation Lifecycle (Master Refactor) ── */
router.post("/:id/affiliation/request", requireAuth, orgController.requestAffiliation);
router.post("/:id/affiliation/approve", ...managerGuard, orgController.approveAffiliation);
router.post("/:id/affiliation/reject", ...managerGuard, orgController.rejectAffiliation);
router.post("/:id/affiliation/suspend", ...managerGuard, orgController.suspendAffiliation);
router.post("/:id/affiliation/revoke", ...managerGuard, orgController.revokeAffiliation);
router.post("/:id/affiliation/transfer", ...managerGuard, orgController.transferAffiliation);
router.get("/:id/affiliation/history", requireAuth, orgController.getAffiliationHistory);

/* ── Ownership Verification (Super Admin) ── */
router.post("/:id/verify", requireAuth, requireSuperAdmin, orgController.verifyOrganization);
router.post("/:id/unverify", requireAuth, requireSuperAdmin, orgController.unverifyOrganization);
router.post("/:id/managers", requireAuth, requireSuperAdmin, orgController.addOrgManager);
router.post("/:id/managers/remove", requireAuth, requireSuperAdmin, orgController.removeOrgManager);

module.exports = router;
