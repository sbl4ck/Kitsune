import { createHash } from "node:crypto";
import { redisGet, redisSet } from "@/lib/redis";

export const CORS_PNA_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Private-Network": "true",
};

const PROXY_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_REDIS_CACHE_BYTES = 256 * 1024; // 256 KB cap: caches manifests/subtitles/keys without OOMing on video segments

interface CachedProxyPayload {
  contentType: string;
  cacheControl: string;
  bodyBase64: string;
}

const proxyInflight = new Map<string, Promise<ProxyResult>>();

// Small in-process LRU for manifests, subtitles and keys, checked before Redis.
const MEM_CACHE_MAX_ENTRIES = 400;
const MEM_CACHE_TTL_MS = 10 * 60 * 1000;
const memCache = new Map<
  string,
  { body: Uint8Array; contentType: string; cacheControl: string; expiresAt: number }
>();

function memCacheGet(key: string) {
  const hit = memCache.get(key);
  if (!hit) return null;
  memCache.delete(key);
  if (hit.expiresAt < Date.now()) return null;
  memCache.set(key, hit); // refresh LRU position
  return hit;
}

function memCacheSet(key: string, body: Uint8Array, contentType: string, cacheControl: string) {
  memCache.delete(key);
  if (memCache.size >= MEM_CACHE_MAX_ENTRIES) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
  }
  memCache.set(key, { body, contentType, cacheControl, expiresAt: Date.now() + MEM_CACHE_TTL_MS });
}

function cacheResult(key: string, body: Buffer, contentType: string, cacheControl: string) {
  memCacheSet(key, new Uint8Array(body), contentType, cacheControl);
  const payload: CachedProxyPayload = {
    contentType,
    cacheControl,
    bodyBase64: body.toString("base64"),
  };
  void redisSet(key, JSON.stringify(payload), PROXY_CACHE_TTL_MS);
}

const FLIX_IMAGE_SEGMENT_XOR_KEY = Uint8Array.from([
  157, 42, 241, 71, 179, 142, 92, 112,
  166, 25, 228, 59, 216, 98, 15, 197,
]);

export function decryptFlixManifest(bodyBuffer: Buffer, playlistKey?: string): string {
  const trimmed = bodyBuffer.toString("utf8").trim();
  if (trimmed.startsWith("#EXTM3U") || !playlistKey) return trimmed;

  try {
    const key = Buffer.from(playlistKey, "base64");
    const payload = Buffer.from(trimmed, "base64");
    const out = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) {
      out[i] = payload[i] ^ key[i % key.length];
    }
    const text = out.toString("utf8").trim();
    if (text.startsWith("#EXTM3U")) return text;
  } catch {
    // Fall back to raw text if decryption fails
  }
  return trimmed;
}

export function unwrapFlixImageSegment(bodyBuffer: Buffer): {
  body: Buffer;
  unwrapped: boolean;
} {
  let offset = 0;
  let needsXor = false;

  const isWebp =
    bodyBuffer.length > 12 &&
    bodyBuffer[0] === 0x52 &&
    bodyBuffer[1] === 0x49 &&
    bodyBuffer[2] === 0x46 &&
    bodyBuffer[3] === 0x46 &&
    bodyBuffer[8] === 0x57 &&
    bodyBuffer[9] === 0x45 &&
    bodyBuffer[10] === 0x42 &&
    bodyBuffer[11] === 0x50;

  const isPng =
    bodyBuffer.length > 8 &&
    bodyBuffer[0] === 0x89 &&
    bodyBuffer[1] === 0x50 &&
    bodyBuffer[2] === 0x4e &&
    bodyBuffer[3] === 0x47 &&
    bodyBuffer[4] === 0x0d &&
    bodyBuffer[5] === 0x0a &&
    bodyBuffer[6] === 0x1a &&
    bodyBuffer[7] === 0x0a;

  if (isWebp) {
    offset = 12;
    needsXor = bodyBuffer[offset] !== 0x47;
  } else if (isPng) {
    offset = 8;
    needsXor = bodyBuffer[offset] !== 0x47;
  }

  if (!offset) return { body: bodyBuffer, unwrapped: false };

  const out = Buffer.from(bodyBuffer.subarray(offset));
  if (needsXor) {
    for (let i = 0; i < out.length; i++) {
      out[i] ^= FLIX_IMAGE_SEGMENT_XOR_KEY[i % FLIX_IMAGE_SEGMENT_XOR_KEY.length];
    }
  }
  return { body: out, unwrapped: true };
}

