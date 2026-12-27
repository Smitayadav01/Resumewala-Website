/**
 * Backend/routes/resumeOrder.js
 *
 * Mount in server.js:  app.use("/api/resume", resumeOrderRoutes);
 *
 * PAYMENT ACCOUNTING RULE
 * ───────────────────────
 * An order counts toward Paid Orders / Revenue ONLY when its paymentStatus
 * becomes "paid", which happens in exactly one place: the atomic conditional
 * update inside markOrderPaid(). Form submissions, opened-but-abandoned
 * checkouts, failed signatures and cancellations never reach that state, so
 * they can never appear in any total.
 *
 * DUPLICATE CALLBACKS
 * ───────────────────
 * markOrderPaid() updates with the filter { paymentStatus: { $ne: "paid" } }.
 * MongoDB applies that filter atomically, so if two callbacks (or a callback
 * and a webhook) arrive at the same instant, exactly one wins. The loser gets
 * null back, logs a "duplicate" attempt, sends no email, and changes no total.
 * razorpayPaymentId also carries a unique index as a second line of defence.
 */

import express from "express";
import multer from "multer";
import crypto from "crypto";
import Razorpay from "razorpay";
import ResumeOrder from "../models/ResumeOrder.js";
import { sendEmail } from "../utils/sendEmail.js";
import cloudinary from "../config/cloudinary.js";
import authMiddleware from "../middlewares/authMiddleware.js";
import roleMiddleware from "../middlewares/roleMiddleware.js";
import axios from "axios";

const router = express.Router();

/**
 * Admin-only guard, applied per route below.
 *
 * These endpoints were previously wide open: anyone who knew the URL could
 * list every paying customer with their name, email, mobile and target
 * role, download their uploaded resume, read their full structured resume
 * data, and change an order's status. The earlier version of this file
 * carried a comment saying "protect with admin middleware where this router
 * is mounted" — but it is mounted with a plain app.use(), so nothing was
 * protecting it. Attaching the guard to the routes themselves removes any
 * dependence on how the router gets mounted.
 */
const adminOnly = [authMiddleware, roleMiddleware(["admin"])];

/**
 * Small in-memory rate limiter for the PUBLIC endpoints.
 *
 * POST /order is open by necessity — buyers aren't logged in. But each call
 * uploads to Cloudinary and creates a Razorpay order, so an unthrottled
 * endpoint is a way to burn your storage quota and fill the database with
 * junk orders. No dependency needed; the window is small and memory use is
 * bounded by the cleanup below.
 *
 * Note: this is per-process. If you run multiple instances behind a load
 * balancer, move to a shared store (Redis) or your platform's rate limiting.
 */
const rateBuckets = new Map();

function rateLimit({ windowMs, max, message }) {
  return (req, res, next) => {
    const key =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      "unknown";

    const now = Date.now();
    const bucket = rateBuckets.get(key);

    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    bucket.count += 1;
    if (bucket.count > max) {
      return res.status(429).json({
        success: false,
        message: message || "Too many requests. Please try again shortly.",
      });
    }
    next();
  };
}

// Drop expired buckets every 10 minutes so the map can't grow without bound.
const rateCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now > bucket.resetAt) rateBuckets.delete(key);
  }
}, 10 * 60 * 1000);
rateCleanup.unref?.();

/* ══════════════════════════════════════════════════════════════════
   CONFIG
══════════════════════════════════════════════════════════════════ */

const RESUME_PRICE_INR = 99;
const RESUME_PRICE_PAISE = RESUME_PRICE_INR * 100;

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const PACKAGE_LABELS = {
  basic: `Basic – ₹${RESUME_PRICE_INR}`,
  professional: `Fresher / Early-Career Resume – ₹${RESUME_PRICE_INR}`,
  linkedin: `LinkedIn Optimisation – ₹${RESUME_PRICE_INR}`,
};

// Where the admin "open resume" link should point. Falls back to the API host.
const BACKEND_URL = process.env.BACKEND_URL || process.env.API_URL || "";

