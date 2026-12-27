import cloudinary from "../config/cloudinary.js";

/**
 * Backend/utils/cloudinaryUpload.js
 *
 * Uploads a resume buffer to Cloudinary as a raw asset — and then VERIFIES
 * the asset actually exists before reporting success.
 *
 * Why the verification step
 * ─────────────────────────
 * upload_stream can resolve with a perfectly normal-looking result —
 * secure_url, public_id, version — for an asset that is not retrievable
 * afterwards. We saved those URLs, and every later fetch 404'd, so the
 * resume was gone while the database insisted it was fine.
 *
 * Reading the asset back costs one API call and turns a silent data-loss
 * bug into a loud failure at the moment it happens, with the Cloudinary
 * response in the log instead of a mystery 404 weeks later.
 */

const MAX_VERIFY_ATTEMPTS = 3;
const VERIFY_DELAY_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Confirms the raw asset is readable, with a short retry for propagation. */
async function verifyRawAsset(publicId) {
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_VERIFY_ATTEMPTS; attempt++) {
    try {
      const resource = await cloudinary.api.resource(publicId, {
        resource_type: "raw",
      });
      return resource;
    } catch (error) {
      lastError = error;
      const status = error?.error?.http_code || error?.http_code;
      // 404 right after upload can be propagation; anything else is real.
      if (status !== 404) break;
      if (attempt < MAX_VERIFY_ATTEMPTS) await sleep(VERIFY_DELAY_MS * attempt);
    }
  }

  throw lastError || new Error("Asset not found after upload");
}

export const uploadResumeToCloudinary = async (buffer, userId) => {
  // Guard: an empty or missing buffer is accepted by Cloudinary and produces
  // an asset that cannot be downloaded. Catch it here instead.
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error(
      `Resume buffer is empty (got ${buffer ? `${buffer.length} bytes` : typeof buffer}). ` +
        `Check that the upload middleware uses multer.memoryStorage().`
    );
  }

  const publicId = `resume_${userId}_${Date.now()}`;

  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "resumes",
        resource_type: "raw",
        public_id: publicId,
        overwrite: true,
      },
      (error, uploaded) => {
        if (error) return reject(error);
        if (!uploaded?.secure_url) {
          return reject(new Error("Cloudinary returned no secure_url"));
        }
        resolve(uploaded);
      }
    );

    stream.on("error", reject);
    stream.end(buffer);
  });

  console.log(
    `☁️  Uploaded ${result.public_id} — ${result.bytes} bytes ` +
      `(sent ${buffer.length}), v${result.version}`
  );

  // Size mismatch means the stream was truncated somewhere.
  if (result.bytes === 0) {
    throw new Error(
      `Cloudinary stored 0 bytes for ${result.public_id} despite a ${buffer.length}-byte buffer.`
    );
  }

  /**
   * Read it back. If this fails, the upload did not really land, and we must
   * NOT return a URL the rest of the app will store and trust.
   */
  try {
    const verified = await verifyRawAsset(result.public_id);
    console.log(`✅ Verified ${verified.public_id} (${verified.bytes} bytes)`);
  } catch (error) {
    const detail =
      error?.error?.message || error?.message || "unknown Cloudinary error";
    console.error(
      `❌ Upload reported success but the asset is NOT retrievable.\n` +
        `   public_id : ${result.public_id}\n` +
        `   url       : ${result.secure_url}\n` +
        `   cloud     : ${cloudinary.config().cloud_name}\n` +
        `   api_key   : ${String(cloudinary.config().api_key || "").slice(0, 6)}…\n` +
        `   reason    : ${detail}\n` +
        `   Usually this means the API key/secret belongs to a different\n` +
        `   Cloudinary account than cloud_name, or the account is over quota.`
    );
    throw new Error(`Resume upload could not be verified: ${detail}`);
  }

  return result;
};