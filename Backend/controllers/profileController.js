import Profile from "../models/Profile.js";
import User from "../models/User.js";
import mongoose from "mongoose";
import { extractResumeText } from "../utils/pdf.js";
import { parseResumeWithAI } from "../utils/aiParser.js";
import { uploadResumeToCloudinary } from "../utils/cloudinaryUpload-old.js";
import cloudinary from "../config/cloudinary.js";
import {
  normalizeEmail,
  normalizeMobile,
  pickMobile,
} from "../utils/guestProfile.js";
import https from "https";

/* ================= UPLOAD / REPLACE RESUME =================

   Works for BOTH guests and logged-in users.

   What changed: a guest upload used to be parsed, pushed to Cloudinary and
   then thrown away — the response went back to the browser and nothing was
   written to MongoDB, so the candidate never reached the admin panel. Now a
   guest upload is saved as a Profile with userId: null and source: "guest".

   Repeat guest uploads from the same person (matched on email, else mobile)
   update their existing guest row instead of piling up duplicates.

   A guest upload is deliberately NEVER merged into an existing registered
   account here, even when the email matches — otherwise anyone could
   overwrite a real candidate's profile just by uploading a file with that
   person's email on it. Linking only happens once the person authenticates
   and proves the address is theirs (see utils/guestProfile.js).
============================================================ */

