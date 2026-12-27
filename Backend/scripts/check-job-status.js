/**
 * Diagnostic: why does applyForJob reject a job?
 *
 * Run from the Backend folder so dotenv finds .env:
 *   cd /root/Resumewala-Website/Backend
 *   node scripts/check-job-status.js 6b0fa75c848885a07f1c4518
 *
 * The job id is optional. Without it you just get the summary.
 * This script only READS. It changes nothing.
 */

import dns from "dns";
import mongoose from "mongoose";
import dotenv from "dotenv";

// Node's bundled c-ares resolver gets refused on this box, so pin public DNS
// the same way the guest-profile migration had to.
dns.setServers(["8.8.8.8", "1.1.1.1"]);

dotenv.config();

const JOB_ID = process.argv[2] || null;

const run = async () => {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("❌ MONGO_URI is not set. Are you in the Backend folder?");
    process.exit(1);
  }

  await mongoose.connect(uri, {
    dbName: process.env.MONGO_DB_NAME || "ResumeWala",
  });
  console.log(`✅ Connected to "${mongoose.connection.db.databaseName}"\n`);

  // Read the raw collection so we see exactly what is stored, with no
  // schema defaults or casting papering over the real values.
  const jobs = mongoose.connection.db.collection("jobs");

  const total = await jobs.countDocuments();
  console.log(`Total jobs: ${total}\n`);

  console.log("=== status values in use ===");
  const byStatus = await jobs
    .aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }, { $sort: { count: -1 } }])
    .toArray();
  byStatus.forEach((r) => console.log(`  ${JSON.stringify(r._id).padEnd(16)} ${r.count}`));

  console.log("\n=== isAdminApproved values in use ===");
  const byApproved = await jobs
    .aggregate([
      { $group: { _id: "$isAdminApproved", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ])
    .toArray();
  byApproved.forEach((r) => console.log(`  ${JSON.stringify(r._id).padEnd(16)} ${r.count}`));

  // How many jobs would pass the controller's gate exactly as written?
  const passing = await jobs.countDocuments({
    status: "approved",
    isAdminApproved: true,
  });
  console.log(
    `\n➡️  Jobs that pass the current check (status:"approved" AND isAdminApproved:true): ${passing} of ${total}`
  );
  if (passing === 0) {
    console.log("    That is why every apply returns 404 — no job can ever satisfy it.");
  }

  if (JOB_ID) {
    console.log(`\n=== the job you tried to apply to (${JOB_ID}) ===`);
    let oid;
    try {
      oid = new mongoose.Types.ObjectId(JOB_ID);
    } catch {
      console.log("  ⚠️  Not a valid ObjectId.");
      await mongoose.disconnect();
      return;
    }

    const job = await jobs.findOne({ _id: oid });
    if (!job) {
      console.log("  ❌ No job with that id exists at all.");
    } else {
      console.log(`  title           : ${job.title}`);
      console.log(`  company         : ${job.company}`);
      console.log(`  status          : ${JSON.stringify(job.status)}`);
      console.log(`  isAdminApproved : ${JSON.stringify(job.isAdminApproved)}`);
      console.log(`  source          : ${JSON.stringify(job.source)}`);
      console.log(`  postedBy        : ${JSON.stringify(job.postedBy)}`);
      console.log(`  employer        : ${JSON.stringify(job.employer)}`);
      console.log(
        `\n  status === "approved"  ? ${job.status === "approved"}` +
          `\n  isAdminApproved truthy ? ${!!job.isAdminApproved}`
      );
    }
  }

  await mongoose.disconnect();
  console.log("\nDone.");
};

run().catch((err) => {
  console.error("❌", err.message);
  process.exit(1);
});