// import Profile from "../models/Profile.js";
// import mongoose from "mongoose";
// import axios from "axios";

// const getAllProfiles = async (req, res) => {
//     try {
//         const profiles = await Profile.find();
//         res.status(200).json({ success: true, profiles });
//     } catch (error) {
//         console.error("Get all profiles error:", error);
//         res.status(500).json({ message: "Failed to retrieve profiles" });
//     }
// };

// const getProfile = async (req, res) => {
//     try {
//         const userId = req.params.id;
//         if (!userId) {
//             return res.status(400).json({ message: "User ID is required" });
//         }
//         const profile = await Profile.findOne({ userId });
//         if (!profile) {
//             return res.status(404).json({ message: "Profile not found" });
//         }
//         res.status(200).json({ success: true, profile });
//     } catch (error) {
//         console.error("Get profile error:", error);
//         res.status(500).json({ message: "Failed to retrieve profile" });
//     }
// };

// const EditProfile = async (req, res) => {
//     try {
//         const userId = req.params.id;
//         if (!userId) {
//             return res.status(400).json({ message: "User ID is required" });
//         }
//         const existingProfile = await Profile.findOne({ userId });
//         if (!existingProfile) {
//             return res.status(404).json({ message: "Profile not found" });
//         }
//         const profile = await Profile.findOneAndUpdate(
//             { userId },
//             { $set: req.body },
//             { new: true }
//         );
//         res.status(200).json({ success: true, profile });
//     } catch (error) {
//         console.error("Edit profile error:", error);
//         res.status(500).json({ message: "Failed to update profile" });
//     }
// };

// const deleteProfile = async (req, res) => {
//     try {
//         const userId = req.params.id;
//         if (!userId) {
//             return res.status(400).json({ message: "User ID is required" });
//         }
//         const existingProfile = await Profile.findOne({ userId });
//         if (!existingProfile) {
//             return res.status(404).json({ message: "Profile not found" });
//         }
//         const profile = await Profile.findOneAndDelete({ userId });
//         res.status(200).json({ success: true, profile });
//     } catch (error) {
//         console.error("Delete profile error:", error);
//         res.status(500).json({ message: "Failed to delete profile" });
//     }
// };

// const downloadResume = async (req, res) => {
//     try {
//         const userId = req.params.id;

//         if (!mongoose.Types.ObjectId.isValid(userId)) {
//             return res.status(400).json({ message: "Invalid User ID" });
//         }

//         const profile = await Profile.findOne({ userId });

//         if (!profile?.resume?.url) {
//             return res.status(404).json({ message: "Resume not found" });
//         }

//         const { url, fileName } = profile.resume;

//         const response = await axios.get(url, {
//             responseType: "arraybuffer",
//         });

//         const safeFileName = encodeURIComponent(fileName);

//         // 🔥 FIX 1 (VERY IMPORTANT)
//         res.setHeader("Content-Type", "application/octet-stream");

//         // 🔥 FIX 2 (safe filename)
//         res.setHeader(
//             "Content-Disposition",
//             `attachment; filename*=UTF-8''${safeFileName}`
//         );

//         res.send(Buffer.from(response.data));

//     } catch (error) {
//         console.error("Resume download error:", error);
//         res.status(500).json({ message: "Failed to download resume" });
//     }
// };

// export { getAllProfiles, getProfile, EditProfile, deleteProfile, downloadResume };




import Profile from "../models/Profile.js";
import User from "../models/User.js";
import mongoose from "mongoose";
import axios from "axios";
import cloudinary from "../config/cloudinary.js";

/* =========================
   GET USER STATS
   Total registered user accounts, for the admin dashboard.

   This is NOT the same as the Candidates count. A Candidate is a Profile
   (someone who uploaded a resume); a User is a registered account. Plenty
   of people sign up without ever uploading, and since the guest-upload
   change there are now Profiles with no User at all — so the two numbers
   are genuinely different and both worth showing.
========================= */
const getUserStats = async (req, res) => {
  try {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [total, verified, newThisWeek, admins] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ isVerified: true }),
      User.countDocuments({ createdAt: { $gte: weekAgo } }),
      User.countDocuments({ role: "admin" }),
    ]);

    res.status(200).json({
      success: true,
      total,
      verified,
      unverified: total - verified,
      newThisWeek,
      admins,
    });
  } catch (error) {
    console.error("Get user stats error:", error);
    res.status(500).json({ message: "Failed to retrieve user stats" });
  }
};