/* ══════════════════════════════════════════════════════════════════
   FILE UPLOAD — memory storage → Cloudinary (disk is ephemeral on host)
══════════════════════════════════════════════════════════════════ */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ];
    const allowedExt = [".pdf", ".doc", ".docx"];
    const hasType = allowed.includes(file.mimetype);
    const hasExt = allowedExt.some((e) => file.originalname.toLowerCase().endsWith(e));
    if (hasType || hasExt) cb(null, true);
    else cb(new Error("Only PDF, DOC, DOCX allowed"));
  },
});

const uploadResumeOrderFileToCloudinary = (buffer, filename) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: "raw",
        folder: "resume-orders",
        public_id: `${Date.now()}_${filename.replace(/\.[^/.]+$/, "")}`,
        use_filename: true,
      },
      (error, result) => (error ? reject(error) : resolve(result))
    );
    stream.end(buffer);
  });

/* ══════════════════════════════════════════════════════════════════
   HELPERS
══════════════════════════════════════════════════════════════════ */

/** Parse the structured builder payload sent as a JSON string in FormData. */
const parseResumeData = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

/* ══════════════════════════════════════════════════════════════════
   RECEIPT TOKENS — secure the /resume-services/thank-you page
   ──────────────────────────────────────────────────────────────────
   The thank-you page must not be reachable just by typing the URL, and
   must not be reachable by guessing someone else's order id.

   So: when (and only when) a payment is verified, the server issues a
   short-lived HMAC-signed token bound to that order. The thank-you page
   exchanges the token for the order summary. Without the server's secret
   a token cannot be forged, and it stops working after RECEIPT_TTL_MS.
══════════════════════════════════════════════════════════════════ */

const RECEIPT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const receiptSecret = () =>
  process.env.RECEIPT_SECRET ||
  process.env.JWT_SECRET ||
  process.env.RAZORPAY_KEY_SECRET ||
  "";

const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fromB64url = (str) =>
  Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

/** Issues a signed, expiring receipt token for one paid order. */
function signReceiptToken(orderId) {
  const secret = receiptSecret();
  if (!secret) {
    console.error("RECEIPT_SECRET / JWT_SECRET is not set — cannot issue receipt tokens.");
    return "";
  }
  const body = b64url(JSON.stringify({ oid: String(orderId), exp: Date.now() + RECEIPT_TTL_MS }));
  const sig = b64url(crypto.createHmac("sha256", secret).update(body).digest());
  return `${body}.${sig}`;
}

/** @returns {string|null} the orderId, or null if the token is invalid/expired. */
function verifyReceiptToken(token) {
  const secret = receiptSecret();
  if (!secret || typeof token !== "string" || !token.includes(".")) return null;

  const [body, sig] = token.split(".");
  if (!body || !sig) return null;

  const expected = b64url(crypto.createHmac("sha256", secret).update(body).digest());

  // Constant-time compare so the signature can't be brute-forced byte by byte.
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(fromB64url(body));
    if (!payload?.oid || typeof payload.exp !== "number") return null;
    if (Date.now() > payload.exp) return null;
    return payload.oid;
  } catch {
    return null;
  }
}

/** Escape user-supplied text before putting it into an HTML email. */
const esc = (value) => {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
};

const row = (label, value) => `
  <tr>
    <td style="padding:8px;background:#f3f4f6;font-weight:bold;width:35%;vertical-align:top">${esc(label)}</td>
    <td style="padding:8px;vertical-align:top">${value || "—"}</td>
  </tr>`;

const list = (items) =>
  Array.isArray(items) && items.length
    ? `<ul style="margin:0;padding-left:18px">${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`
    : "";

