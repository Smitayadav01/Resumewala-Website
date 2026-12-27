import mongoose from "mongoose";

const ProfileSchema = new mongoose.Schema(
  {
    /**
     * NULL for a guest upload — someone who uploaded a resume without
     * logging in. It is filled in later, if they ever sign up, by
     * linkGuestProfilesToUser() in utils/guestProfile.js.
     *
     * Deliberately NOT unique: the original schema had no unique index here
     * and the controllers rely on findOneAndUpdate({ userId }, …, { upsert })
     * to keep one profile per user. Adding a unique constraint now could
     * fail against existing data for no real gain.
     */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: false,
      default: null,
      index: true,
    },

    /* ---------------- GUEST TRACKING ---------------- */

    /** "guest" until the person signs in and the row is claimed. */
    source: {
      type: String,
      enum: ["guest", "registered"],
      default: "registered",
      index: true,
    },

    /**
     * Normalised contact keys — lower-cased email and the last 10 digits of
     * the mobile. These are the only way to recognise that a guest upload
     * and a new signup are the same person. Written by utils/guestProfile.js.
     */
    matchEmail: { type: String, default: "", index: true },
    matchMobile: { type: String, default: "", index: true },

    /**
     * Set when this row has been absorbed into another profile. Rows with a
     * value here are hidden from the admin candidate list so the same person
     * isn't shown twice — but the document and its Cloudinary file are kept,
     * so nothing is ever lost.
     */
    mergedInto: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Profile",
      default: null,
      index: true,
    },

    /** When a guest row was attached to a real account. */
    claimedAt: { type: Date, default: null },

    /* ---------------- PERSONAL INFO ---------------- */
    personal: {
      /**
       * No longer `required`.
       *
       * Profile.create() runs validators, so a scanned or badly formatted
       * resume that the AI can't pull a name or email out of would throw —
       * and the candidate would be silently dropped, which is the whole bug
       * we're fixing. We'd rather store the row and flag it: the admin panel
       * already marks these "Incomplete profile" so they can be chased up.
       */
      fullName: { type: String, default: "" },
      email: { type: String, default: "" },

      // AI-extracted phone number from the resume, when found
      mobile: String,

      gender: String,
      dob: String,
      age: String,

      // Not required — AI cannot reliably infer these from resume text
      city: String,
      currentStatus: String,
      highestQualification: String,

      totalExperience: String,
      currentJobTitle: String,
      companyName: String,
      industry: String,
      designation: String,
      currentCTC: String,
      location: String,
      preferredLocation: String,
      employmentType: String,
      workMode: String,
      college: String,
      yearOfPassing: String,
    },

    /* ---------------- RESUME ---------------- */
    resume: {
      url: String,
      publicId: String,
      fileName: String,
      mimeType: String,
      uploadedAt: Date,
    },

    /* ---------------- EXPERIENCE ---------------- */
    experience: [
      {
        company: String,
        position: String,
        employmentType: String,
        location: String,
        startDate: String,
        endDate: String,
        currentlyWorking: Boolean,
        noticePeriod: String,
        skillsUsed: [String],
        description: String,
      },
    ],

    /* ---------------- EDUCATION ---------------- */
    education: [
      {
        institution: String,
        university: String,
        degree: String,
        fieldOfStudy: String,
        educationType: String,
        startDate: String,
        endDate: String,
        grade: String,
      },
    ],

    /* ---------------- SKILLS ---------------- */
    skills: [String],

    /* ---------------- SETTINGS ---------------- */
    profileVisible: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

/* ---------------- INDEXES ----------------
   The admin list and the guest-linking lookup both filter on mergedInto,
   so pair it with the field each query leads on.
------------------------------------------ */
ProfileSchema.index({ userId: 1, mergedInto: 1 });
ProfileSchema.index({ matchEmail: 1, mergedInto: 1 });
ProfileSchema.index({ matchMobile: 1, mergedInto: 1 });
ProfileSchema.index({ mergedInto: 1, createdAt: -1 });

const ProfileModel = mongoose.model("Profile", ProfileSchema);

export default ProfileModel;