/* =========================
   GET ALL USERS
   The registered accounts themselves, for the admin Users tab.

   Distinct from /profiles: that lists Profiles (people who uploaded a
   resume, guests included). This lists User accounts — including the
   people who signed up and never uploaded anything, who until now were
   invisible in the admin panel.

   ?search=   name / email / mobile
   ?status=   verified | unverified
   ?page= &limit=
========================= */
const getAllUsers = async (req, res) => {
  try {
    const { search, status, page = 1, limit = 50 } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    const query = {};
    if (status === "verified") query.isVerified = true;
    if (status === "unverified") query.isVerified = { $ne: true };

    if (search) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      query.$or = [{ fullName: rx }, { email: rx }];

      // mobileNumber is a Number in the schema, so a regex won't match it.
      // Only add it when the search term is actually numeric.
      const digits = String(search).replace(/\D/g, "");
      if (digits.length >= 4) query.$or.push({ mobileNumber: Number(digits) });
    }

    // Explicit allow-list. Never return password, refreshTokenHash, OTPs or
    // reset tokens — a leak there is an account-takeover, not just a privacy
    // problem.
    const SAFE_FIELDS = "fullName email mobileNumber role isVerified createdAt updatedAt";

    const [total, users] = await Promise.all([
      User.countDocuments(query),
      User.find(query)
        .select(SAFE_FIELDS)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * perPage)
        .limit(perPage)
        .lean(),
    ]);

    /**
     * Join the Profile for each user. It carries two things the User model
     * doesn't: whether they've actually uploaded a resume, and where they
     * are. There is no location field on User at all — it only exists on
     * Profile.personal — so a user who never completed a profile will have
     * no location, which is correct rather than missing data.
     */
    const ids = users.map((u) => u._id);
    const profiles = await Profile.find({ userId: { $in: ids }, mergedInto: null })
      .select("userId resume.url personal.city personal.location personal.preferredLocation")
      .lean();

    const profileByUser = new Map(profiles.map((p) => [String(p.userId), p]));

    const shaped = users.map((u) => {
      const profile = profileByUser.get(String(u._id));
      const personal = profile?.personal || {};

      return {
        ...u,
        mobileNumber: u.mobileNumber ? String(u.mobileNumber) : "",
        location:
          personal.city || personal.location || personal.preferredLocation || "",
        hasProfile: !!profile,
        hasResume: !!profile?.resume?.url,
      };
    });

    res.status(200).json({
      success: true,
      users: shaped,
      total,
      page: pageNum,
      pages: Math.ceil(total / perPage),
    });
  } catch (error) {
    console.error("Get all users error:", error);
    res.status(500).json({ message: "Failed to retrieve users" });
  }
};

/* =========================
   GET ALL PROFILES
   Returns guest AND registered candidates.

   Guests are Profiles with userId: null and source: "guest" — they land here
   the moment someone uploads a resume without logging in.

   Rows stamped `mergedInto` are hidden: those are guest uploads that have
   since been absorbed into a real account, so showing them would duplicate
   the candidate. The documents still exist and nothing is deleted.

   ?source=guest | registered   filter
   ?search=                     name / email / mobile / skill
========================= */
const getAllProfiles = async (req, res) => {
  try {
    const { source, search } = req.query;

    const query = { mergedInto: null };
    if (source === "guest") query.userId = null;
    if (source === "registered") query.userId = { $ne: null };

    if (search) {
      const rx = new RegExp(String(search).trim(), "i");
      query.$or = [
        { "personal.fullName": rx },
        { "personal.email": rx },
        { matchEmail: rx },
        { matchMobile: rx },
        { skills: rx },
      ];
    }

    const profiles = await Profile.find(query)
      .populate("userId", "fullName email mobileNumber")
      .sort({ createdAt: -1 })
      .lean();

    // Flatten into exactly what the admin table needs. The mobile number has
    // historically been missing because it lives on User, not Profile — so we
    // fall back through every place it could be.
    const shaped = profiles.map((p) => {
      const user = p.userId && typeof p.userId === "object" ? p.userId : null;

      const fullName = p.personal?.fullName || user?.fullName || "";
      const email = p.personal?.email || user?.email || p.matchEmail || "";
      const mobile =
        p.personal?.mobile ||
        p.personal?.mobileNumbers ||
        p.matchMobile ||
        (user?.mobileNumber ? String(user.mobileNumber) : "") ||
        "";

      return {
        ...p,
        userId: user?._id || p.userId || null,
        isGuest: !p.userId,
        source: p.source || (p.userId ? "registered" : "guest"),
        personal: { ...(p.personal || {}), fullName, email, mobile },
        mobile,
        hasResume: !!p.resume?.url,
        resumeFileName: p.resume?.fileName || "",
        resumeUploadedAt: p.resume?.uploadedAt || null,
        isIncomplete: !fullName || !email,
      };
    });

    const stats = {
      total: shaped.length,
      guests: shaped.filter((p) => p.isGuest).length,
      registered: shaped.filter((p) => !p.isGuest).length,
      withResume: shaped.filter((p) => p.hasResume).length,
      incomplete: shaped.filter((p) => p.isIncomplete).length,
    };

    res.status(200).json({ success: true, profiles: shaped, stats });
  } catch (error) {
    console.error("Get all profiles error:", error);
    res.status(500).json({ message: "Failed to retrieve profiles" });
  }
};

