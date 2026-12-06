// Run with: npm run test:unit  (Node >= 22.18 for TypeScript type-stripping)
import { registerHooks } from "node:module";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

// --- Minimal PocketBase records API mock for `watch_progress` ---
const rows = new Map(); let seq = 0; const calls = [];
const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = ""; for await (const c of req) body += c;
  const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (url.pathname === "/api/collections/bookmarks/records") {
    const f = url.searchParams.get("filter") || "";
    const items = /["']u2["']/.test(f)
      ? [{ id: "b1", animeId: "777", animeTitle: "Legacy Show", thumbnail: "t.jpg", updated: "2025-01-01 00:00:00.000Z",
           expand: { watchHistory: [
             { id: "w1", episodeNumber: 1, current: 1400, timestamp: 1440, created: "2025-01-01 00:00:00.000Z" },
             { id: "w2", episodeNumber: 2, current: 300, timestamp: 1440, created: "2025-01-02 00:00:00.000Z" },
           ] } }]
      : [];
    return json(200, { page: 1, perPage: 50, totalItems: -1, totalPages: -1, items });
  }
  const m = url.pathname.match(/^\/api\/collections\/watch_progress\/records(?:\/(\w+))?$/);
  if (!m) return json(404, { status: 404, message: "nf" });
  calls.push(`${req.method} ${m[1] ?? ""}`);
  const id = m[1];
  if (req.method === "GET") {
    const f = url.searchParams.get("filter") || "";
    const conds = [...f.matchAll(/(\w+) = (?:["']([^"']*)["']|(\d+(?:\.\d+)?))/g)].map(x => [x[1], x[2] ?? Number(x[3])]);
    let items = [...rows.values()].filter(r => conds.every(([k, v]) => r[k] === v));
    const sort = url.searchParams.get("sort");
    if (sort === "-updated") items.sort((a, b) => b.updated.localeCompare(a.updated));
    const perPage = Number(url.searchParams.get("perPage") || 30);
    return json(200, { page: 1, perPage, totalItems: items.length, totalPages: 1, items: items.slice(0, perPage) });
  }
  const data = body ? JSON.parse(body) : {};
  const now = () => new Date(Date.now() + seq++).toISOString();
  if (req.method === "POST") {
    if ([...rows.values()].some(r => r.user === data.user && r.animeId === data.animeId && r.episodeNumber === data.episodeNumber))
      return json(400, { status: 400, message: "unique" });
    const rec = { id: `r${++seq}`, collectionId: "c", collectionName: "watch_progress", ...data, created: now(), updated: now() };
    rows.set(rec.id, rec); return json(200, rec);
  }
  if (req.method === "PATCH") {
    if (!rows.has(id)) return json(404, { status: 404, message: "nf" });
    const rec = { ...rows.get(id), ...data, updated: now() }; rows.set(id, rec); return json(200, rec);
  }
  json(405, {});
});
await new Promise(r => srv.listen(0, r));
process.env.NEXT_PUBLIC_POCKETBASE_URL = `http://127.0.0.1:${srv.address().port}`;

const root = path.resolve(import.meta.dirname, "../src") + "/";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) return next(pathToFileURL(path.join(root, spec.slice(2)) + ".ts").href, ctx);
    return next(spec, ctx);
  },
});
const { pb } = await import(root + "lib/pocketbase.ts");
const wp = await import(root + "lib/watch-progress.ts");

