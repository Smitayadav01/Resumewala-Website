/**
 * Backend/scripts/prepare-guest-profiles.js
 *
 * RUN ONCE, after updating Profile.js and BEFORE the first guest upload.
 *   node scripts/prepare-guest-profiles.js
 *
 * What it does
 * ────────────
 * Guest rows are Profiles with `userId: null`. Existing documents predate
 * the new fields, so this backfills them:
 *
 *   • source      → "registered" for anything that already has a userId
 *   • mergedInto  → null
 *   • userId      → null where the field is missing entirely (the guest
 *                   queries filter on null, and "missing" !== null)
 *   • matchEmail / matchMobile → derived from personal.*, so an existing
 *                   candidate can absorb a guest upload they make later
 *
 * It also checks the `userId` index. The schema has no unique constraint
 * there, so there is normally nothing to drop — the check is kept in case
 * one was added by hand, since a unique non-sparse index would make the
 * second guest upload fail with E11000.
 *
 * Nothing is deleted and no document's owned state changes.
 *
 * It starts by printing the database and collection it is actually looking
 * at, with document counts, because "the admin shows candidates but this
 * script sees none" almost always means the app and the script are pointed
 * at different databases.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
import dns from "dns";
import Profile from "../models/Profile.js";

dotenv.config();

/**
 * A `mongodb+srv://` URI needs an SRV record lookup, and Node does that with
 * c-ares — not the Windows resolver. c-ares reads its own DNS server list
 * from the adapter config, where it often finds a disconnected VPN adapter
 * or a router that refuses port 53. The result is:
 *
 *     querySrv ECONNREFUSED _mongodb._tcp.<cluster>.mongodb.net
 *
 * …even though `nslookup` on the same machine resolves it fine.
 *
 * Pinning a public resolver for this one script sidesteps that. Set
 * FORCE_PUBLIC_DNS=false if you're on a network whose MongoDB host only
 * resolves through an internal DNS server.
 */
if (process.env.FORCE_PUBLIC_DNS !== "false") {
  try {
    dns.setServers(["8.8.8.8", "1.1.1.1"]);
  } catch (e) {
    console.warn("Could not pin DNS servers:", e.message);
  }
}

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;

/**
 * The app connects with an explicit dbName (see Backend/config/db.js), which
 * overrides whatever database is in the URI path. Database names are
 * CASE-SENSITIVE: connecting without this lands in "resumewala", an empty
 * database that MongoDB will happily create, instead of "ResumeWala" where
 * the real data lives.
 *
 * Override with MONGO_DB_NAME if your app uses a different one.
 */
const DB_NAME = process.env.MONGO_DB_NAME || "ResumeWala";

const normalizeEmail = (v) => {
  if (!v || typeof v !== "string") return "";
  const t = v.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t : "";
};

const normalizeMobile = (v) => {
  if (v === null || v === undefined) return "";
  const d = String(v).replace(/\D/g, "");
  if (d.length < 10) return "";
  const last10 = d.slice(-10);
  return /^[6-9]\d{9}$/.test(last10) ? last10 : "";
};

