import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import path from "node:path";
import process from "node:process";

const sourcePath = path.resolve(process.argv[2] ?? "data/fields/on_oneSoil_field_boundaries_2023.gpkg");
const outputDirectory = path.resolve(process.argv[3] ?? "data/fields/ontario-shards");
const tileSize = Number(process.env.ONTARIO_FIELDS_TILE_DEGREES ?? 0.25);
const sqliteCommand = process.env.SQLITE3_COMMAND ?? "sqlite3";

if (!Number.isFinite(tileSize) || tileSize <= 0 || tileSize > 2) {
  throw new Error("ONTARIO_FIELDS_TILE_DEGREES must be between 0 and 2 degrees.");
}

const earthRadius = 6_378_137;
const toLonLat = (x, y) => [
  (x / earthRadius) * (180 / Math.PI),
  (2 * Math.atan(Math.exp(y / earthRadius)) - Math.PI / 2) * (180 / Math.PI),
];

function envelopeSize(indicator) {
  if (indicator === 0) return 0;
  if (indicator === 1) return 32;
  if (indicator === 2 || indicator === 3) return 48;
  if (indicator === 4) return 64;
  throw new Error(`Unsupported GeoPackage envelope indicator: ${indicator}`);
}

function readWkb(buffer, initialOffset) {
  let offset = initialOffset;
  const littleEndian = buffer.readUInt8(offset) === 1;
  offset += 1;
  const uint = () => {
    const value = littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
    offset += 4;
    return value;
  };
  const double = () => {
    const value = littleEndian ? buffer.readDoubleLE(offset) : buffer.readDoubleBE(offset);
    offset += 8;
    return value;
  };
  const rawType = uint();
  const geometryType = rawType % 1_000;
  const hasZ = rawType >= 1_000 && rawType < 2_000;
  const hasM = rawType >= 2_000 && rawType < 3_000;
  const position = () => {
    const value = toLonLat(double(), double());
    if (hasZ) double();
    if (hasM) double();
    return value;
  };
  if (geometryType === 3) {
    const coordinates = [];
    for (let ring = 0, rings = uint(); ring < rings; ring += 1) {
      const points = [];
      for (let point = 0, count = uint(); point < count; point += 1) points.push(position());
      coordinates.push(points);
    }
    return { geometry: { type: "Polygon", coordinates }, offset };
  }
  if (geometryType === 6) {
    const coordinates = [];
    for (let index = 0, count = uint(); index < count; index += 1) {
      const polygon = readWkb(buffer, offset);
      if (polygon.geometry.type !== "Polygon") throw new Error("Invalid MultiPolygon geometry.");
      coordinates.push(polygon.geometry.coordinates);
      offset = polygon.offset;
    }
    return { geometry: { type: "MultiPolygon", coordinates }, offset };
  }
  throw new Error(`Unsupported WKB geometry type: ${rawType}`);
}

function parseGeometry(hex) {
  const buffer = Buffer.from(hex, "hex");
  if (buffer.toString("ascii", 0, 2) !== "GP") throw new Error("Invalid GeoPackage geometry.");
  return readWkb(buffer, 8 + envelopeSize((buffer.readUInt8(3) >> 1) & 7)).geometry;
}

const tileIndex = (value) => Math.floor(value / tileSize);
const tileBounds = (x, y) => [x * tileSize, y * tileSize, (x + 1) * tileSize, (y + 1) * tileSize];

await mkdir(path.join(outputDirectory, "shards"), { recursive: true });
const sql = `SELECT json_object('objectId', field.OBJECTID, 'areaHectares', field.area_ha, 'year', field.year, 'minX', bounds.minx, 'maxX', bounds.maxx, 'minY', bounds.miny, 'maxY', bounds.maxy, 'geometryHex', hex(field.Shape)) FROM on_oneSoil_field_boundaries_2023 AS field JOIN rtree_on_oneSoil_field_boundaries_2023_Shape AS bounds ON bounds.id = field.OBJECTID ORDER BY field.OBJECTID;`;
const sqlite = spawn(sqliteCommand, [sourcePath, sql], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
const sqliteClosed = once(sqlite, "close");
let stderr = "";
sqlite.stderr.setEncoding("utf8");
sqlite.stderr.on("data", (chunk) => { stderr += chunk; });

const shards = new Map();
let featureCount = 0;
const provinceBounds = [Infinity, Infinity, -Infinity, -Infinity];

function getShard(x, y) {
  const key = `${x}_${y}`;
  let shard = shards.get(key);
  if (shard) return shard;
  const file = `shards/${key}.geojson`;
  const stream = createWriteStream(path.join(outputDirectory, file), { encoding: "utf8", flags: "w" });
  stream.write('{"type":"FeatureCollection","features":[');
  shard = { key, file, bounds: tileBounds(x, y), featureCount: 0, stream };
  shards.set(key, shard);
  return shard;
}

const lines = createInterface({ input: sqlite.stdout, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line) continue;
  const row = JSON.parse(line);
  const [west, south] = toLonLat(row.minX, row.minY);
  const [east, north] = toLonLat(row.maxX, row.maxY);
  provinceBounds[0] = Math.min(provinceBounds[0], west);
  provinceBounds[1] = Math.min(provinceBounds[1], south);
  provinceBounds[2] = Math.max(provinceBounds[2], east);
  provinceBounds[3] = Math.max(provinceBounds[3], north);
  const feature = JSON.stringify({
    type: "Feature",
    id: `aafc-on-2023-${row.objectId}`,
    properties: {
      name: `Ontario Field ${row.objectId}`,
      areaHectares: Number(Number(row.areaHectares).toFixed(2)),
      source: "AAFC OneSoil",
      sourceObjectId: row.objectId,
      year: row.year,
    },
    geometry: parseGeometry(row.geometryHex),
  });
  const waits = [];
  for (let x = tileIndex(west); x <= tileIndex(east); x += 1) {
    for (let y = tileIndex(south); y <= tileIndex(north); y += 1) {
      const shard = getShard(x, y);
      const chunk = `${shard.featureCount === 0 ? "" : ","}${feature}`;
      shard.featureCount += 1;
      if (!shard.stream.write(chunk)) waits.push(once(shard.stream, "drain"));
    }
  }
  if (waits.length > 0) await Promise.all(waits);
  featureCount += 1;
  if (featureCount % 25_000 === 0) console.log(`Prepared ${featureCount.toLocaleString()} fields...`);
}

const [exitCode] = await sqliteClosed;
if (exitCode !== 0) throw new Error(stderr.trim() || `The GeoPackage query failed with code ${exitCode}.`);
if (featureCount === 0) throw new Error("The Ontario GeoPackage contains no fields.");
await Promise.all([...shards.values()].map(async (shard) => {
  shard.stream.end("]}\n");
  await once(shard.stream, "finish");
}));

const manifest = {
  version: 1,
  source: "Agriculture and Agri-Food Canada OneSoil field boundaries 2023 (Ontario)",
  sourceFile: path.basename(sourcePath),
  sourceCrs: "EPSG:3857",
  outputCrs: "EPSG:4326",
  tileSizeDegrees: tileSize,
  featureCount,
  bounds: provinceBounds,
  generatedAt: new Date().toISOString(),
  shards: [...shards.values()].map(({ key, file, bounds, featureCount: count }) => ({
    key,
    file,
    bounds,
    featureCount: count,
  })).sort((first, second) => first.key.localeCompare(second.key)),
};
await writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Prepared ${featureCount.toLocaleString()} Ontario fields in ${shards.size.toLocaleString()} viewport shards at ${outputDirectory}.`);