test("watch progress service (PocketBase mock)", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  pb.authStore.save(`${b64({ alg: "none" })}.${b64({ id: "u1", exp: 4102444800 })}.x`, { id: "u1", collectionName: "users" });
  assert.equal(wp.getCurrentUserId(), "u1");

  // pure helpers
  assert.equal(wp.getResumePosition(null), null);
  assert.equal(wp.getResumePosition({ current: 5, duration: 1400, completed: false }), null, "too early");
  assert.equal(wp.getResumePosition({ current: 600.7, duration: 1400, completed: false }), 600);
  assert.equal(wp.getResumePosition({ current: 1390, duration: 1400, completed: false }), null, "near end");
  assert.equal(wp.getResumePosition({ current: 600, duration: 1400, completed: true }), null, "completed");
  assert.equal(wp.isCompletedPosition(1260, 1400), true);

  const meta = { animeId: "21", animeTitle: "One Piece", poster: "p.jpg", episodeId: "e", category: "sub" };

  // 1) concurrent saves for the same episode must yield exactly one row (serialized queue)
  await Promise.all([1, 2, 3, 4, 5].map(i => wp.saveProgress({ ...meta, episodeNumber: 1, current: i * 100, duration: 1400 })));
  assert.equal(rows.size, 1, "one row per episode");
  const r1 = [...rows.values()][0];
  assert.equal(r1.current, 500); assert.equal(r1.completed, false); assert.equal(r1.user, "u1");

  // 2) completion is detected and sticky on rewatch
  await wp.saveProgress({ ...meta, episodeNumber: 1, current: 1300, duration: 1400 });
  assert.equal([...rows.values()][0].completed, true);
  await wp.saveProgress({ ...meta, episodeNumber: 1, current: 50, duration: 1400 });
  assert.equal([...rows.values()][0].completed, true, "sticky completion");

  // 3) another device created the row first -> unique conflict path updates it
  wp.resetProgressCaches();
  rows.set("ext", { id: "ext", user: "u1", animeId: "21", episodeNumber: 2, current: 10, duration: 1400, completed: false, updated: new Date(0).toISOString() });
  await wp.saveProgress({ ...meta, episodeNumber: 2, current: 700, duration: 1400 });
  assert.equal(rows.get("ext").current, 700, "updated existing remote row");
  assert.equal([...rows.values()].filter(r => r.episodeNumber === 2).length, 1);

  // 4) row deleted elsewhere -> update 404 -> recreate
  rows.delete("ext");
  await wp.saveProgress({ ...meta, episodeNumber: 2, current: 800, duration: 1400 });
  assert.equal([...rows.values()].filter(r => r.episodeNumber === 2)[0].current, 800);

  // 5) anime map + resume target
  const map = await wp.getAnimeProgress("21");
  assert.deepEqual(Object.keys(map).map(Number).sort(), [1, 2]);
  assert.equal(map[1].completed, true);
  let t = wp.pickResumeTarget(map, [1, 2, 3]);
  assert.equal(t.episodeNumber, 2); assert.equal(t.resumeAt, 800); assert.equal(t.isNext, false);
  await wp.saveProgress({ ...meta, episodeNumber: 2, current: 1350, duration: 1400 });
  t = wp.pickResumeTarget(await wp.getAnimeProgress("21"), [1, 2, 3]);
  assert.equal(t.episodeNumber, 3); assert.equal(t.isNext, true);
  t = wp.pickResumeTarget(await wp.getAnimeProgress("21"), [1, 2]);
  assert.equal(t.episodeNumber, 2, "no next episode -> stay on last");

  // 6) manual unwatch clears the sticky flag
  await wp.setEpisodeWatched({ ...meta, episodeNumber: 1, watched: false });
  assert.equal([...rows.values()].find(r => r.episodeNumber === 1).completed, false);

  // 7) continue watching: newest per anime
  await wp.saveProgress({ animeId: "99", animeTitle: "Other", episodeNumber: 4, current: 300, duration: 1400 });
  const cw = await wp.listContinueWatching(10);
  assert.deepEqual(cw.map(x => x.animeId), ["99", "21"]);

  // 8) accounts with only legacy bookmarks.watchHistory still get resume + continue watching
  pb.authStore.save(`${b64({ alg: "none" })}.${b64({ id: "u2", exp: 4102444800 })}.x`, { id: "u2", collectionName: "users" });
  const legacyMap = await wp.getAnimeProgress("777");
  assert.equal(legacyMap[1].completed, true);
  assert.equal(wp.getResumePosition(legacyMap[2]), 300);
  const legacyCw = await wp.listContinueWatching(10);
  assert.equal(legacyCw.length, 1);
  assert.equal(legacyCw[0].animeId, "777");
  assert.equal(legacyCw[0].episodeNumber, 2);

  // 9) guests never hit the network
  const before = calls.length;
  pb.authStore.clear();
  const g = await wp.saveProgress({ ...meta, episodeNumber: 5, current: 100, duration: 1400 });
  assert.equal(g.current, 100); assert.equal(calls.length, before);

});

test.after(() => srv.close());
