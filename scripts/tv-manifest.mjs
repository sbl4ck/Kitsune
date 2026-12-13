// Writes tv/latest.json for the newest Kitsune TV APK in tv/.
// Run after putting a new APK in tv/:  npm run tv:manifest
// Kitsune servers with KITSUNE_APK_GITHUB read this file to offer the update.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../tv");
const APK_NAME = /^kitsune-tv-(\d+(?:\.\d+)+)\.apk$/i;

const cmp = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

const apks = readdirSync(dir)
  .map((name) => ({ name, version: name.match(APK_NAME)?.[1] }))
  .filter((a) => a.version)
  .sort((a, b) => cmp(b.version, a.version));

if (!apks.length) {
  console.error("No kitsune-tv-<version>.apk in tv/");
  process.exit(1);
}

const { name, version } = apks[0];
const data = readFileSync(path.join(dir, name));
const manifest = {
  name,
  version,
  size: data.length,
  sha256: createHash("sha256").update(data).digest("hex"),
};
writeFileSync(path.join(dir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`tv/latest.json -> ${name} (${version}, ${data.length} bytes)`);
