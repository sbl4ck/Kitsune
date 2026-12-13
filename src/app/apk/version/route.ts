import { findTvApk } from "@/lib/tv-apk";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Latest Kitsune TV version this server offers, for the app's update check:
 * { "version": "1.2.0", "size": 1234567, "url": "/apk" }
 */
export async function GET() {
  const apk = await findTvApk();
  return Response.json(
    apk ? { version: apk.version, size: apk.size, url: "/apk" } : { version: null },
    { headers: { "Cache-Control": "no-cache" } },
  );
}
