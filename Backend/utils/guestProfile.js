/**
 * Backend/utils/guestProfile.js
 *
 * Shared helpers for guest (not-logged-in) resume uploads.
 *
 * THE MODEL
 * ─────────
 * Guest uploads and registered candidates live in the SAME `Profile`
 * collection. A guest row is simply a Profile with:
 *     userId : null            (nobody owns it yet)
 *     source : "guest"
 * and the normalised contact fields `matchEmail` / `matchMobile`, which are
 * the only thing we can later use to recognise the same person.
 *
 * Keeping one collection means the admin panel's existing `Profile.find()`
 * already sees guests, and "linking on signup" is a field update rather than
 * a copy — so no duplicate candidate ever appears.
 *
 * NO DATA LOSS
 * ────────────
 * Nothing here deletes a Profile. When a guest row is absorbed into an
 * account that already had a profile, the guest row is kept but stamped with
 * `mergedInto`, and the admin query filters those out. The row (and its
 * Cloudinary file) stays recoverable.
 */

import Profile from "../models/Profile.js";

/* ── normalisers ─────────────────────────────────────────────────── */

/** Lower-cased, trimmed email, or "" when there isn't a usable one. */
export const normalizeEmail = (value) => {
  if (!value || typeof value !== "string") return "";
  const trimmed = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : "";
};

/**
 * Last 10 digits of an Indian mobile number, or "".
 * Handles "+91 98765 43210", "098765-43210", 9876543210 (Number), etc.
 */
export const normalizeMobile = (value) => {
  if (value === null || value === undefined) return "";
  const digits = String(value).replace(/\D/g, "");
  if (digits.length < 10) return "";
  const last10 = digits.slice(-10);
  return /^[6-9]\d{9}$/.test(last10) ? last10 : "";
};

/**
 * The AI parser isn't consistent about what it calls the phone field, and
 * different resumes put it in different places. Try every spelling we've seen.
 */
export const pickMobile = (personal = {}) => {
  const candidates = [
    personal.mobile,
    personal.phone,
    personal.mobileNumber,
    personal.mobileNumbers,
    personal.phoneNumber,
    personal.contact,
    personal.contactNumber,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const normalized = normalizeMobile(entry);
        if (normalized) return normalized;
      }
      continue;
    }
    const normalized = normalizeMobile(candidate);
    if (normalized) return normalized;
  }
  return "";
};

/* ── merge planning (pure — unit tested) ─────────────────────────── */

/**
 * Decides what should happen when `user` signs in and we've found some
 * unclaimed guest rows that look like them.
 *
 * Pure on purpose: no database, no Cloudinary, so the rules can be tested
 * directly.
 *
 * @param {object|null} ownProfile  the user's existing Profile, if any
 * @param {object[]} guestRows      unclaimed guest Profiles, NEWEST FIRST
 * @returns {{
 *   claimId: string|null,            // guest row to promote into their profile
 *   mergeIntoId: string|null,        // existing profile that absorbs the rest
 *   archiveIds: string[],            // guest rows to stamp mergedInto
 *   patch: object                    // fields to set on the surviving profile
 * }}
 */
export function planGuestLink(ownProfile, guestRows) {
  const rows = (guestRows || []).filter(Boolean);
  if (rows.length === 0) {
    return { claimId: null, mergeIntoId: null, archiveIds: [], patch: {} };
  }

  const newest = rows[0];
  const rest = rows.slice(1).map((r) => String(r._id));

  // ── Case A: no profile yet → the newest guest row BECOMES their profile.
  if (!ownProfile) {
    return {
      claimId: String(newest._id),
      mergeIntoId: null,
      archiveIds: rest,
      patch: {},
    };
  }

  // ── Case B: they already have a profile. It is authoritative — we only
  // fill genuine gaps, never overwrite what's already there.
  const patch = {};

  const hasResume = !!ownProfile?.resume?.url;
  if (!hasResume && newest?.resume?.url) {
    patch.resume = newest.resume;
  }

  const ownSkills = Array.isArray(ownProfile.skills) ? ownProfile.skills : [];
  const guestSkills = Array.isArray(newest.skills) ? newest.skills : [];
  if (guestSkills.length) {
    const seen = new Set(ownSkills.map((s) => String(s).toLowerCase().trim()));
    const additions = guestSkills.filter((s) => {
      const key = String(s).toLowerCase().trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (additions.length) patch.skills = [...ownSkills, ...additions];
  }

  if (!ownProfile.experience?.length && newest.experience?.length) {
    patch.experience = newest.experience;
  }
  if (!ownProfile.education?.length && newest.education?.length) {
    patch.education = newest.education;
  }

  return {
    claimId: null,
    mergeIntoId: String(ownProfile._id),
    archiveIds: rows.map((r) => String(r._id)),
    patch,
  };
}

/* ── the database side ───────────────────────────────────────────── */

/**
 * Attaches any resume this person uploaded before they had an account.
 *
 * Safe to call on every login — when there's nothing to link it costs one
 * indexed query and returns immediately. Never throws: a failure here must
 * not block someone from signing in.
 *
 * @returns {Promise<{linked: number, merged: number}>}
 */
export async function linkGuestProfilesToUser(user) {
  try {
    if (!user?._id) return { linked: 0, merged: 0 };

    const email = normalizeEmail(user.email);
    const mobile = normalizeMobile(user.mobileNumber);
    if (!email && !mobile) return { linked: 0, merged: 0 };

    const or = [];
    if (email) or.push({ matchEmail: email });
    if (mobile) or.push({ matchMobile: mobile });

    const guestRows = await Profile.find({
      userId: null,
      mergedInto: null,
      $or: or,
    }).sort({ updatedAt: -1, createdAt: -1 });

    if (!guestRows.length) return { linked: 0, merged: 0 };

    const ownProfile = await Profile.findOne({ userId: user._id });
    const plan = planGuestLink(ownProfile, guestRows);

    // A — promote a guest row into this user's profile
    if (plan.claimId) {
      await Profile.updateOne(
        { _id: plan.claimId, userId: null }, // guard: still unclaimed
        {
          $set: {
            userId: user._id,
            source: "registered",
            claimedAt: new Date(),
            ...(user.fullName ? { "personal.fullName": user.fullName } : {}),
            ...(user.email ? { "personal.email": user.email } : {}),
          },
        }
      );
    }

    // B — fill gaps in the profile they already had
    if (plan.mergeIntoId && Object.keys(plan.patch).length) {
      await Profile.updateOne({ _id: plan.mergeIntoId }, { $set: plan.patch });
    }

    // Stamp the leftovers so they stop showing as separate candidates.
    // Nothing is deleted — the rows and their Cloudinary files survive.
    if (plan.archiveIds.length) {
      const survivor = plan.claimId || plan.mergeIntoId;
      await Profile.updateMany(
        { _id: { $in: plan.archiveIds }, userId: null },
        {
          $set: {
            userId: user._id,
            mergedInto: survivor,
            claimedAt: new Date(),
          },
        }
      );
    }

    return {
      linked: plan.claimId ? 1 : 0,
      merged: plan.archiveIds.length + (plan.mergeIntoId ? 1 : 0),
    };
  } catch (error) {
    console.error("linkGuestProfilesToUser failed (non-fatal):", error);
    return { linked: 0, merged: 0 };
  }
}