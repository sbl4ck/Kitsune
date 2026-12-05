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

// Small in-process cache for manifests, subtitles and keys (checked before Redis).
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
  memCache.set(key, hit);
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

// Extensions that are (or commonly disguise) media segments. These are streamed
// through and never cached, so looking them up in Redis would only add latency.
const SEGMENT_EXTENSIONS = new Set([
  "ts", "m4s", "mp4", "m4v", "m4a", "aac", "mp3", "fmp4", "cmfv", "cmfa",
  "jpg", "jpeg", "png", "webp", "gif", "avif", "ico", "bmp",
  "html", "htm", "js", "css", "txt", "woff", "woff2", "svg",
]);

function isLikelySegment(url: string, playlistKey: string): boolean {
  if (playlistKey) return false;
  const path = url.split("?")[0].split("#")[0];
  const lastSegment = path.slice(path.lastIndexOf("/") + 1);
  const dot = lastSegment.lastIndexOf(".");
  if (dot === -1) return false;
  return SEGMENT_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase());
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

// Some hosts wrap MPEG-TS segments in a fake WebP/PNG header (optionally XOR'd).
// Detection needs at most the first FLIX_HEADER_PEEK_BYTES bytes.
const FLIX_HEADER_PEEK_BYTES = 13;

function detectFlixImageWrapper(head: Uint8Array): { offset: number; needsXor: boolean } {
  const isWebp =
    head.length > 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50;

  const isPng =
    head.length > 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a;

  if (isWebp) return { offset: 12, needsXor: head[12] !== 0x47 };
  if (isPng) return { offset: 8, needsXor: head[8] !== 0x47 };
  return { offset: 0, needsXor: false };
}

function xorFlixChunk(chunk: Uint8Array, position: number): Uint8Array {
  const out = new Uint8Array(chunk);
  const keyLen = FLIX_IMAGE_SEGMENT_XOR_KEY.length;
  for (let i = 0; i < out.length; i++) {
    out[i] ^= FLIX_IMAGE_SEGMENT_XOR_KEY[(position + i) % keyLen];
  }
  return out;
}

export function unwrapFlixImageSegment(bodyBuffer: Buffer): {
  body: Buffer;
  unwrapped: boolean;
} {
  const { offset, needsXor } = detectFlixImageWrapper(bodyBuffer);
  if (!offset) return { body: bodyBuffer, unwrapped: false };

  const payload = bodyBuffer.subarray(offset);
  const out = needsXor ? Buffer.from(xorFlixChunk(payload, 0)) : Buffer.from(payload);
  return { body: out, unwrapped: true };
}

/**
 * Pass a video segment through as it downloads instead of buffering it whole.
 * Reads just enough of the start to detect (and strip) a fake image wrapper,
 * then forwards every following chunk as soon as it arrives.
 */
async function streamSegment(
  body: ReadableStream<Uint8Array>,
): Promise<{ stream: ReadableStream<Uint8Array>; unwrapped: boolean }> {
  const reader = body.getReader();
  const headChunks: Uint8Array[] = [];
  let headLength = 0;
  let upstreamDone = false;

  while (headLength < FLIX_HEADER_PEEK_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      upstreamDone = true;
      break;
    }
    if (value?.byteLength) {
      headChunks.push(value);
      headLength += value.byteLength;
    }
  }

  const head = Buffer.concat(headChunks);
  const { offset, needsXor } = detectFlixImageWrapper(head);
  let position = 0;
  const transform = (chunk: Uint8Array): Uint8Array => {
    if (!needsXor) return chunk;
    const out = xorFlixChunk(chunk, position);
    position += chunk.byteLength;
    return out;
  };
  const first = transform(head.subarray(offset));

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.byteLength) controller.enqueue(first);
      if (upstreamDone) controller.close();
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value?.byteLength) controller.enqueue(transform(value));
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return { stream, unwrapped: offset > 0 };
}

interface ProxyResult {
  status: number;
  headers: Record<string, string>;
  body?: Uint8Array;
  // Set for streamed video segments; a stream can only be read once, so these
  // results are never shared between concurrent requests.
  stream?: ReadableStream<Uint8Array>;
}