/** Detects the Flix image wrapper from the first bytes of a segment. */
function detectFlixWrapper(head: Uint8Array): { offset: number; xor: boolean } {
  const isWebp =
    head.length > 12 &&
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
  const isPng =
    head.length > 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
  const offset = isWebp ? 12 : isPng ? 8 : 0;
  return { offset, xor: offset > 0 && head[offset] !== 0x47 };
}

/**
 * Streams a segment through, unwrapping Flix image-wrapped segments on the
 * fly. Only the first few bytes are buffered (to detect the wrapper), so the
 * player gets the first bytes immediately instead of after the full download.
 */
async function streamSegment(
  body: ReadableStream<Uint8Array>,
): Promise<{ stream: ReadableStream<Uint8Array>; unwrapped: boolean }> {
  const reader = body.getReader();
  const HEAD_BYTES = 13;
  const chunks: Uint8Array[] = [];
  let headLen = 0;
  let done = false;
  while (headLen < HEAD_BYTES) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    chunks.push(r.value);
    headLen += r.value.byteLength;
  }
  const head = new Uint8Array(headLen);
  let o = 0;
  for (const c of chunks) {
    head.set(c, o);
    o += c.byteLength;
  }

  const { offset, xor } = detectFlixWrapper(head);
  const key = FLIX_IMAGE_SEGMENT_XOR_KEY;
  let pos = 0; // position in the unwrapped output, for the XOR key index
  const transform = (chunk: Uint8Array): Uint8Array => {
    if (!xor) return chunk;
    const out = new Uint8Array(chunk.byteLength);
    for (let i = 0; i < chunk.byteLength; i++) {
      out[i] = chunk[i] ^ key[(pos + i) % key.length];
    }
    pos += chunk.byteLength;
    return out;
  };

  let first: Uint8Array | null = head.subarray(offset);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (first) {
        const c = first;
        first = null;
        if (c.byteLength) {
          controller.enqueue(transform(c));
          return;
        }
      }
      if (done) {
        controller.close();
        return;
      }
      const r = await reader.read();
      if (r.done) {
        controller.close();
        return;
      }
      controller.enqueue(transform(r.value));
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { stream, unwrapped: offset > 0 };
}

/** Manifests, subtitles and keys are small and worth caching / de-duplicating. */
const CACHEABLE_EXT = /\.(m3u8|vtt|srt|ass|key|txt)$/i;
const SUBTITLE_EXT = /\.(vtt|srt|ass)$/i;
const isLikelyCacheable = (urlWithoutQuery: string, playlistKey: string) => {
  if (playlistKey || CACHEABLE_EXT.test(urlWithoutQuery)) return true;
  const lastSegment = urlWithoutQuery.split("/").pop() || "";
  return !lastSegment.includes("."); // extensionless URLs are often manifests
};

type ProxyResult =
  | { kind: "buffered"; status: number; headers: Record<string, string>; body: Uint8Array }
  | { kind: "stream"; status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> };