/* =========================
   GET SINGLE PROFILE (by _id)
========================= */
const getProfile = async (req, res) => {
  try {
    const id = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid Profile ID" });
    }

    const profile = await Profile.findById(id);

    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }

    res.status(200).json({ success: true, profile });

  } catch (error) {
    console.error("Get profile error:", error);
    res.status(500).json({ message: "Failed to retrieve profile" });
  }
};

/* =========================
   UPDATE PROFILE (by _id)
========================= */
const EditProfile = async (req, res) => {
  try {
    const id = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid Profile ID" });
    }

    const profile = await Profile.findByIdAndUpdate(
      id,
      { $set: req.body },
      { new: true }
    );

    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }

    res.status(200).json({ success: true, profile });

  } catch (error) {
    console.error("Edit profile error:", error);
    res.status(500).json({ message: "Failed to update profile" });
  }
};

/* =========================
   DELETE PROFILE (by _id)
========================= */
const deleteProfile = async (req, res) => {
  try {
    const id = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid Profile ID" });
    }

    const profile = await Profile.findByIdAndDelete(id);

    if (!profile) {
      return res.status(404).json({ message: "Profile not found" });
    }

    res.status(200).json({
      success: true,
      message: "Candidate deleted successfully",
    });

  } catch (error) {
    console.error("Delete profile error:", error);
    res.status(500).json({ message: "Failed to delete profile" });
  }
};

/* =========================
   DOWNLOAD / PREVIEW RESUME
========================= */
const downloadResume = async (req, res) => {
  try {
    const id = req.params.id;

    // 🔹 Validate ID
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: "Invalid Profile ID" });
    }

    // 🔹 Fetch profile
    const profile = await Profile.findById(id);

    if (!profile || !profile.resume || !profile.resume.url) {
      return res.status(404).json({ message: "Resume not found" });
    }

    const { url, publicId, fileName } = profile.resume;

    /**
     * Cloudinary raw assets are unreliable to fetch by their stored
     * secure_url alone — depending on account delivery settings and how the
     * public_id was formed (ours strips the extension), a plain GET can come
     * back 404 or 401. This is the same problem resumeOrderRoute.js solved
     * with a signed URL.
     *
     * So: try the candidates in order of reliability and use the first that
     * actually responds, instead of trusting one URL shape.
     */
    const candidates = [];

    if (publicId) {
      // Signed, generated with our own credentials — bypasses public
      // delivery restrictions entirely. Most reliable.
      candidates.push(
        cloudinary.url(publicId, {
          resource_type: "raw",
          type: "upload",
          sign_url: true,
          secure: true,
        })
      );
    }

    if (url) {
      candidates.push(url);
      // Raw public_ids normally carry their extension; ours drops it, so an
      // asset stored WITH the extension needs it added back.
      if (!/\.[a-z0-9]{2,5}$/i.test(url)) candidates.push(`${url}.pdf`);
      // Older uploads landed under /image/upload/ instead of /raw/upload/.
      if (url.includes("/image/upload/")) {
        candidates.push(url.replace("/image/upload/", "/raw/upload/"));
      } else if (url.includes("/raw/upload/")) {
        candidates.push(url.replace("/raw/upload/", "/image/upload/"));
      }
    }

    let response = null;
    let lastError = null;

    for (const candidate of candidates) {
      try {
        response = await axios.get(candidate, { responseType: "arraybuffer" });
        console.log("📥 Resume fetched from:", candidate);
        break;
      } catch (err) {
        lastError = err;
        console.warn(
          `   ↳ ${err.response?.status || err.code} for ${candidate}`
        );
      }
    }

    if (!response) throw lastError || new Error("No Cloudinary URL responded");

    // 🔹 Safe filename
    const safeFileName = encodeURIComponent(fileName || "resume.pdf");

    // 🔹 Headers for browser preview
    res.setHeader("Content-Type", "application/pdf");

    // 👉 Change to "attachment" if you want force download
    res.setHeader(
      "Content-Disposition",
      `inline; filename*=UTF-8''${safeFileName}`
    );

    // 🔹 Send file
    return res.send(Buffer.from(response.data));

  } catch (error) {
    console.error("❌ Resume download error:", error.message);

    // 🔴 Better error handling
    if (error.response?.status === 401) {
      return res.status(401).json({
        message: "File is not public or URL is incorrect",
      });
    }

    if (error.response?.status === 404) {
      return res.status(404).json({
        message: "File not found on Cloudinary",
      });
    }

    return res.status(500).json({
      message: "Failed to fetch resume",
    });
  }
};




export {
  getAllProfiles,
  getAllUsers,
  getUserStats,
  getProfile,
  EditProfile,
  deleteProfile,
  downloadResume,
};