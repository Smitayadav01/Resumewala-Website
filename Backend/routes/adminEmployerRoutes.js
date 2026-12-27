import express from "express";
import {
  getAllEmployers, approveEmployer, rejectEmployer,
  blockEmployer, verifyEmployer, getAllPayments,
  getPendingJobs, approveJob, rejectJob, setEmployerPlan,
} from "../controllers/adminEmployerController.js";
import {
  adminGetApplicants,
  adminGetAllApplications,
} from "../controllers/applicationController.js";
import authMiddleware from "../middlewares/authMiddleware.js";
import roleMiddleware from "../middlewares/roleMiddleware.js";

const router = express.Router();

/**
 * ⚠️  SECURITY FIX — this router had NO authentication on any route.
 *
 * Every endpoint below was reachable by anyone on the internet with no
 * credentials at all. The worst of them:
 *
 *   PATCH /employers/:id/set-plan   → grant any employer a paid plan,
 *                                      i.e. free premium subscriptions
 *   PATCH /jobs/:id/approve         → publish any job, bypassing moderation
 *   PATCH /employers/:id/verify     → hand out the "verified" badge
 *   PATCH /employers/:id/block      → block any employer off the platform
 *   GET   /payments                 → read every payment record
 *   GET   /applications             → read every candidate application
 *
 * Applied with router.use() so it covers every route defined below, and
 * any route added later cannot accidentally be left open.
 *
 * The admin panel calls these through authFetch, which already sends the
 * token, so nothing in the UI changes.
 */
router.use(authMiddleware, roleMiddleware(["admin"]));

router.get("/employers", getAllEmployers);
router.patch("/employers/:id/approve", approveEmployer);
router.patch("/employers/:id/reject", rejectEmployer);
router.patch("/employers/:id/block", blockEmployer);
router.patch("/employers/:id/verify", verifyEmployer);
router.patch("/employers/:id/set-plan", setEmployerPlan);

router.get("/payments", getAllPayments);

router.get("/jobs/pending", getPendingJobs);
router.patch("/jobs/:id/approve", approveJob);
router.patch("/jobs/:id/reject", rejectJob);

router.get("/jobs/:jobId/applicants", adminGetApplicants);
router.get("/applications", adminGetAllApplications);

export default router;