export async function handleHlsProxyRequest(
  requestUrl: string,
  proxyPathPrefix: string = "/api/proxy",
  requestHeaders?: Headers,
  noShare: boolean = false,
): Promise<Response> {
  const parsedReqUrl = new URL(requestUrl, "http://localhost");
  const searchParams = parsedReqUrl.searchParams;

  let targetUrl = searchParams.get("url") || "";
  if (!targetUrl) {
    const urlMatch = requestUrl.match(/[?&]url=([^&]+(?:&(?!(?:referer|headers|playlist_key)=)[^&]+)*)/);
    if (urlMatch?.[1]) {
      try {
        targetUrl = decodeURIComponent(urlMatch[1]);
      } catch {
        targetUrl = urlMatch[1];
      }
    }
  }

  const refererParam = searchParams.get("referer") || "";
  const headersParam = searchParams.get("headers") || "";
  const playlistKey = searchParams.get("playlist_key") || "";

  if (!targetUrl) {
    return new Response("Missing url parameter", {
      status: 400,
      headers: CORS_PNA_HEADERS,
    });
  }

  const rangeHeader = requestHeaders?.get("range") || "";
  // Video segments are never cached: skip the hash + Redis round-trip for them.
  const cacheable =
    !rangeHeader && isLikelyCacheable(targetUrl.split("?")[0], playlistKey);
  const cacheKey = cacheable
    ? `proxy:v1:${createHash("sha1")
        .update(`${proxyPathPrefix}|${targetUrl}|${refererParam}|${headersParam}|${playlistKey}`)
        .digest("hex")}`
    : "";

  const memHit = cacheable ? memCacheGet(cacheKey) : null;
  if (memHit) {
    return new Response(memHit.body.slice() as BodyInit, {
      status: 200,
      headers: {
        ...CORS_PNA_HEADERS,
        "Content-Type": memHit.contentType,
        "Cache-Control": memHit.cacheControl,
      },
    });
  }

  const cachedRaw = cacheable ? await redisGet(cacheKey) : null;
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as CachedProxyPayload;
      if (parsed?.bodyBase64 && parsed?.contentType) {
        const body = new Uint8Array(Buffer.from(parsed.bodyBase64, "base64"));
        const cacheControl = parsed.cacheControl || "public, max-age=1800";
        memCacheSet(cacheKey, body, parsed.contentType, cacheControl);
        return new Response(body.slice() as BodyInit, {
          status: 200,
          headers: {
            ...CORS_PNA_HEADERS,
            "Content-Type": parsed.contentType,
            "Cache-Control": cacheControl,
          },
        });
      }
    } catch {
      // Fall through on malformed cache entry
    }
  }

  if (cacheable && !noShare && proxyInflight.has(cacheKey)) {
    try {
      const shared = await proxyInflight.get(cacheKey)!;
      if (shared.kind === "buffered") {
        return new Response(shared.body as BodyInit, {
          status: shared.status,
          headers: shared.headers,
        });
      }
      // A stream can only be consumed once: make our own request.
      return handleHlsProxyRequest(requestUrl, proxyPathPrefix, requestHeaders, true);
    } catch {
      // Fall through if shared request failed
    }
  }

  const workPromise = (async (): Promise<ProxyResult> => {
    const targetUri = new URL(targetUrl);
    const origin = targetUri.origin;

    let customHeaders: Record<string, string> = {};
    if (headersParam) {
      try {
        const parsed = JSON.parse(headersParam);
        if (parsed && typeof parsed === "object") {
          customHeaders = parsed;
        }
      } catch {
        // Ignore malformed headers JSON
      }
    }

    let referer =
      refererParam ||
      customHeaders.Referer ||
      customHeaders.referer ||
      "";
    if (
      !referer ||
      referer.includes("localhost") ||
      referer.includes("127.0.0.1") ||
      referer.includes("0.0.0.0")
    ) {
      referer = `${origin}/`;
    }

    let refererOrigin = origin;
    try {
      refererOrigin = new URL(referer).origin;
    } catch {
      refererOrigin = origin;
    }

    const baseHeaders: Record<string, string> = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      ...customHeaders,
    };

    // Forward byte ranges so MP4 sources can seek without a full download.
    if (rangeHeader) baseHeaders.Range = rangeHeader;

    const fetchHeaders: Record<string, string> = {
      ...baseHeaders,
      Referer: referer,
      Origin: customHeaders.Origin || customHeaders.origin || refererOrigin,
    };

    let response = await fetch(targetUrl, {
      headers: fetchHeaders,
      redirect: "follow",
    });

    if (!response.ok && (response.status === 404 || response.status === 403)) {
      response = await fetch(targetUrl, {
        headers: baseHeaders,
        redirect: "follow",
      });
    }

    if (!response.ok) {
      void response.body?.cancel();
      return {
        kind: "buffered",
        status: response.status,
        headers: CORS_PNA_HEADERS,
        body: new TextEncoder().encode(
          `Proxy target returned status: ${response.status} ${response.statusText}`,
        ),
      };
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const urlWithoutQuery = targetUrl.split("?")[0];

    const isM3u8Candidate =
      Boolean(playlistKey) ||
      urlWithoutQuery.endsWith(".m3u8") ||
      contentType.includes("mpegurl") ||
      contentType.includes("x-mpegurl") ||
      contentType.includes("vnd.apple.mpegurl");
    const isSubtitle = SUBTITLE_EXT.test(urlWithoutQuery) || contentType.includes("vtt");

    // Segments / media: stream straight through instead of buffering.
    if (!isM3u8Candidate && !isSubtitle && response.body) {
      const { stream, unwrapped } = await streamSegment(response.body);
      const headers: Record<string, string> = {
        ...CORS_PNA_HEADERS,
        "Content-Type": unwrapped ? "video/mp2t" : contentType || "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
      };
      if (!unwrapped) {
        for (const h of ["content-length", "content-range", "accept-ranges"]) {
          const v = response.headers.get(h);
          if (v) headers[h] = v;
        }
      }
      return { kind: "stream", status: unwrapped ? 200 : response.status, headers, body: stream };
    }

    const rawBuffer = Buffer.from(await response.arrayBuffer());

    const buildProxyUrl = (absUrl: string, includePlaylistKey: boolean = false) => {
      const params = new URLSearchParams();
      params.set("url", absUrl);
      if (referer) params.set("referer", referer);
      if (headersParam) params.set("headers", headersParam);
      if (includePlaylistKey && playlistKey) params.set("playlist_key", playlistKey);
      return `${proxyPathPrefix}?${params.toString()}`;
    };

    if (isM3u8Candidate) {
      const manifestText = decryptFlixManifest(rawBuffer, playlistKey || undefined);

      if (manifestText.startsWith("#EXTM3U") || urlWithoutQuery.endsWith(".m3u8")) {
        const baseUrl = urlWithoutQuery.substring(
          0,
          urlWithoutQuery.lastIndexOf("/") + 1,
        );

        const rewrittenManifest = manifestText
          .split(/\r?\n/)
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) {
              if (
                trimmed.startsWith("#EXT-X-KEY:") ||
                trimmed.startsWith("#EXT-X-MAP:") ||
                trimmed.startsWith("#EXT-X-MEDIA:")
              ) {
                return trimmed.replace(/URI="([^"]+)"/g, (_match, uriStr) => {
                  const absoluteUri = uriStr.startsWith("http")
                    ? uriStr
                    : new URL(uriStr, baseUrl).toString();
                  const isChildManifest =
                    absoluteUri.split("?")[0].endsWith(".m3u8") ||
                    trimmed.startsWith("#EXT-X-MEDIA:");
                  return `URI="${buildProxyUrl(absoluteUri, isChildManifest)}"`;
                });
              }
              return line;
            }

            let segmentUrl = trimmed;
            if (
              !segmentUrl.startsWith("http://") &&
              !segmentUrl.startsWith("https://")
            ) {
              if (segmentUrl.startsWith("/")) {
                segmentUrl = `${origin}${segmentUrl}`;
              } else {
                segmentUrl = new URL(segmentUrl, baseUrl).toString();
              }
            }

            const isChildPlaylist =
              segmentUrl.split("?")[0].endsWith(".m3u8") ||
              manifestText.includes("#EXT-X-STREAM-INF");
            return buildProxyUrl(segmentUrl, isChildPlaylist);
          })
          .join("\n");

        const manifestBuf = Buffer.from(rewrittenManifest, "utf8");
        if (cacheable && manifestBuf.byteLength <= MAX_REDIS_CACHE_BYTES) {
          cacheResult(cacheKey, manifestBuf, "application/vnd.apple.mpegurl", "no-cache");
        }

        return {
          kind: "buffered",
          status: 200,
          headers: {
            ...CORS_PNA_HEADERS,
            "Content-Type": "application/vnd.apple.mpegurl",
            "Cache-Control": "no-cache",
          },
          body: new Uint8Array(manifestBuf),
        };
      }
    }

    const { body: finalBody, unwrapped } = unwrapFlixImageSegment(rawBuffer);

    let finalContentType = unwrapped ? "video/mp2t" : contentType;
    if (urlWithoutQuery.endsWith(".vtt") || contentType.includes("vtt")) {
      finalContentType = "text/vtt; charset=utf-8";
    } else if (urlWithoutQuery.endsWith(".srt")) {
      finalContentType = "text/plain; charset=utf-8";
    } else if (urlWithoutQuery.endsWith(".ass")) {
      finalContentType = "text/x-ssa; charset=utf-8";
    } else if (!finalContentType) {
      finalContentType = "application/octet-stream";
    }

    // Cache subtitles & small assets (<= 256KB) in Redis; skip large video segments to avoid OOM
    if (cacheable && !unwrapped && finalBody.byteLength <= MAX_REDIS_CACHE_BYTES && !finalContentType.includes("video/")) {
      cacheResult(cacheKey, finalBody, finalContentType, "public, max-age=3600");
    }

    return {
      kind: "buffered",
      status: 200,
      headers: {
        ...CORS_PNA_HEADERS,
        "Content-Type": finalContentType,
        "Cache-Control": "public, max-age=3600",
      },
      body: finalBody,
    };
  })();

  if (cacheable) proxyInflight.set(cacheKey, workPromise);
  try {
    const result = await workPromise;
    return new Response(result.body as BodyInit, {
      status: result.status,
      headers: result.headers,
    });
  } catch (error: any) {
    return new Response(
      `Proxy server error: ${error?.message || "Unknown"}`,
      {
        status: 500,
        headers: CORS_PNA_HEADERS,
      },
    );
  } finally {
    if (cacheable && proxyInflight.get(cacheKey) === workPromise) {
      proxyInflight.delete(cacheKey);
    }
  }
}