const uploadResume = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Resume file required",
      });
    }

    const allowedTypes = [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ];

    if (!allowedTypes.includes(req.file.mimetype)) {
      return res.status(400).json({
        success: false,
        message: "Only PDF or DOCX files are allowed",
      });
    }

    /**
     * STEPS 1 & 2 — read the file and parse it.
     *
     * Both are BEST EFFORT and must never abort the upload.
     *
     * The AI parser is an external paid service: it runs out of credits,
     * rate-limits, and times out. It previously threw straight out of this
     * handler, which 500'd the request and lost the resume entirely — the
     * candidate was gone even though the file was perfectly good.
     *
     * Now a parse failure just means empty fields. The file still reaches
     * Cloudinary, the candidate still reaches MongoDB, and the admin panel
     * flags the row "Incomplete profile" with the resume attached so it can
     * be read by hand. Nothing is ever lost because a third party was down.
     */
    let text = "";
    let parseFailed = false;
    let parseFailureReason = "";

    try {
      text = await extractResumeText(req.file);
    } catch (err) {
      parseFailed = true;
      parseFailureReason = `Could not read file: ${err.message}`;
      console.error("Resume text extraction failed (continuing):", err.message);
    }

    let aiParsed = {};
    if (text) {
      try {
        aiParsed = (await parseResumeWithAI(text)) || {};
      } catch (err) {
        parseFailed = true;
        // A 402/429 from the AI provider is an operational problem, not a
        // problem with this candidate's resume — make it loud in the logs.
        const status = err?.status || err?.response?.status;
        parseFailureReason = `AI parsing failed${status ? ` (${status})` : ""}: ${err.message}`;
        console.error(
          status === 402 || status === 429
            ? `⚠️  AI PARSER UNAVAILABLE (${status}) — resumes are being saved WITHOUT parsed details. Check your Google AI Studio billing.`
            : "AI parsing failed (continuing):",
          err.message
        );
      }
    }

    const parsedSkills = aiParsed.skills || [];
    const parsedExperience = aiParsed.experience || [];
    const parsedEducation = aiParsed.education || [];
    const parsedPersonal = aiParsed.personal || {};

    const previousPublicId = req.body.previousPublicId;
    if (previousPublicId) {
      await cloudinary.uploader
        .destroy(previousPublicId, { resource_type: "raw" })
        .catch((e) => console.error("Old resume cleanup failed:", e.message));
    }

    // ✅ STEP 3 — store the file on Cloudinary
    const uploadId = req.user?._id || `guest_${Date.now()}`;
    const result = await uploadResumeToCloudinary(req.file.buffer, uploadId);

    const resumeData = {
      url: result.secure_url,
      publicId: result.public_id,
      fileName: req.file.originalname,
      mimeType: req.file.mimetype,
      uploadedAt: new Date(),
    };

    // Normalised contact details — the only way to recognise this person
    // again if they register later.
    const matchEmail = normalizeEmail(parsedPersonal.email);
    const matchMobile = pickMobile(parsedPersonal);

    /* ============================================================
       CASE 1: GUEST (not logged in) — now persisted to MongoDB
    ============================================================ */
    if (!req.user) {
      // Reuse this guest's existing row if we can recognise them, so a
      // person who uploads three times is one candidate, not three.
      let guestProfile = null;
      if (matchEmail || matchMobile) {
        const or = [];
        if (matchEmail) or.push({ matchEmail });
        if (matchMobile) or.push({ matchMobile });

        guestProfile = await Profile.findOne({
          userId: null,
          mergedInto: null,
          $or: or,
        }).sort({ updatedAt: -1 });
      }

      // Replacing an earlier guest resume — drop the superseded file.
      if (guestProfile?.resume?.publicId) {
        await cloudinary.uploader
          .destroy(guestProfile.resume.publicId, { resource_type: "raw" })
          .catch((e) =>
            console.error("Guest resume cleanup failed:", e.message)
          );
      }

      // Same rule as the logged-in path: an unavailable parser must not
      // blank out details we already captured from this guest's last upload.
      const guestDoc = {
        userId: null,
        source: "guest",
        mergedInto: null,
        resume: resumeData,
      };

      if (!parseFailed) {
        guestDoc.personal = parsedPersonal;
        guestDoc.skills = parsedSkills;
        guestDoc.experience = parsedExperience;
        guestDoc.education = parsedEducation;
        guestDoc.matchEmail = matchEmail;
        guestDoc.matchMobile = matchMobile;
      } else if (!guestProfile) {
        // Nothing known about this person at all — store the file and let
        // the admin panel flag the row as incomplete.
        guestDoc.personal = {};
        guestDoc.skills = [];
        guestDoc.experience = [];
        guestDoc.education = [];
        guestDoc.matchEmail = "";
        guestDoc.matchMobile = "";
      }

      const savedGuest = guestProfile
        ? await Profile.findByIdAndUpdate(
            guestProfile._id,
            { $set: guestDoc },
            { new: true }
          )
        : await Profile.create(guestDoc);

      return res.status(200).json({
        success: true,
        guest: true,
        profileId: savedGuest._id,
        // The resume is saved either way. `parsed: false` tells the frontend
        // the fields came back empty because the parser was unavailable, not
        // because the resume was blank — so it can ask the user to fill them
        // in rather than showing an empty profile with no explanation.
        parsed: !parseFailed,
        parseMessage: parseFailed
          ? "Your resume was uploaded, but we couldn't read the details automatically. Please fill them in."
          : "",
        profile: {
          personal: parsedPersonal,
          skills: parsedSkills,
          experience: parsedExperience,
          education: parsedEducation,
          resume: resumeData,
        },
      });
    }

    /* ============================================================
       CASE 2: LOGGED-IN USER (unchanged behaviour)
    ============================================================ */
    const userId = req.user._id;

    const existingProfile = await Profile.findOne({ userId });

    if (existingProfile?.resume?.publicId) {
      await cloudinary.uploader
        .destroy(existingProfile.resume.publicId, { resource_type: "raw" })
        .catch((e) => console.error("Old resume cleanup failed:", e.message));
    }

    /**
     * Only overwrite the parsed sections when we actually parsed something.
     *
     * If the AI parser is unavailable, parsedPersonal is {} and the skill /
     * experience / education arrays are empty. Writing those over an existing
     * candidate would erase a complete profile because a third-party service
     * happened to be down. The new resume is always stored; the old details
     * are kept until a parse succeeds.
     */
    const update = {
      resume: resumeData,
      source: "registered",
      mergedInto: null,
    };

    if (!parseFailed) {
      update.personal = parsedPersonal;
      update.skills = parsedSkills;
      update.experience = parsedExperience;
      update.education = parsedEducation;
      update.matchEmail = matchEmail || normalizeEmail(req.user.email);
      update.matchMobile = matchMobile || normalizeMobile(req.user.mobileNumber);
    } else {
      // Keep whatever is already stored. For a brand-new profile there is
      // nothing to keep, so fall back to the account's own details rather
      // than creating a completely nameless row.
      if (!existingProfile) {
        update.personal = {
          fullName: req.user.fullName || "",
          email: req.user.email || "",
          mobile: req.user.mobileNumber ? String(req.user.mobileNumber) : "",
        };
      }
      update.matchEmail =
        existingProfile?.matchEmail || normalizeEmail(req.user.email);
      update.matchMobile =
        existingProfile?.matchMobile || normalizeMobile(req.user.mobileNumber);
    }

    const updatedProfile = await Profile.findOneAndUpdate(
      { userId },
      { $set: update },
      { new: true, upsert: true }
    );

    return res.status(200).json({
      success: true,
      guest: false,
      parsed: !parseFailed,
      parseMessage: parseFailed
        ? "Your resume was uploaded, but we couldn't read the details automatically. Please fill them in."
        : "",
      profile: updatedProfile,
    });
  } catch (error) {
    console.error("Resume upload error:", error);
    res.status(500).json({
      success: false,
      message: "Resume parsing failed",
    });
  }
};