/** Renders the whole structured resume payload into the admin email. */
function renderResumeData(data = {}) {
  if (!data || typeof data !== "object" || !Object.keys(data).length) {
    return `<p style="color:#6b7280">No structured resume details submitted.</p>`;
  }

  const blocks = [];
  const p = data.personal || {};

  const personalRows = [
    ["Name", p.name],
    ["Phone", p.mobile],
    ["Email", p.email],
    ["Pincode", p.pincode],
    ["Job wanted", p.targetRole],
    ["LinkedIn", p.linkedin],
    ["Other link", p.otherLink],
  ].filter(([, v]) => v);

  if (personalRows.length) {
    blocks.push(`
      <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Personal details</h3>
      <table style="width:100%;border-collapse:collapse">
        ${personalRows.map(([l, v]) => row(l, esc(v))).join("")}
      </table>`);
  }

  if (Array.isArray(data.experience) && data.experience.length) {
    blocks.push(`
      <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Experience</h3>
      ${data.experience
        .map((job, i) => {
          const start = [job.startMonth, job.startYear].filter(Boolean).join(" ");
          const end = job.present ? "Present" : [job.endMonth, job.endYear].filter(Boolean).join(" ");
          const period = [start, end].filter(Boolean).join(" – ");
          return `
            <div style="border-left:3px solid #2563eb;padding:6px 0 6px 12px;margin-bottom:10px">
              <p style="margin:0;font-weight:bold">${i + 1}. ${esc(job.role || "Role not specified")} — ${esc(job.company)}</p>
              ${period ? `<p style="margin:2px 0;color:#6b7280;font-size:13px">${esc(period)}</p>` : ""}
              ${job.description ? `<p style="margin:4px 0 0;white-space:pre-wrap">${esc(job.description)}</p>` : `<p style="margin:4px 0 0;color:#9ca3af;font-size:13px">No description — write the usual duties for this role.</p>`}
            </div>`;
        })
        .join("")}`);
  }

  if (Array.isArray(data.education) && data.education.length) {
    blocks.push(`
      <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Education</h3>
      ${data.education
        .map(
          (e, i) => `
            <div style="border-left:3px solid #16a34a;padding:6px 0 6px 12px;margin-bottom:10px">
              <p style="margin:0;font-weight:bold">${i + 1}. ${esc(e.qualification)} — ${esc(e.institution)}</p>
              <p style="margin:2px 0;color:#6b7280;font-size:13px">
                ${esc(e.year)}${e.marks ? ` · ${esc(e.marks)}` : ""}
              </p>
            </div>`
        )
        .join("")}`);
  }

  if (Array.isArray(data.skills) && data.skills.length) {
    blocks.push(`
      <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Skills</h3>
      ${list(data.skills)}`);
  }

  const optionalListSections = [
    ["projects", "Projects", (x) => `<strong>${esc(x.title)}</strong>${x.description ? `<br>${esc(x.description)}` : ""}${x.link ? `<br><a href="${esc(x.link)}">${esc(x.link)}</a>` : ""}`],
    ["certifications", "Certifications", (x) => `<strong>${esc(x.name)}</strong>${x.issuedBy ? ` — ${esc(x.issuedBy)}` : ""}${x.link ? `<br><a href="${esc(x.link)}">${esc(x.link)}</a>` : ""}`],
    ["articles", "Published articles", (x) => `<strong>${esc(x.title)}</strong>${x.publication ? ` — ${esc(x.publication)}` : ""}${x.link ? `<br><a href="${esc(x.link)}">${esc(x.link)}</a>` : ""}`],
    ["awards", "Awards", (x) => `<strong>${esc(x.name)}</strong>${x.givenBy ? ` — ${esc(x.givenBy)}` : ""}${x.year ? ` (${esc(x.year)})` : ""}`],
    ["volunteering", "Volunteering", (x) => `<strong>${esc(x.role)}</strong>${x.organisation ? ` — ${esc(x.organisation)}` : ""}${x.description ? `<br>${esc(x.description)}` : ""}`],
  ];

  optionalListSections.forEach(([key, title, render]) => {
    const items = data[key];
    if (Array.isArray(items) && items.length) {
      blocks.push(`
        <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">${title}</h3>
        <ul style="margin:0;padding-left:18px">
          ${items.map((x) => `<li style="margin-bottom:6px">${render(x)}</li>`).join("")}
        </ul>`);
    }
  });

  [["languages", "Languages"], ["hobbies", "Hobbies"]].forEach(([key, title]) => {
    const items = data[key];
    if (Array.isArray(items) && items.length) {
      blocks.push(`
        <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">${title}</h3>
        <p style="margin:0">${esc(items.join(", "))}</p>`);
    }
  });

  return blocks.join("");
}

