import "server-only";

import { randomUUID } from "node:crypto";
import { getDataBucketName, getServerStorage } from "@/lib/gcs/storage";
import type { StoredFieldCollection, StoredFieldFeature } from "./types";
import { getAreaHectares, parseFieldGeometry, validateFieldName } from "./validation";

export type FieldBounds = [west: number, south: number, east: number, north: number];

type FieldManifest = {
  version: 1;
  bounds: FieldBounds;
  featureCount: number;
  shards: Array<{ file: string; bounds: FieldBounds }>;
};

const bucketName = getDataBucketName(process.env.FIELDS_GCS_BUCKET);
const basePrefix = "processed/fields/ontario-v1";
const customObjectName = "processed/fields/custom-fields.geojson";
const legacyObjectName = process.env.FIELDS_GCS_OBJECT ?? "processed/fields/ontario-fields.geojson";
const storage = getServerStorage();
const emptyCollection = (): StoredFieldCollection => ({ type: "FeatureCollection", features: [] });
let manifestCache: FieldManifest | null = null;
let customCache: StoredFieldCollection | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

async function downloadJson<T>(objectName: string): Promise<T> {
  const [buffer] = await storage.bucket(bucketName).file(objectName).download();
  return JSON.parse(buffer.toString("utf8")) as T;
}

async function readManifest(): Promise<FieldManifest> {
  if (manifestCache) return manifestCache;
  try {
    const manifest = await downloadJson<FieldManifest>(`${basePrefix}/manifest.json`);
    if (manifest.version !== 1 || !Array.isArray(manifest.shards)) throw new Error("The field manifest is invalid.");
    manifestCache = manifest;
    return manifest;
  } catch (error) {
    if ((error as { code?: number }).code === 404) {
      throw new Error(`The Ontario field shards are missing from gs://${bucketName}/${basePrefix}/. Run npm run prepare:fields and npm run publish:fields.`, { cause: error });
    }
    throw error;
  }
}

async function readCustomFields(): Promise<StoredFieldCollection> {
  if (customCache) return customCache;
  try {
    const collection = await downloadJson<StoredFieldCollection>(customObjectName);
    if (collection.type !== "FeatureCollection" || !Array.isArray(collection.features)) throw new Error("Custom fields are invalid.");
    customCache = collection;
  } catch (error) {
    if ((error as { code?: number }).code !== 404) throw error;
    try {
      const legacy = await downloadJson<StoredFieldCollection>(legacyObjectName);
      customCache = {
        type: "FeatureCollection",
        features: legacy.features.filter((field) => !field.id.startsWith("aafc-on-2023-")),
      };
    } catch (legacyError) {
      if ((legacyError as { code?: number }).code !== 404) throw legacyError;
      customCache = emptyCollection();
    }
  }
  return customCache;
}

async function writeCustomFields(collection: StoredFieldCollection): Promise<void> {
  await storage.bucket(bucketName).file(customObjectName).save(`${JSON.stringify(collection)}\n`, {
    resumable: false,
    contentType: "application/geo+json",
    metadata: { cacheControl: "private, no-store" },
  });
  customCache = collection;
}

const intersects = (first: FieldBounds, second: FieldBounds) =>
  first[2] >= second[0] && first[0] <= second[2] && first[3] >= second[1] && first[1] <= second[3];

function geometryBounds(field: StoredFieldFeature): FieldBounds {
  const coordinates = field.geometry.type === "Polygon"
    ? field.geometry.coordinates.flat()
    : field.geometry.coordinates.flat(2);
  return coordinates.reduce<FieldBounds>(
    (bounds, [longitude, latitude]) => [
      Math.min(bounds[0], longitude),
      Math.min(bounds[1], latitude),
      Math.max(bounds[2], longitude),
      Math.max(bounds[3], latitude),
    ],
    [Infinity, Infinity, -Infinity, -Infinity],
  );
}

function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

export async function getFieldCatalogBounds(): Promise<FieldBounds> {
  return (await readManifest()).bounds;
}

export async function listFields(bounds: FieldBounds): Promise<StoredFieldCollection> {
  await writeQueue;
  const manifest = await readManifest();
  const shardFiles = manifest.shards.filter((shard) => intersects(shard.bounds, bounds));
  if (shardFiles.length > 64) throw new Error("Zoom in to load detailed field outlines.");
  const collections = await Promise.all(
    shardFiles.map((shard) => downloadJson<StoredFieldCollection>(`${basePrefix}/${shard.file}`)),
  );
  const custom = await readCustomFields();
  const unique = new Map<string, StoredFieldFeature>();
  for (const collection of collections) {
    for (const field of collection.features) unique.set(field.id, field);
  }
  for (const field of custom.features) {
    if (intersects(geometryBounds(field), bounds)) unique.set(field.id, field);
  }
  return { type: "FeatureCollection", features: [...unique.values()] };
}

export function createField(nameValue: unknown, geometryValue: unknown) {
  return serializeMutation(async () => {
    const collection = await readCustomFields();
    const geometry = parseFieldGeometry(geometryValue);
    const field: StoredFieldFeature = {
      type: "Feature",
      id: randomUUID(),
      properties: { name: validateFieldName(nameValue), areaHectares: getAreaHectares(geometry) },
      geometry,
    };
    await writeCustomFields({ ...collection, features: [...collection.features, field] });
    return field;
  });
}

export function updateField(id: string, updates: { name?: unknown; geometry?: unknown }) {
  return serializeMutation(async () => {
    const collection = await readCustomFields();
    const index = collection.features.findIndex((field) => field.id === id);
    if (index < 0) return null;
    const current = collection.features[index];
    const geometry = updates.geometry === undefined ? current.geometry : parseFieldGeometry(updates.geometry);
    const updated: StoredFieldFeature = {
      ...current,
      properties: {
        name: updates.name === undefined ? current.properties.name : validateFieldName(updates.name),
        areaHectares: getAreaHectares(geometry),
      },
      geometry,
    };
    const features = [...collection.features];
    features[index] = updated;
    await writeCustomFields({ ...collection, features });
    return updated;
  });
}

export function deleteField(id: string) {
  return serializeMutation(async () => {
    const collection = await readCustomFields();
    const features = collection.features.filter((field) => field.id !== id);
    if (features.length === collection.features.length) return false;
    await writeCustomFields({ ...collection, features });
    return true;
  });
}