export async function handleHlsProxyRequest(
  requestUrl: string,
  proxyPathPrefix: string = "/api/proxy",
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

  const cacheKey = `proxy:v1:${createHash("sha1")
    .update(`${proxyPathPrefix}|${targetUrl}|${refererParam}|${headersParam}|${playlistKey}`)
    .digest("hex")}`;

  const memHit = memCacheGet(cacheKey);
  if (memHit) {
    return new Response(memHit.body.slice(), {
      status: 200,
      headers: {
        ...CORS_PNA_HEADERS,
        "Content-Type": memHit.contentType,
        "Cache-Control": memHit.cacheControl,
      },
    });
  }

  const cachedRaw = isLikelySegment(targetUrl, playlistKey) ? null : await redisGet(cacheKey);
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as CachedProxyPayload;
      if (parsed?.bodyBase64 && parsed?.contentType) {
        const body = new Uint8Array(Buffer.from(parsed.bodyBase64, "base64"));
        const cacheControl = parsed.cacheControl || "public, max-age=1800";
        memCacheSet(cacheKey, body, parsed.contentType, cacheControl);
        return new Response(body.slice(), {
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

  if (proxyInflight.has(cacheKey)) {
    try {
      const shared = await proxyInflight.get(cacheKey)!;
      if (shared.body) {
        return new Response(new Uint8Array(shared.body), {
          status: shared.status,
          headers: shared.headers,
        });
      }
      // Streamed segment: fetch our own copy below.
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
      return {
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

    const isSubtitle =
      urlWithoutQuery.endsWith(".vtt") ||
      urlWithoutQuery.endsWith(".srt") ||
      urlWithoutQuery.endsWith(".ass") ||
      contentType.includes("vtt");

    // Small non-video responses (encryption keys etc.) stay buffered so they can be cached.
    const declaredLength = Number(response.headers.get("content-length"));
    const isSmallAsset =
      !contentType.includes("video/") &&
      Number.isFinite(declaredLength) &&
      declaredLength > 0 &&
      declaredLength <= MAX_REDIS_CACHE_BYTES;

    if (!isM3u8Candidate && !isSubtitle && !isSmallAsset && response.body) {
      const { stream, unwrapped } = await streamSegment(response.body);
      const headers: Record<string, string> = {
        ...CORS_PNA_HEADERS,
        "Content-Type": unwrapped ? "video/mp2t" : contentType || "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
      };
      const upstreamLength = response.headers.get("content-length");
      if (!unwrapped && upstreamLength && !response.headers.get("content-encoding")) {
        headers["Content-Length"] = upstreamLength;
      }
      return { status: 200, headers, stream };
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

        const isMasterPlaylist = manifestText.includes("#EXT-X-STREAM-INF");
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
              isMasterPlaylist || segmentUrl.split("?")[0].endsWith(".m3u8");
            return buildProxyUrl(segmentUrl, isChildPlaylist);
          })
          .join("\n");

        const manifestBuf = Buffer.from(rewrittenManifest, "utf8");
        if (manifestBuf.byteLength <= MAX_REDIS_CACHE_BYTES) {
          cacheResult(cacheKey, manifestBuf, "application/vnd.apple.mpegurl", "no-cache");
        }

        return {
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
    if (!unwrapped && finalBody.byteLength <= MAX_REDIS_CACHE_BYTES && !finalContentType.includes("video/")) {
      cacheResult(cacheKey, finalBody, finalContentType, "public, max-age=3600");
    }

    return {
      status: 200,
      headers: {
        ...CORS_PNA_HEADERS,
        "Content-Type": finalContentType,
        "Cache-Control": "public, max-age=3600",
      },
      body: new Uint8Array(finalBody),
    };
  })();

  proxyInflight.set(cacheKey, workPromise);
  try {
    const result = await workPromise;
    return new Response(result.stream ?? new Uint8Array(result.body ?? new Uint8Array()), {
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
    if (proxyInflight.get(cacheKey) === workPromise) {
      proxyInflight.delete(cacheKey);
    }
  }
}
