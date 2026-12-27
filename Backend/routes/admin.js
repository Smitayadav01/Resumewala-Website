import { Router } from "express";
import {
  getAllProfiles,
  getAllUsers,
  getUserStats,
  getProfile,
  EditProfile,
  deleteProfile,
} from "../controllers/adminController.js";
import authMiddleware from "../middlewares/authMiddleware.js";
import roleMiddleware from "../middlewares/roleMiddleware.js";
import { downloadResume } from "../controllers/adminController.js";

const router = Router();

router.get("/profiles", authMiddleware, roleMiddleware(["admin"]), getAllProfiles);

// Total registered accounts for the dashboard card.
router.get("/user-stats", authMiddleware, roleMiddleware(["admin"]), getUserStats);

// The user accounts themselves, for the Users tab.
router.get("/users", authMiddleware, roleMiddleware(["admin"]), getAllUsers);

router.get("/profile/:id", authMiddleware, roleMiddleware(["admin"]), getProfile);

router.put("/profile/:id", authMiddleware, roleMiddleware(["admin"]), EditProfile);

router.delete("/profile/:id", authMiddleware, roleMiddleware(["admin"]), deleteProfile);

/**
 * SECURITY FIX: roleMiddleware(["admin"]) added.
 *
 * This route previously ran with authMiddleware alone, so ANY signed-in
 * user could download ANY candidate's resume just by putting a profile id
 * in the URL — names, phone numbers, addresses and employment history.
 * Profile ids are visible in admin API responses and are sequential-ish
 * ObjectIds, so they are not hard to come by.
 *
 * Every other route on this router is admin-only; this one looks like an
 * oversight. The admin panel calls it as an admin, so nothing in the UI
 * changes. If some other part of the app relies on a non-admin being able
 * to hit this, that caller needs its own scoped route rather than this one.
 */
router.get(
  "/download-resume/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  downloadResume
);

export default router;


// import { Router } from "express";
// import { getAllProfiles, getProfile, EditProfile, deleteProfile } from "../controllers/adminController.js";
// import authMiddleware from "../middlewares/authMiddleware.js";
// import roleMiddleware from "../middlewares/roleMiddleware.js";
// import { downloadResume } from "../controllers/adminController.js";

// const router = Router();

// router.get("/profiles", authMiddleware, roleMiddleware(["admin"]), getAllProfiles);

// router.get("/profile/:id", authMiddleware, roleMiddleware(["admin"]), getProfile);

// router.put("/profile/:id", authMiddleware, roleMiddleware(["admin"]), EditProfile);

// router.delete("/profile/:id", authMiddleware, roleMiddleware(["admin"]), deleteProfile);

// router.get("/download-resume/:id", authMiddleware, downloadResume);


// export default router;