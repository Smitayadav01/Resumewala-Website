import express from "express";
import multer from "multer";
import {createJob,
  getJobs,
  deleteJob,
  updateJob,
  applyJob,
  getMyJobs,
  getJobById,
  duplicateJob,
  getPublicJobs, } from "../controllers/jobController.js";
import authMiddleware from "../middlewares/authMiddleware.js";
import { applyForJob } from "../controllers/applicationController.js";
import CandidateModel from "../models/CandidateModel.js";
import Application from "../models/Application.js";
import Job from "../models/job.js";
import ProfileModel from "../models/Profile.js";
import { sendEmail } from "../utils/sendEmail.js";
import { jobAppliedAdminTemplate, jobAppliedUserTemplate } from "../utils/emailTemplates.js";
import UserModel from "../models/User.js";


const router = express.Router();

// ----------------- MULTER SETUP -----------------
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, "uploads/");
  },
  filename: function (req, file, cb) {
    cb(null, Date.now() + "-" + file.originalname);
  },
});

const upload = multer({ storage });

// ----------------- JOB ROUTES -----------------

// Create Job
router.post("/", createJob);

// Get All Jobs
router.get("/", getJobs);

/**
 * ✅ PHASE 2 APPLY — employer-posted jobs
 *
 * This route was missing. Jobs.tsx branches on job.source: admin-posted
 * jobs ("phase1") post form data to /apply below, while employer-posted
 * jobs ("phase2") post JSON here, with the job id in the path. Nothing
 * handled that shape, so applying to any employer job returned 404 while
 * admin jobs worked — which is why it failed on some listings only.
 *
 * applyForJob already existed in applicationController.js and reads
 * req.params.jobId, so only the registration was missing. It writes an
 * Application record, which is what feeds the employer's Applicant Panel.
 */
router.post("/:jobId/apply", authMiddleware, applyForJob);

// ✅ APPLY ROUTE MUST BE BEFORE /:id routes
// Otherwise Express reads "apply" as an :id param and it never hits this handler
router.post(
  "/apply",
  authMiddleware,
  upload.single("resume"),
  async (req, res) => {
    try {
      const { jobId, personalInfo, experiences, education, skills } = req.body;
      const userId = req.user.id;

      if (!jobId || !personalInfo) {
        return res.status(400).json({
          success: false,
          message: "Missing required fields",
        });
      }

      const profile  = await ProfileModel.findOne({userId})

      // Check if job exists
      const job = await Job.findById(jobId);
      if (!job) {
        return res.status(404).json({
          success: false,
          message: "Job not found",
        });
      }

      // Check if user already applied
      const existing = await CandidateModel.findOne({
        jobId,
        userId,
      });

      if (existing) {
        return res.status(400).json({
          success: false,
          message: "You already applied for this job",
        });
      }

      // Create Candidate document
      const candidate = await CandidateModel.create({
        jobId,
        userId,
        personalInfo: profile.personal || {},
        experiences: profile.experience || [],
        education: profile.education || [],
        skills: profile.skills || [],
        resumeUrl: profile.resume?.url || null,
      });

      // after candidate is created, fetch user info for email
      const user = await UserModel.findById(userId);

      //Email to user
      
      await sendEmail({
        to: user.email,
        subject: `✅ Application Submitted - ${job.title} at ${job.company}`,
        html: jobAppliedUserTemplate(user.fullName, job.title, job.company),
      });

      // Email to admin
      await sendEmail({
        to: process.env.ADMIN_EMAIL,
        subject: `📋 New Application - ${job.title} at ${job.company}`,
        html: jobAppliedAdminTemplate(user.fullName, user.email, job.title, job.company),
      });

      res.status(201).json({
        success: true,
        message: "Applied successfully",
        candidate,
      });

    } catch (err) {
      console.error("Apply Job Error:", err);
      res.status(500).json({
        success: false,
        message: "Server error while applying",
      });
    }
  }
);


router.get("/applied", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    /**
     * Both application models, not just CandidateModel.
     *
     * Phase-1 (admin) applications land in CandidateModel; Phase-2
     * (employer) applications land in Application. This endpoint only read
     * the first, so after applying to an employer job the button reset to
     * "Apply Now" on reload and the candidate could apply again — the
     * second attempt then failed with "You have already applied."
     */
    const [phase1, phase2] = await Promise.all([
      CandidateModel.find({ userId }).select("jobId").lean(),
      Application.find({ candidate: userId }).select("job").lean(),
    ]);

    const jobIds = [
      ...phase1.map((app) => String(app.jobId)),
      ...phase2.map((app) => String(app.job)),
    ].filter(Boolean);

    res.status(200).json({
      success: true,
      jobIds: [...new Set(jobIds)],
    });

  } catch (error) {
    console.error("Fetch applied jobs error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch applied jobs"
    });
  }
});

// ✅ /:id routes come AFTER /apply
router.put("/:id", updateJob);
router.delete("/:id", deleteJob);

export default router;