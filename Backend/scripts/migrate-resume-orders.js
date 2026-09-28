/**
 * Backend/scripts/migrate-resume-orders.js
 *
 * RUN THIS ONCE, BEFORE deploying the new model/route.
 *   node Backend/scripts/migrate-resume-orders.js
 *
 * Why it's needed
 * ───────────────
 * The new model puts a UNIQUE SPARSE index on razorpayPaymentId. A sparse
 * index skips documents where the field is MISSING — but the old schema
 * defaulted it to an empty string "". Every unpaid order therefore holds the
 * same "" value, and the index build would fail with a duplicate-key error.
 *
 * This script:
 *   1. Unsets razorpayPaymentId on every order that has "" or null.
 *   2. Backfills paidAt for orders already marked paid.
 *   3. Normalises any legacy/missing paymentStatus to a valid enum value.
 *   4. Reports what the dashboard totals will be afterwards, so you can sanity
 *      check them against what you see in the admin panel.
 *
 * It does NOT change any order's paid/unpaid state — no revenue is invented
 * or removed, it only cleans up field shapes.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;

async function run() {
  if (!MONGO_URI) {
    console.error("✖  MONGO_URI is not set in your environment.");
    process.exit(1);
  }

  await mongoose.connect(MONGO_URI);
  console.log("✔  Connected\n");

  const col = mongoose.connection.collection("resumeorders");

  // 1 ── clear empty payment ids so the unique sparse index can build
  const cleared = await col.updateMany(
    { $or: [{ razorpayPaymentId: "" }, { razorpayPaymentId: null }] },
    { $unset: { razorpayPaymentId: "" } }
  );
  console.log(`1. Cleared empty razorpayPaymentId on ${cleared.modifiedCount} order(s)`);

  // 2 ── backfill paidAt for already-paid orders
  const paidAt = await col.updateMany(
    { paymentStatus: "paid", $or: [{ paidAt: { $exists: false } }, { paidAt: null }] },
    [{ $set: { paidAt: "$updatedAt" } }]
  );
  console.log(`2. Backfilled paidAt on ${paidAt.modifiedCount} paid order(s)`);

  // 3 ── normalise any status outside the new enum
  const valid = ["created", "pending", "paid", "failed", "cancelled"];
  const normalised = await col.updateMany(
    { $or: [{ paymentStatus: { $exists: false } }, { paymentStatus: { $nin: valid } }] },
    { $set: { paymentStatus: "pending" } }
  );
  console.log(`3. Normalised paymentStatus on ${normalised.modifiedCount} order(s)`);

  // 4 ── check for genuine duplicate payment ids (would block the index)
  const dupes = await col
    .aggregate([
      { $match: { razorpayPaymentId: { $exists: true, $ne: null } } },
      { $group: { _id: "$razorpayPaymentId", n: { $sum: 1 }, ids: { $push: "$_id" } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();

  if (dupes.length) {
    console.log(`\n⚠  ${dupes.length} razorpayPaymentId value(s) appear on more than one order.`);
    console.log("   These are double-counted revenue. Review them before creating the index:");
    dupes.forEach((d) => console.log(`   ${d._id} → orders ${d.ids.join(", ")}`));
  } else {
    console.log("4. No duplicate razorpayPaymentId values found ✔");
  }

  // 5 ── report the totals the dashboard will show
  const [stats] = await col
    .aggregate([
      { $match: { paymentStatus: "paid" } },
      { $group: { _id: null, paidOrders: { $sum: 1 }, revenue: { $sum: "$amount" } } },
    ])
    .toArray();

  const breakdown = await col.aggregate([{ $group: { _id: "$paymentStatus", n: { $sum: 1 } } }]).toArray();

  console.log("\n─── Totals after migration ───");
  console.log(`   Paid orders : ${stats?.paidOrders || 0}`);
  console.log(`   Revenue     : ₹${stats?.revenue || 0}`);
  console.log("   Breakdown   :", breakdown.map((b) => `${b._id}=${b.n}`).join("  "));
  console.log("\n   (Only 'paid' contributes to revenue.)\n");

  await mongoose.disconnect();
  console.log("✔  Done. Now deploy the new model + route.");
}

run().catch((e) => {
  console.error("✖  Migration failed:", e);
  process.exit(1);
});