import { findTvApk } from "@/lib/tv-apk";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Download page for the Kitsune TV app: http://<server>:3000/tv
 *
 * Plain HTML with no client JavaScript, so it loads fast in a TV browser
 * (Silk, the Downloader app's browser) and the link is reachable with a remote.
 */
export async function GET(request: Request) {
  const apk = await findTvApk();
  const host = request.headers.get("host") || "this-server:3000";
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || "http";
  const serverUrl = `${proto}://${host}`;
  const sizeMb = apk ? (apk.size / (1024 * 1024)).toFixed(1) : "";

  const body = apk
    ? `<a class="btn" href="/apk" autofocus>Download Kitsune TV${apk.version ? ` ${escapeHtml(apk.version)}` : ""} (${sizeMb} MB)</a>
<p class="muted">Direct link: <code>${escapeHtml(serverUrl)}/apk</code></p>`
    : `<p class="warn">No APK is available on this server yet.</p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kitsune TV - download</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0b0b10;color:#eee;font:18px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  main{max-width:760px;padding:40px}
  h1{margin:0 0 8px;font-size:40px}
  .btn{display:inline-block;margin:24px 0 8px;padding:18px 32px;border-radius:14px;
    background:#e9376b;color:#fff;font-size:26px;font-weight:700;text-decoration:none;outline:none}
  .btn:focus,.btn:hover{box-shadow:0 0 0 4px #fff,0 0 0 10px rgba(233,55,107,.5)}
  .muted{color:#9a9aa6}.warn{color:#ffb454}
  code{background:#1d1d27;padding:2px 8px;border-radius:6px;color:#fff}
  ol{padding-left:24px}li{margin:6px 0}
</style>
</head>
<body>
<main>
<h1>Kitsune TV</h1>
<p class="muted">The Android TV / Fire TV app for this Kitsune server.</p>
${body}
<h2>Install</h2>
<ol>
  <li>Press the button above (or open <code>${escapeHtml(serverUrl)}/apk</code> in the <b>Downloader</b> app) and choose <b>Install</b>.</li>
  <li>If asked, allow installs from this app: Settings &rarr; My Fire TV &rarr; Developer options &rarr; Install unknown apps.</li>
  <li>Open Kitsune and enter the server address: <code>${escapeHtml(serverUrl)}</code></li>
</ol>
</main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
  });
}
