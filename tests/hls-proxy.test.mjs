// Run with: npm run test:unit  (Node >= 22.18 for TypeScript type-stripping)
import { registerHooks } from "node:module";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../src") + "/";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "@/lib/redis") {
      return { shortCircuit: true, url: "data:text/javascript,export const redisGet=async()=>null;export const redisSet=async()=>{};" };
    }
    if (spec.startsWith("@/")) return next(pathToFileURL(path.join(root, spec.slice(2)) + ".ts").href, ctx);
    return next(spec, ctx);
  },
});
const { handleHlsProxyRequest, unwrapFlixImageSegment } = await import(root + "lib/hls-proxy.ts");

test("HLS proxy streaming", async () => {
  const KEY = [157,42,241,71,179,142,92,112,166,25,228,59,216,98,15,197];
  const ts = Buffer.alloc(188 * 3000, 0); for (let i=0;i<ts.length;i+=188) ts[i]=0x47; for (let i=0;i<ts.length;i++) if (i%188) ts[i]=i%251;
  const xored = Buffer.from(ts.map((b,i)=>b^KEY[i%16]));
  const webpHead = Buffer.from([0x52,0x49,0x46,0x46,0,0,0,0,0x57,0x45,0x42,0x50]);
  const wrapped = Buffer.concat([webpHead, xored]);
  const mp4 = Buffer.alloc(100000, 7);

  const srv = http.createServer((req, res) => {
    if (req.url.startsWith("/seg.ts")) { res.writeHead(200, {"content-type":"video/mp2t","content-length":ts.length}); 
      // write in small chunks to exercise head buffering
      for (let i=0;i<ts.length;i+=5) res.write(ts.subarray(i,i+5 > ts.length? ts.length : i+5)); return res.end(); }
    if (req.url.startsWith("/img.jpg")) { res.writeHead(200, {"content-type":"image/webp"}); res.write(wrapped.subarray(0,3)); res.write(wrapped.subarray(3,20)); return res.end(wrapped.subarray(20)); }
    if (req.url.startsWith("/index.m3u8")) { res.writeHead(200, {"content-type":"application/vnd.apple.mpegurl"}); return res.end("#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXTINF:4,\nimg.jpg\n"); }
    if (req.url.startsWith("/v.mp4")) {
      const m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range||"");
      if (m) { const a=+m[1], b=m[2]?+m[2]:mp4.length-1; res.writeHead(206, {"content-type":"video/mp4","content-range":`bytes ${a}-${b}/${mp4.length}`,"content-length":b-a+1,"accept-ranges":"bytes"}); return res.end(mp4.subarray(a,b+1)); }
      res.writeHead(200, {"content-type":"video/mp4","content-length":mp4.length}); return res.end(mp4);
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r=>srv.listen(0,r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (u, headers) => handleHlsProxyRequest(`http://app/api/proxy?url=${encodeURIComponent(u)}`, "/api/proxy", headers ? new Headers(headers) : undefined);

  let r = await call(`${base}/seg.ts`);
  let b = Buffer.from(await r.arrayBuffer());
  assert.equal(r.status, 200); assert.ok(b.equals(ts), "plain segment"); assert.equal(r.headers.get("content-length"), String(ts.length));

  r = await call(`${base}/img.jpg`);
  b = Buffer.from(await r.arrayBuffer());
  assert.equal(r.headers.get("content-type"), "video/mp2t");
  assert.ok(b.equals(unwrapFlixImageSegment(wrapped).body), "matches buffered unwrap");
  assert.ok(b.equals(ts), "wrapped segment unwrapped");

  r = await call(`${base}/index.m3u8`);
  const text = await r.text();
  assert.match(text, /\/api\/proxy\?url=.*seg\.ts/); assert.match(text, /img\.jpg/);

  r = await call(`${base}/v.mp4`, { range: "bytes=1000-1999" });
  b = Buffer.from(await r.arrayBuffer());
  assert.equal(r.status, 206); assert.equal(b.length, 1000); assert.equal(r.headers.get("content-range"), `bytes 1000-1999/${mp4.length}`);

  r = await call(`${base}/missing.ts`);
  assert.equal(r.status, 404);
  srv.close();
});