/** Admin-facing resume link: goes through our own authenticated streamer. */
const adminResumeLink = (order) => {
  if (!order.resumeUrl && !order.resumePublicId) return "";
  if (BACKEND_URL && order.resumePublicId) {
    return `${BACKEND_URL.replace(/\/$/, "")}/api/resume/orders/${order._id}/view-resume`;
  }
  return order.resumeUrl;
};

/**
 * THE single place an order becomes "paid".
 *
 * Atomic + idempotent: the { paymentStatus: { $ne: "paid" } } filter means a
 * second concurrent callback matches nothing and gets null back.
 *
 * @returns {Promise<{order: object|null, firstTime: boolean}>}
 */
async function markOrderPaid(orderId, { razorpayPaymentId, razorpaySignature, source }) {
  const updated = await ResumeOrder.findOneAndUpdate(
    { _id: orderId, paymentStatus: { $ne: "paid" } },
    {
      $set: {
        paymentStatus: "paid",
        razorpayPaymentId,
        razorpaySignature: razorpaySignature || "",
        paidAt: new Date(),
      },
      $push: {
        paymentAttempts: {
          at: new Date(),
          source,
          razorpayPaymentId,
          outcome: "success",
        },
      },
    },
    { new: true }
  );

  if (updated) return { order: updated, firstTime: true };

  // Already paid → duplicate callback. Log it, but touch no totals, send no email.
  const existing = await ResumeOrder.findByIdAndUpdate(
    orderId,
    {
      $push: {
        paymentAttempts: {
          at: new Date(),
          source,
          razorpayPaymentId,
          outcome: "duplicate",
          note: "Order was already marked paid — ignored.",
        },
      },
    },
    { new: true }
  );

  return { order: existing, firstTime: false };
}