async function run() {
  if (!MONGO_URI) {
    console.error("✖  MONGO_URI is not set.");
    process.exit(1);
  }

  await mongoose.connect(MONGO_URI, { dbName: DB_NAME });

  const db = mongoose.connection.db;
  const COLLECTION = Profile.collection.collectionName; // normally "profiles"

  console.log(`✔  Connected`);
  console.log(`   database   : ${db.databaseName}`);
  console.log(`   collection : ${COLLECTION}\n`);

  /* 0 ── does the collection actually exist here? ───────────────── */
  const existing = await db.listCollections().toArray();
  const names = existing.map((c) => c.name).sort();

  if (!names.includes(COLLECTION)) {
    console.log(`⚠  "${COLLECTION}" does not exist in database "${db.databaseName}".`);
    console.log(`   Here is what this database DOES contain:\n`);

    if (names.length === 0) {
      console.log("     (the database is completely empty)");
    } else {
      for (const name of names) {
        const count = await db.collection(name).countDocuments();
        console.log(`     ${name.padEnd(28)} ${count} document(s)`);
      }
    }

    console.log(`
   Database names are CASE-SENSITIVE. If your app uses a different one,
   rerun with it set explicitly, e.g.:

       $env:MONGO_DB_NAME="ResumeWala"; node scripts/prepare-guest-profiles.js

   Check Backend/config/db.js for the dbName the app connects with.

   Creating the indexes anyway — the collection will come into existence on
   the first guest upload.`);

    await Profile.createIndexes();
    console.log("\n✔  Indexes created. Nothing to backfill.\n");

    await mongoose.disconnect();
    return;
  }

  const col = db.collection(COLLECTION);
  const startingCount = await col.countDocuments();
  console.log(`Found ${startingCount} existing document(s).\n`);

  /* 1 ── drop a unique non-sparse index on userId, if one was added ── */
  let indexes = [];
  try {
    indexes = await col.indexes();
  } catch (e) {
    console.log(`1. Could not read indexes (${e.codeName || e.message}) — skipping.`);
  }

  const userIdIndex = indexes.find(
    (i) => i.key && Object.keys(i.key).length === 1 && i.key.userId === 1
  );

  if (!userIdIndex) {
    console.log("1. No standalone userId index yet — it will be created below.");
  } else if (userIdIndex.unique && !userIdIndex.sparse) {
    await col.dropIndex(userIdIndex.name);
    console.log(`1. Dropped unique non-sparse index "${userIdIndex.name}" ✔`);
  } else {
    console.log(`1. Index "${userIdIndex.name}" is safe (not unique) — left alone.`);
  }

  /* 2 ── stamp existing documents so the new filters behave ───────── */
  const sourced = await col.updateMany({ source: { $exists: false } }, [
    {
      $set: {
        source: { $cond: [{ $ifNull: ["$userId", false] }, "registered", "guest"] },
      },
    },
  ]);
  console.log(`2. Set source on ${sourced.modifiedCount} document(s)`);

  const merged = await col.updateMany(
    { mergedInto: { $exists: false } },
    { $set: { mergedInto: null } }
  );
  console.log(`3. Set mergedInto:null on ${merged.modifiedCount} document(s)`);

  const nulled = await col.updateMany(
    { userId: { $exists: false } },
    { $set: { userId: null } }
  );
  console.log(`4. Normalised missing userId on ${nulled.modifiedCount} document(s)`);

  /* 3 ── backfill the match keys ──────────────────────────────────── */
  const docs = await col
    .find({
      $or: [{ matchEmail: { $exists: false } }, { matchMobile: { $exists: false } }],
    })
    .project({ personal: 1 })
    .toArray();

  let backfilled = 0;
  for (const doc of docs) {
    const p = doc.personal || {};
    const matchEmail = normalizeEmail(p.email);
    const matchMobile =
      normalizeMobile(p.mobile) ||
      normalizeMobile(p.phone) ||
      normalizeMobile(p.mobileNumber) ||
      normalizeMobile(p.mobileNumbers);

    await col.updateOne({ _id: doc._id }, { $set: { matchEmail, matchMobile } });
    backfilled++;
  }
  console.log(`5. Backfilled match keys on ${backfilled} document(s)`);

  /* 4 ── build the new indexes.
     createIndexes(), NOT syncIndexes(): syncIndexes also DROPS any index
     that isn't declared in the schema, which would quietly remove indexes
     added by hand or by other parts of the app. This only adds. */
  await Profile.createIndexes();
  console.log("6. New indexes created from Profile.js ✔");

  /* 5 ── report ───────────────────────────────────────────────────── */
  const total = await col.countDocuments({});
  const guests = await col.countDocuments({ userId: null, mergedInto: null });
  const registered = await col.countDocuments({
    userId: { $ne: null },
    mergedInto: null,
  });
  const withEmailKey = await col.countDocuments({ matchEmail: { $nin: ["", null] } });

  console.log("\n─── Candidates after migration ───");
  console.log(`   Total documents  : ${total}`);
  console.log(`   Guest uploads    : ${guests}`);
  console.log(`   Registered       : ${registered}`);
  console.log(`   With email key   : ${withEmailKey}  (can absorb a later guest upload)`);
  console.log("\n   (These are what the admin Candidates tab will show.)\n");

  await mongoose.disconnect();
  console.log("✔  Done. Guest uploads will now be saved.");
}

run().catch((e) => {
  if (String(e?.message || "").includes("querySrv")) {
    console.error("\n✖  Could not resolve the MongoDB SRV record.\n");
    console.error("   DNS worked for nslookup but not for Node — see the note at the");
    console.error("   top of this file. Two ways around it:\n");
    console.error("   1. Make sure FORCE_PUBLIC_DNS is not set to false.");
    console.error("   2. Bypass SRV entirely with a non-SRV connection string:");
    console.error("        nslookup -type=TXT <cluster-host>      # gives replicaSet name");
    console.error("      then run this script with MONGO_URI set to the mongodb:// form.\n");
  }
  console.error("✖  Migration failed:", e);
  process.exit(1);
});