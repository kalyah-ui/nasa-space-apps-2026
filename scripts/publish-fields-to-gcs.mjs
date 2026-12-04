import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Storage } from "@google-cloud/storage";

const sourceDirectory = path.resolve(process.env.FIELDS_SOURCE_DIRECTORY ?? "data/fields/ontario-shards");
const bucketName = process.env.FIELDS_GCS_BUCKET ?? process.env.GCS_BUCKET_NAME ?? "nasa_spaceapps_2026_loam";
const destinationPrefix = "processed/fields/ontario-v1";

function parseCredentials() {
  const encoded = process.env.GCP_SERVICE_ACCOUNT_JSON_BASE64;
  const raw = process.env.GCP_SERVICE_ACCOUNT_JSON ?? (encoded ? Buffer.from(encoded, "base64").toString("utf8") : undefined);
  if (!raw) return undefined;
  const value = JSON.parse(raw);
  if (typeof value.client_email !== "string" || typeof value.private_key !== "string") {
    throw new Error("The service-account JSON must contain client_email and private_key.");
  }
  return { client_email: value.client_email, private_key: value.private_key.replace(/\\n/g, "\n") };
}

async function main() {
  const manifest = JSON.parse(await readFile(path.join(sourceDirectory, "manifest.json"), "utf8"));
  if (manifest.version !== 1 || manifest.featureCount !== 678096) {
    throw new Error("The field manifest does not contain all 678,096 Ontario fields.");
  }
  const credentials = parseCredentials();
  const storage = new Storage({
    projectId: process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT ?? "nasa-spaceapps-2026",
    ...(credentials ? { credentials } : {}),
  });
  const bucket = storage.bucket(bucketName);
  const relativeFiles = ["manifest.json", ...manifest.shards.map((shard) => shard.file)];
  let published = 0;
  for (const relative of relativeFiles) {
    const file = path.join(sourceDirectory, relative);
    await bucket.upload(file, {
      destination: `${destinationPrefix}/${relative}`,
      resumable: false,
      metadata: {
        contentType: relative.endsWith(".json") ? "application/json" : "application/geo+json",
        cacheControl: "private, max-age=3600",
      },
    });
    published += 1;
    if (published % 100 === 0) console.log(`Published ${published}/${relativeFiles.length} files...`);
  }
  console.log(`Published ${manifest.featureCount.toLocaleString()} private Ontario fields in ${manifest.shards.length.toLocaleString()} shards to gs://${bucketName}/${destinationPrefix}/.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
