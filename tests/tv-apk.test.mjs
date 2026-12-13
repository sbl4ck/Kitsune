// Run with: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const { compareVersions, versionOf } = await import(path.join(root, "src/lib/tv-apk.ts"));

test("APK versions compare numerically", () => {
  assert.equal(versionOf("kitsune-tv-1.10.0.apk"), "1.10.0");
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.ok(compareVersions("1.2", "1.2.0") === 0);
  assert.ok(compareVersions(null, "0.0.1") < 0);
});

// The TV app updates from tv/latest.json on GitHub: it must describe the APK
// that is committed next to it (run `npm run tv:manifest` after a new build).
test("tv/latest.json matches the committed APK", () => {
  const dir = path.join(root, "tv");
  const manifest = JSON.parse(readFileSync(path.join(dir, "latest.json"), "utf8"));
  const apks = readdirSync(dir).filter((n) => n.endsWith(".apk"));
  const newest = apks.sort((a, b) => compareVersions(versionOf(b), versionOf(a)))[0];
  assert.equal(manifest.name, newest, "latest.json names the newest APK in tv/");
  const data = readFileSync(path.join(dir, newest));
  assert.equal(manifest.size, data.length);
  assert.equal(manifest.sha256, createHash("sha256").update(data).digest("hex"));
  assert.equal(manifest.version, versionOf(newest));
});
