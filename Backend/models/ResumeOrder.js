/**
 * Backend/models/ResumeOrder.js
 *
 * One document per resume-writing order.
 *
 * ACCOUNTING RULE (important):
 *   An order counts toward Paid Orders / Revenue ONLY when
 *   paymentStatus === "paid". Every order starts as "created" and moves to
 *   "pending" the moment Razorpay checkout opens, then to "paid" or "failed".
 *   Nothing except "paid" is ever summed into revenue.
 *
 * IDEMPOTENCY:
 *   razorpayPaymentId carries a unique sparse index, so the same Razorpay
 *   payment can never be written onto two different orders — a duplicate
 *   callback or webhook is rejected by the database itself.
 */

import mongoose from "mongoose";

const resumeOrderSchema = new mongoose.Schema(
  {
    /* ── Everything the user typed into the form ─────────────────── */
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    mobile: { type: String, required: true, trim: true },
    targetRole: { type: String, trim: true, default: "" },
    experience: { type: String, trim: true, default: "" },
    package: { type: String, default: "professional" },
    message: { type: String, default: "" },

    /**
     * Full structured payload from the resume builder form:
     * { personal, experience[], education[], skills[], projects[],
     *   certifications[], languages[], articles[], awards[],
     *   volunteering[], hobbies[] }
     * Stored verbatim — nothing the user entered is dropped.
     */
    resumeData: { type: mongoose.Schema.Types.Mixed, default: {} },

    /* ── Uploaded resume (Cloudinary raw asset) ──────────────────── */
    resumeUrl: { type: String, default: "" },
    resumePublicId: { type: String, default: "" },
    resumeFileName: { type: String, default: "" },
    // Legacy: pre-Cloudinary orders stored a local disk path here.
    resumeFile: { type: String, default: "" },

    /* ── Payment ─────────────────────────────────────────────────── */
    // Stored in rupees (99), matching what the route writes.
    amount: { type: Number, required: true, min: 0 },

    razorpayOrderId: { type: String, default: "", index: true },

    // Unique + sparse: only set once a payment actually succeeds, and the
    // same payment id can never land on a second order.
    razorpayPaymentId: {
      type: String,
      default: undefined,
      unique: true,
      sparse: true,
    },
    razorpaySignature: { type: String, default: "" },

    paymentStatus: {
      type: String,
      enum: ["created", "pending", "paid", "failed", "cancelled"],
      default: "created",
      index: true,
    },

    // Set exactly once, at the moment payment is first verified.
    paidAt: { type: Date, default: null },

    // Audit trail of every verification/webhook attempt, so you can see
    // duplicates and failures without them affecting any total.
    paymentAttempts: [
      {
        at: { type: Date, default: Date.now },
        source: { type: String, default: "verify" }, // "verify" | "webhook"
        razorpayPaymentId: String,
        outcome: String, // "success" | "signature_mismatch" | "duplicate" | "error"
        note: String,
      },
    ],

    /* ── Fulfilment tracking (admin panel) ───────────────────────── */
    status: {
      type: String,
      enum: ["new", "contacted", "in_progress", "delivered", "cancelled"],
      default: "new",
      index: true,
    },
    adminNotes: { type: String, default: "" },
  },
  { timestamps: true }
);

/* Fast dashboard queries: "all paid orders, newest first". */
resumeOrderSchema.index({ paymentStatus: 1, createdAt: -1 });

/** Only paid orders are real revenue. Used by the stats endpoint. */
resumeOrderSchema.statics.getPaidStats = async function () {
  const [paid] = await this.aggregate([
    { $match: { paymentStatus: "paid" } },
    { $group: { _id: null, paidOrders: { $sum: 1 }, revenue: { $sum: "$amount" } } },
  ]);

  const byStatus = await this.aggregate([
    { $group: { _id: "$paymentStatus", count: { $sum: 1 } } },
  ]);

  const counts = byStatus.reduce((acc, row) => {
    acc[row._id || "created"] = row.count;
    return acc;
  }, {});

  return {
    paidOrders: paid?.paidOrders || 0,
    revenue: paid?.revenue || 0, // rupees, paid orders only
    totalSubmissions: Object.values(counts).reduce((a, b) => a + b, 0),
    breakdown: {
      created: counts.created || 0,
      pending: counts.pending || 0,
      paid: counts.paid || 0,
      failed: counts.failed || 0,
      cancelled: counts.cancelled || 0,
    },
  };
};

export default mongoose.model("ResumeOrder", resumeOrderSchema);