/* ================= GET PROFILE ================= */

const getProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const profile = await Profile.findOne({ userId, mergedInto: null });

    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }

    res.status(200).json({ success: true, profile });
  } catch (error) {
    console.error("Get profile error:", error);
    res.status(500).json({ message: "Failed to retrieve profile" });
  }
};

/* ================= EDIT PROFILE (NO RESUME) ================= */

const EditProfile = async (req, res) => {
  try {
    const userId = req.user._id;

    // Never let a client reassign ownership or un-merge a row.
    const { userId: _ignoreUserId, mergedInto: _ignoreMerged, source: _ignoreSource, ...safe } =
      req.body || {};

    const profile = await Profile.findOneAndUpdate(
      { userId },
      { $set: safe },
      { new: true }
    );
    res.status(200).json({ success: true, profile });
  } catch (error) {
    console.error("Edit profile error:", error);
    res.status(500).json({ message: "Failed to update profile" });
  }
};

/* ================= DOWNLOAD RESUME ================= */

const downloadResume = async (req, res) => {
  try {
    const userId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    const profile = await Profile.findOne({ userId });

    if (!profile?.resume?.url) {
      return res.status(404).json({ message: "Resume not found" });
    }

    res.setHeader("Content-Disposition", "attachment; filename=resume.pdf");
    res.setHeader("Content-Type", "application/pdf");

    https.get(profile.resume.url, (cloudRes) => {
      cloudRes.pipe(res);
    });
  } catch (error) {
    console.error("Resume download error:", error);
    res.status(500).json({ message: "Failed to download resume" });
  }
};

/* ================= GUEST → ACCOUNT HANDOFF ================= */

const saveGuestProfile = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: "Login required" });
    }

    const userId = req.user._id;
    const { userId: _a, mergedInto: _b, ...data } = req.body || {};

    const profile = await Profile.findOneAndUpdate(
      { userId },
      { $set: { ...data, source: "registered", mergedInto: null } },
      { upsert: true, new: true }
    );

    res.status(200).json({ success: true, profile });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to save profile" });
  }
};

const completeGuestProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const { personal, skills, experience, education, resume } = req.body;

    const existingProfile = await Profile.findOne({ userId });

    // Only destroy the old file when a genuinely different one replaces it —
    // the guest row may be handing over the very same Cloudinary asset.
    if (
      existingProfile?.resume?.publicId &&
      resume?.publicId &&
      existingProfile.resume.publicId !== resume.publicId
    ) {
      await cloudinary.uploader
        .destroy(existingProfile.resume.publicId, { resource_type: "raw" })
        .catch((e) => console.error("Old resume cleanup failed:", e.message));
    }

    const profile = await Profile.findOneAndUpdate(
      { userId },
      {
        personal,
        skills,
        experience,
        education,
        resume,
        source: "registered",
        mergedInto: null,
        matchEmail: normalizeEmail(personal?.email || req.user.email),
        matchMobile: pickMobile(personal || {}) || normalizeMobile(req.user.mobileNumber),
      },
      { upsert: true, new: true }
    );

    return res.status(200).json({ success: true, profile });
  } catch (err) {
    console.log(err);
    res.status(500).json({
      success: false,
      message: "Failed to complete profile",
    });
  }
};

export {
  uploadResume,
  getProfile,
  EditProfile,
  downloadResume,
  saveGuestProfile,
  completeGuestProfile,
};