/** Sends both emails. Called only on the first successful transition. */
async function sendPaidNotifications(order) {
  const packageLabel = PACKAGE_LABELS[order.package] || order.package;
  const resumeLink = adminResumeLink(order);
  const shortId = order._id.toString().slice(-6).toUpperCase();

  if (process.env.ADMIN_EMAIL) {
    await sendEmail({
      to: process.env.ADMIN_EMAIL,
      subject: `💳 Resume Order Paid — ₹${order.amount} — ${order.name}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;padding:20px">
          <h2 style="color:#16a34a;margin-bottom:4px">New Paid Resume Order 🎉</h2>
          <p style="color:#6b7280;margin-top:0">Everything the candidate submitted is below.</p>

          <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Order &amp; payment</h3>
          <table style="width:100%;border-collapse:collapse">
            ${row("Order ID", `#${shortId}`)}
            ${row("Package", esc(packageLabel))}
            ${row("Amount paid", `<strong style="color:#16a34a">₹${order.amount}</strong>`)}
            ${row("Payment status", `<strong style="color:#16a34a">PAID</strong>`)}
            ${row("Razorpay payment ID", `<span style="font-family:monospace">${esc(order.razorpayPaymentId)}</span>`)}
            ${row("Razorpay order ID", `<span style="font-family:monospace">${esc(order.razorpayOrderId)}</span>`)}
            ${row("Paid at", esc(new Date(order.paidAt).toLocaleString("en-IN")))}
          </table>

          <h3 style="margin:20px 0 6px;color:#1e40af;font-size:15px">Contact &amp; brief</h3>
          <table style="width:100%;border-collapse:collapse">
            ${row("Name", esc(order.name))}
            ${row("Email", `<a href="mailto:${esc(order.email)}">${esc(order.email)}</a>`)}
            ${row("Mobile", `<a href="https://wa.me/91${esc(order.mobile)}">${esc(order.mobile)}</a>`)}
            ${row("Experience", esc(order.experience))}
            ${row("Target role", esc(order.targetRole))}
            ${row("Notes from candidate", esc(order.message))}
            ${row(
              "Uploaded resume",
              resumeLink
                ? `<a href="${esc(resumeLink)}" target="_blank" style="color:#2563eb;font-weight:bold">📎 Open ${esc(order.resumeFileName || "resume")}</a>`
                : `<span style="color:#9ca3af">Not uploaded</span>`
            )}
          </table>

          ${renderResumeData(order.resumeData)}

          <p style="color:#dc2626;font-weight:bold;margin-top:24px">
            ⚡ Start working on this order. Deliver within 36–48 hours.
          </p>
        </div>
      `,
    }).catch((e) => console.error("Admin email failed:", e));
  }

  await sendEmail({
    to: order.email,
    subject: "✅ Payment Confirmed — Your Resume Order is Placed!",
    html: `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
        <h2 style="color:#16a34a">Order Confirmed! 🎉</h2>
        <p>Hi ${esc(order.name)},</p>
        <p>Your payment of <strong>₹${order.amount}</strong> has been received and your
          resume order is confirmed.</p>
        <div style="background:#eff6ff;border-left:4px solid #2563eb;padding:16px;margin:16px 0;border-radius:4px">
          <p style="margin:0;font-weight:bold;color:#1e40af">What happens next?</p>
          <ol style="margin:8px 0 0;color:#374151;padding-left:20px">
            <li>Our expert reviews your details and target role</li>
            <li>We write your ATS-optimised resume from scratch</li>
            <li>Your resume is delivered to this email within <strong>36–48 hours</strong></li>
            <li>You get 2 free revisions if needed</li>
          </ol>
        </div>
        <table style="width:100%;border-collapse:collapse;margin:16px 0">
          ${row("Order ID", `#${shortId}`)}
          ${row("Target role", esc(order.targetRole))}
          ${row("Amount paid", `₹${order.amount}`)}
          ${row("Payment ID", `<span style="font-family:monospace;font-size:12px">${esc(order.razorpayPaymentId)}</span>`)}
        </table>
        <p>Questions? WhatsApp us at
          <a href="https://wa.me/91${process.env.WHATSAPP_NUMBER || "7506836835"}">
            +91 ${process.env.WHATSAPP_NUMBER || "7506836835"}
          </a>
        </p>
        <p style="color:#6b7280;font-size:13px;margin-top:20px">— Team Resumewala</p>
      </div>
    `,
  }).catch((e) => console.error("Customer email failed:", e));
}

/* ══════════════════════════════════════════════════════════════════
   POST /api/resume/order — save the submission, open a Razorpay order
   Creates the record with paymentStatus "pending". NOT counted as revenue.
══════════════════════════════════════════════════════════════════ */

router.post(
  "/order",
  rateLimit({ windowMs: 10 * 60 * 1000, max: 8, message: "Too many orders started. Please wait a few minutes." }),
  upload.single("resume"),
  async (req, res) => {
  try {
    const { name, email, mobile, experience, targetRole, package: pkg, message } = req.body;

    if (!name || !email || !mobile || !targetRole) {
      return res.status(400).json({
        success: false,
        message: "Name, email, mobile, and target role are required.",
      });
    }

    const mobileRegex = /^[6-9]\d{9}$/;
    if (!mobileRegex.test(mobile.trim())) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid 10-digit Indian mobile number.",
      });
    }

    const resumeData = parseResumeData(req.body.resumeData);

    let resumeUrl = "";
    let resumePublicId = "";
    let resumeFileName = "";

    if (req.file) {
      try {
        const result = await uploadResumeOrderFileToCloudinary(req.file.buffer, req.file.originalname);
        resumeUrl = result.secure_url;
        resumePublicId = result.public_id;
        resumeFileName = req.file.originalname;
      } catch (uploadErr) {
        console.error("Cloudinary upload failed:", uploadErr);
        return res.status(500).json({
          success: false,
          message: "Failed to upload resume file. Please try again.",
        });
      }
    }

    const order = await ResumeOrder.create({
      name: name.trim(),
      email: email.trim().toLowerCase(),
      mobile: mobile.trim(),
      experience: experience || "",
      targetRole: targetRole.trim(),
      package: pkg || "professional",
      message: message || "",
      resumeData,
      resumeUrl,
      resumePublicId,
      resumeFileName,
      amount: RESUME_PRICE_INR,
      paymentStatus: "pending", // never counted until it becomes "paid"
    });

    const razorpayOrder = await razorpay.orders.create({
      amount: RESUME_PRICE_PAISE,
      currency: "INR",
      receipt: `resume_${order._id.toString().slice(-8)}_${Date.now()}`,
      notes: {
        orderId: order._id.toString(),
        customerName: name.trim(),
        customerEmail: email.trim(),
        targetRole: targetRole.trim(),
      },
    });

    order.razorpayOrderId = razorpayOrder.id;
    await order.save();

    res.status(201).json({
      success: true,
      message: "Order created. Complete payment to confirm.",
      orderId: order._id.toString(),
      razorpay: {
        orderId: razorpayOrder.id,
        keyId: process.env.RAZORPAY_KEY_ID,
        amount: RESUME_PRICE_PAISE,
        currency: "INR",
        name: "Resumewala",
        description: "Fresher / Early-Career Resume Writing Service",
      },
    });
  } catch (err) {
    console.error("Resume order create error:", err);
    res.status(500).json({
      success: false,
      message: err.message || "Failed to create order. Please try again.",
    });
  }
});

/* ══════════════════════════════════════════════════════════════════
   POST /api/resume/order/verify — called by Razorpay Checkout handler
══════════════════════════════════════════════════════════════════ */

router.post(
  "/order/verify",
  rateLimit({ windowMs: 10 * 60 * 1000, max: 30 }),
  async (req, res) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!orderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Missing payment verification fields." });
    }

    const order = await ResumeOrder.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    // Guard: the payment must belong to THIS order.
    if (order.razorpayOrderId && order.razorpayOrderId !== razorpay_order_id) {
      await ResumeOrder.findByIdAndUpdate(orderId, {
        $push: {
          paymentAttempts: {
            at: new Date(),
            source: "verify",
            razorpayPaymentId: razorpay_payment_id,
            outcome: "error",
            note: "razorpay_order_id did not match this order",
          },
        },
      });
      return res.status(400).json({ success: false, message: "Order/payment mismatch." });
    }

    // Already paid → duplicate callback. Succeed quietly, count nothing twice.
    if (order.paymentStatus === "paid") {
      await ResumeOrder.findByIdAndUpdate(orderId, {
        $push: {
          paymentAttempts: {
            at: new Date(),
            source: "verify",
            razorpayPaymentId: razorpay_payment_id,
            outcome: "duplicate",
            note: "Verify called again for an already-paid order.",
          },
        },
      });
      return res.json({
        success: true,
        message: "Order already verified.",
        duplicate: true,
        receiptToken: signReceiptToken(order._id),
      });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      await ResumeOrder.findOneAndUpdate(
        { _id: orderId, paymentStatus: { $ne: "paid" } },
        {
          $set: { paymentStatus: "failed" },
          $push: {
            paymentAttempts: {
              at: new Date(),
              source: "verify",
              razorpayPaymentId: razorpay_payment_id,
              outcome: "signature_mismatch",
            },
          },
        }
      );
      return res.status(400).json({
        success: false,
        message: "Payment signature verification failed. Contact support.",
      });
    }

    const { order: paidOrder, firstTime } = await markOrderPaid(orderId, {
      razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      source: "verify",
    });

    if (firstTime) {
      await sendPaidNotifications(paidOrder);
    }

    res.json({
      success: true,
      message: "Payment verified. Order confirmed! Check your email for details.",
      orderId: paidOrder._id.toString(),
      duplicate: !firstTime,
      // The thank-you page needs this to prove the payment actually happened.
      receiptToken: signReceiptToken(paidOrder._id),
    });
  } catch (err) {
    console.error("Resume verify error:", err);
    res.status(500).json({
      success: false,
      message: "Verification failed. Please contact support with your payment ID.",
    });
  }
});

/* ══════════════════════════════════════════════════════════════════
   POST /api/resume/order/webhook — Razorpay server-to-server webhook
   Safety net for users who close the browser before the handler fires.
   Uses the SAME idempotent path, so it can never double-count.

   server.js must give this route the RAW body, e.g.:
     app.use("/api/resume/order/webhook",
             express.raw({ type: "application/json" }));
══════════════════════════════════════════════════════════════════ */

router.post("/order/webhook", async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return res.status(200).json({ ok: true, skipped: "no webhook secret configured" });

    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body);
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

    if (expected !== req.headers["x-razorpay-signature"]) {
      return res.status(400).json({ ok: false, message: "Invalid webhook signature." });
    }

    const payload = typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : JSON.parse(rawBody);

    if (payload.event !== "payment.captured") {
      return res.status(200).json({ ok: true, ignored: payload.event });
    }

    const entity = payload.payload?.payment?.entity || {};
    const orderId = entity.notes?.orderId;
    if (!orderId) return res.status(200).json({ ok: true, ignored: "no orderId in notes" });

    const { order, firstTime } = await markOrderPaid(orderId, {
      razorpayPaymentId: entity.id,
      razorpaySignature: "",
      source: "webhook",
    });

    if (firstTime && order) await sendPaidNotifications(order);

    res.status(200).json({ ok: true, counted: firstTime });
  } catch (err) {
    console.error("Resume webhook error:", err);
    // Always 200 so Razorpay does not retry-storm us.
    res.status(200).json({ ok: false });
  }
});

/* ══════════════════════════════════════════════════════════════════
   GET /api/resume/order/receipt?token=... — PUBLIC but unguessable
   Backs the /resume-services/thank-you page. Returns the order summary
   only for a valid, unexpired, server-signed token whose order is
   genuinely paid. No token → no page.
══════════════════════════════════════════════════════════════════ */

router.get(
  "/order/receipt",
  rateLimit({ windowMs: 10 * 60 * 1000, max: 60 }),
  async (req, res) => {
  try {
    const orderId = verifyReceiptToken(req.query.token);
    if (!orderId) {
      return res.status(401).json({ success: false, message: "Invalid or expired receipt link." });
    }

    const order = await ResumeOrder.findById(orderId).select(
      "name email mobile targetRole package amount paymentStatus paidAt razorpayPaymentId resumeFileName createdAt"
    );

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    // A token for an unpaid order is worthless — never confirm a payment
    // that did not happen.
    if (order.paymentStatus !== "paid") {
      return res.status(402).json({ success: false, message: "This order has not been paid." });
    }

    res.json({
      success: true,
      order: {
        orderId: order._id.toString(),
        reference: `#${order._id.toString().slice(-6).toUpperCase()}`,
        name: order.name,
        email: order.email,
        mobile: order.mobile,
        targetRole: order.targetRole,
        package: order.package,
        amount: order.amount,
        paidAt: order.paidAt,
        razorpayPaymentId: order.razorpayPaymentId,
        resumeFileName: order.resumeFileName || "",
      },
    });
  } catch (err) {
    console.error("Receipt lookup error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

/* ══════════════════════════════════════════════════════════════════
   GET /api/resume/stats — PAID ONLY totals for the admin dashboard
══════════════════════════════════════════════════════════════════ */

router.get("/stats", ...adminOnly, async (req, res) => {
  try {
    const stats = await ResumeOrder.getPaidStats();
    res.json({ success: true, ...stats });
  } catch (err) {
    console.error("Resume stats error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

/* ══════════════════════════════════════════════════════════════════
   GET /api/resume/orders — admin list
   ?paymentStatus=paid  → only real, verified payments
══════════════════════════════════════════════════════════════════ */

router.get("/orders", ...adminOnly, async (req, res) => {
  try {
    const { status, paymentStatus, search, page = 1, limit = 20 } = req.query;

    const query = {};
    if (status) query.status = status;
    if (paymentStatus) query.paymentStatus = paymentStatus;
    if (search) {
      const rx = new RegExp(String(search).trim(), "i");
      query.$or = [{ name: rx }, { email: rx }, { mobile: rx }, { targetRole: rx }];
    }

    const total = await ResumeOrder.countDocuments(query);
    const orders = await ResumeOrder.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));

    const stats = await ResumeOrder.getPaidStats();

    res.json({ orders, total, page: Number(page), stats });
  } catch (err) {
    console.error("Resume orders list error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

/* ══════════════════════════════════════════════════════════════════
   PATCH /api/resume/orders/:id — admin updates fulfilment status
   paymentStatus is deliberately NOT settable to "paid" by hand.
══════════════════════════════════════════════════════════════════ */

router.patch("/orders/:id", ...adminOnly, async (req, res) => {
  try {
    const { status, adminNotes, paymentStatus } = req.body;
    const update = {};
    if (status) update.status = status;
    if (adminNotes !== undefined) update.adminNotes = adminNotes;

    // An admin may cancel or mark failed, but "paid" can only ever be set by
    // a verified Razorpay signature — otherwise revenue could be faked.
    if (paymentStatus && paymentStatus !== "paid") {
      update.paymentStatus = paymentStatus;
    } else if (paymentStatus === "paid") {
      return res.status(400).json({
        message: "Payments can only be marked paid by verified Razorpay confirmation.",
      });
    }

    const order = await ResumeOrder.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!order) return res.status(404).json({ message: "Order not found" });

    if (status === "delivered") {
      await sendEmail({
        to: order.email,
        subject: "🎉 Your Resume is Ready — Resumewala",
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
            <h2 style="color:#16a34a">Your Resume is Ready! 🎉</h2>
            <p>Hi ${esc(order.name)},</p>
            <p>Your ATS-optimised resume for <strong>${esc(order.targetRole)}</strong> is complete.</p>
            <p>Please check this email for the attached resume file. If you don't see
              it, check your spam folder or WhatsApp us.</p>
            <p>You have <strong>2 free revisions</strong> — just reply to this email
              with what you'd like changed.</p>
            <p>Good luck with your applications! 🍀</p>
            <p style="color:#6b7280;font-size:13px">— Team Resumewala</p>
          </div>
        `,
      }).catch((e) => console.error("Delivery email failed:", e));
    }

    res.json({ message: "Order updated.", order });
  } catch (err) {
    console.error("Resume order patch error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

/* ══════════════════════════════════════════════════════════════════
   GET /api/resume/orders/:id/view-resume — streams the uploaded resume
   through our backend using signed Cloudinary access.
══════════════════════════════════════════════════════════════════ */

router.get("/orders/:id/view-resume", ...adminOnly, async (req, res) => {
  try {
    const order = await ResumeOrder.findById(req.params.id);
    if (!order || (!order.resumePublicId && !order.resumeUrl)) {
      return res.status(404).json({ message: "Resume not found." });
    }

    const sourceUrl = order.resumePublicId
      ? cloudinary.url(order.resumePublicId, {
          resource_type: "raw",
          type: "upload",
          sign_url: true,
          secure: true,
        })
      : order.resumeUrl;

    const response = await axios.get(sourceUrl, { responseType: "arraybuffer" });

    const fileName = order.resumeFileName || "resume.pdf";
    const ext = fileName.split(".").pop()?.toLowerCase();
    const contentType =
      ext === "doc"
        ? "application/msword"
        : ext === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/pdf";

    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(Buffer.from(response.data));
  } catch (err) {
    console.error("Resume order view error:", err.message);
    if (err.response?.status === 401) {
      return res.status(401).json({ message: "Cloudinary access denied. Check API credentials." });
    }
    res.status(500).json({ message: "Failed to load resume." });
  }
});

/* ══════════════════════════════════════════════════════════════════
   GET /api/resume/orders/:id/resume-data — full structured submission
══════════════════════════════════════════════════════════════════ */

router.get("/orders/:id/resume-data", ...adminOnly, async (req, res) => {
  try {
    const order = await ResumeOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order not found." });

    res.json({
      success: true,
      order: {
        _id: order._id,
        name: order.name,
        email: order.email,
        mobile: order.mobile,
        targetRole: order.targetRole,
        experience: order.experience,
        message: order.message,
        package: order.package,
        amount: order.amount,
        paymentStatus: order.paymentStatus,
        paidAt: order.paidAt,
        razorpayPaymentId: order.razorpayPaymentId,
        status: order.status,
        adminNotes: order.adminNotes,
        resumeFileName: order.resumeFileName,
        resumeUrl: order.resumeUrl,
        hasResume: !!(order.resumeUrl || order.resumePublicId),
        createdAt: order.createdAt,
      },
      resumeData: order.resumeData || {},
    });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

export default router;