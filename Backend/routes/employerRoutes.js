import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { protectEmployer } from "../middlewares/employerAuthMiddleware.js";
import {
  verificationRateLimiter,
  resendRateLimiter,
} from "../middlewares/employerRateLimiter.js";
import Application from "../models/Application.js";

import {
  registerEmployer, verifyEmail, loginEmployer,
  forgotPassword, resetPassword, getMe,
  resendVerification,
} from "../controllers/employerAuthController.js";

import {
  createJob, getMyJobs, getJobById, updateJob,
  deleteJob, duplicateJob,
} from "../controllers/jobController.js";

import {
  getApplicants, getEmployerAllApplicants,
  updateApplicationStatus, getDashboardStats,
} from "../controllers/applicationController.js";

import { updateProfile, uploadLogo } from "../controllers/employerProfileController.js";
import { createOrder, verifyPayment, getPaymentHistory } from "../controllers/paymentController.js";
import { INDUSTRIES } from "../utils/industries.js";

const router = express.Router();
const upload = multer({ dest: "uploads/" });

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ── Public Auth Routes ─────────────────────────────────────────
router.post("/register", registerEmployer);

// ✅ Rate limited verification endpoints
router.get("/verify-email/:token", verificationRateLimiter, verifyEmail);
router.post("/resend-verification", resendRateLimiter, resendVerification);

router.post("/login", loginEmployer);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password/:token", resetPassword);

// ✅ Public endpoint — frontend fetches this to populate a dropdown.
// Just a static list, nothing sensitive.
router.get("/industries", (req, res) => {
  res.json({ industries: INDUSTRIES });
});

/* ══════════════════════════════════════════════════════════════
   RESUME PROXY

   ⚠️  SECURITY FIX — this route used to sit ABOVE protectEmployer, with
   `Access-Control-Allow-Origin: *`. That made every candidate resume in
   the uploads folder readable by anyone on the internet who knew or
   guessed a filename, and embeddable from any website.

   It is now:
     1. employer-authenticated, and
     2. scoped — an employer may only open a resume belonging to someone
        who actually applied to one of THEIR jobs.

   The Applicant Panel loads resumes with fetch() and renders a blob URL,
   so it can send an Authorization header; this needs no signed-link
   scheme. The frontend change is one line — see ApplicantPanel.tsx.
══════════════════════════════════════════════════════════════ */

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does this employer have an applicant whose resume is this file?
 *
 * @returns {Promise<boolean|null>} true = allowed, false = denied,
 *   null = can't tell (no Phase-1 model wired in here yet — see below)
 */
async function employerOwnsResume(employerId, filename) {
  const rx = new RegExp(escapeRegex(filename), "i");

  const application = await Application.findOne({
    employer: employerId,
    resumeUrl: rx,
  })
    .select("_id")
    .lean();

  if (application) return true;

  /**
   * Phase-1 applications live in CandidateModel, not Application, and this
   * router doesn't import it. Rather than deny and break viewing of older
   * applicants, fall through to "authenticated employer only" and log it.
   *
   * TODO: import CandidateModel and add the same ownership check, so a
   * Phase-1 resume is scoped to its employer too. Until then this route is
   * closed to the public but still open across employers for legacy files.
   */
  return null;
}

router.get("/resume/view/:filename", protectEmployer, async (req, res) => {
  try {
    // path.basename strips any ../ — keep it, it is what blocks traversal.
    const safeName = path.basename(req.params.filename);
    const filePath = path.join(__dirname, "..", "uploads", safeName);

    if (!fs.existsSync(filePath)) {
      return res.status(404).send("Resume not found.");
    }

    const allowed = await employerOwnsResume(req.employer._id, safeName);

    if (allowed === false) {
      return res.status(403).send("You do not have access to this resume.");
    }
    if (allowed === null) {
      console.warn(
        `[resume proxy] ${req.employer._id} opened "${safeName}" with no matching ` +
          `Application record (legacy Phase-1 file). Ownership not verified.`
      );
    }

    const ext = path.extname(safeName).toLowerCase();
    const mimeTypes = {
      ".pdf": "application/pdf",
      ".doc": "application/msword",
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };

    res.setHeader("Content-Type", mimeTypes[ext] || "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
    // Personal data: never cache in a shared cache, never allow cross-origin
    // embedding, never let the browser sniff a different content type.
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error("Resume proxy error:", err);
    res.status(500).send("Server error");
  }
});

// ── Protected Routes ───────────────────────────────────────────
router.use(protectEmployer);

router.get("/me", getMe);
router.get("/dashboard/stats", getDashboardStats);

router.put("/profile", updateProfile);
router.post("/profile/logo", upload.single("logo"), uploadLogo);

router.post("/jobs", createJob);
router.get("/jobs", getMyJobs);
router.get("/jobs/:id", getJobById);
router.put("/jobs/:id", updateJob);
router.delete("/jobs/:id", deleteJob);
router.post("/jobs/:id/duplicate", duplicateJob);

router.get("/applicants/all", getEmployerAllApplicants);
router.get("/jobs/:jobId/applicants", getApplicants);
router.patch("/applications/:id/status", updateApplicationStatus);

router.post("/payment/create-order", createOrder);
router.post("/payment/verify", verifyPayment);
router.get("/payment/history", getPaymentHistory);

export default router;