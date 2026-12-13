import { promises as fs } from "node:fs";
import { ensureLocalFile, findTvApk } from "@/lib/tv-apk";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const APK_MIME = "application/vnd.android.package-archive";

async function serve(withBody: boolean): Promise<Response> {
  const apk = await findTvApk();
  if (!apk) {
    return new Response("Kitsune TV APK not found on this server.\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const headers = {
    "Content-Type": APK_MIME,
    "Content-Length": String(apk.size),
    // Fixed download name so sideloading tools always see a .apk file.
    "Content-Disposition": `attachment; filename="kitsune-tv${apk.version ? `-${apk.version}` : ""}.apk"`,
    "Cache-Control": "no-cache",
    "Last-Modified": apk.modified.toUTCString(),
  };
  if (!withBody) return new Response(null, { status: 200, headers });
  try {
    // A newer APK found on GitHub is downloaded once, then served from disk.
    // APKs are a few MB, so reading the whole file is cheap.
    const body = new Uint8Array(await fs.readFile(await ensureLocalFile(apk)));
    return new Response(body, { status: 200, headers });
  } catch (err) {
    console.error("[apk] could not serve APK:", err);
    return new Response("Could not fetch the Kitsune TV APK. Try again shortly.\n", {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

/** Direct APK download: http://<server>:3000/apk (type this into Downloader). */
export function GET() {
  return serve(true);
}

export function HEAD() {
  return serve(false);
}
