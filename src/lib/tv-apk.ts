import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface TvApk {
  name: string;
  size: number;
  version: string | null;
  /** Local file (bundled, mounted, or downloaded from GitHub). */
  file?: string;
  /** GitHub download URL when the newest APK hasn't been fetched yet. */
  remoteUrl?: string;
  /** Expected SHA-256 of a GitHub APK (from tv/latest.json). */
  sha256?: string;
  source: "local" | "github";
  modified: Date;
}

/**
 * Where the Kitsune TV APK comes from, newest version wins:
 *  - KITSUNE_APK_DIR (e.g. a folder mounted into the container),
 *  - ./tv, which the Docker image ships with the APK of the commit it was
 *    built from,
 *  - the `tv/` folder of a GitHub branch (KITSUNE_APK_GITHUB=owner/repo@branch),
 *    checked every few minutes, so a newly committed APK is offered to the TV
 *    app without rebuilding the server. It reads tv/latest.json (written by
 *    `npm run tv:manifest`) from raw.githubusercontent.com, which has no rate
 *    limit, and falls back to listing the folder through the GitHub API.
 * Versions come from the file name (kitsune-tv-1.2.0.apk). On a tie, local
 * files win.
 */
function apkDirs(): string[] {
  const dirs = [process.env.KITSUNE_APK_DIR, path.join(process.cwd(), "tv")];
  return dirs.filter((d): d is string => Boolean(d));
}

const APK_NAME = /^kitsune-tv-(\d+(?:\.\d+)+)\.apk$/i;
const GITHUB_CHECK_MS = 5 * 60 * 1000;
const DOWNLOAD_DIR = path.join(os.tmpdir(), "kitsune-tv-apk");

export function versionOf(name: string): string | null {
  return name.match(APK_NAME)?.[1] ?? name.match(/(\d+(?:\.\d+)+)/)?.[1] ?? null;
}

export function compareVersions(a: string | null, b: string | null): number {
  const pa = (a ?? "0").split(".").map(Number);
  const pb = (b ?? "0").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const isNewer = (candidate: TvApk, best: TvApk | null) =>
  !best || compareVersions(candidate.version, best.version) > 0;

async function findLocalApk(): Promise<TvApk | null> {
  let best: TvApk | null = null;
  // Downloaded GitHub copies count as local once fetched.
  for (const dir of [...apkDirs(), DOWNLOAD_DIR]) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith(".apk") || /-debug\.apk$/i.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) continue;
        const candidate: TvApk = {
          name,
          file,
          size: stat.size,
          version: versionOf(name),
          source: "local",
          modified: stat.mtime,
        };
        if (isNewer(candidate, best)) best = candidate;
      } catch {
        // unreadable entry: skip
      }
    }
  }
  return best;
}

// --- GitHub ------------------------------------------------------------------

let githubCache: { at: number; apk: TvApk | null } | null = null;
let githubInflight: Promise<TvApk | null> | null = null;

function githubSource(): { repo: string; branch: string } | null {
  const raw = (process.env.KITSUNE_APK_GITHUB || "").trim();
  const m = raw.match(/^([\w.-]+\/[\w.-]+)(?:@(.+))?$/);
  if (!m) return null;
  return { repo: m[1], branch: m[2] || "master" };
}

interface TvManifest {
  name: string;
  version: string;
  size: number;
  sha256?: string;
}

function rawUrl(src: { repo: string; branch: string }, file: string) {
  return `https://raw.githubusercontent.com/${src.repo}/refs/heads/${src.branch}/tv/${file}`;
}

/** tv/latest.json on the branch; undefined when the branch has none. */
async function fetchGithubManifest(src: { repo: string; branch: string }): Promise<TvApk | null | undefined> {
  const res = await fetch(rawUrl(src, "latest.json"), {
    headers: { "User-Agent": "kitsune-server" },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GitHub returned ${res.status} for latest.json`);
  const m = (await res.json()) as Partial<TvManifest>;
  if (!m.name || !APK_NAME.test(m.name) || !m.size) return null;
  return {
    name: m.name,
    size: m.size,
    version: m.version || versionOf(m.name),
    remoteUrl: rawUrl(src, encodeURIComponent(m.name)),
    sha256: m.sha256,
    source: "github",
    modified: new Date(),
  };
}

async function fetchGithubApk(): Promise<TvApk | null> {
  const src = githubSource();
  if (!src) return null;
  const fromManifest = await fetchGithubManifest(src);
  if (fromManifest !== undefined) return fromManifest;

  // No manifest: list the folder (GitHub allows 60 of these an hour per IP
  // without a token; set GITHUB_TOKEN to raise that).
  const url = `https://api.github.com/repos/${src.repo}/contents/tv?ref=${encodeURIComponent(src.branch)}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "kitsune-server",
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  const entries = (await res.json()) as Array<{
    name: string;
    size: number;
    type: string;
    download_url: string | null;
  }>;
  let best: TvApk | null = null;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (e.type !== "file" || !e.download_url || !APK_NAME.test(e.name)) continue;
    const candidate: TvApk = {
      name: e.name,
      size: e.size,
      version: versionOf(e.name),
      remoteUrl: e.download_url,
      source: "github",
      modified: new Date(),
    };
    if (isNewer(candidate, best)) best = candidate;
  }
  return best;
}

/** Newest APK on GitHub, cached for a few minutes; null if disabled/unreachable. */
async function findGithubApk(): Promise<TvApk | null> {
  if (!githubSource()) return null;
  if (githubCache && Date.now() - githubCache.at < GITHUB_CHECK_MS) return githubCache.apk;
  githubInflight ??= fetchGithubApk()
    .then((apk) => {
      githubCache = { at: Date.now(), apk };
      return apk;
    })
    .catch((err) => {
      console.warn("[tv-apk] GitHub check failed:", err?.message || err);
      // Keep the last good answer; try again after the interval.
      githubCache = { at: Date.now(), apk: githubCache?.apk ?? null };
      return githubCache.apk;
    })
    .finally(() => {
      githubInflight = null;
    });
  return githubInflight;
}

export async function findTvApk(): Promise<TvApk | null> {
  const [local, remote] = await Promise.all([findLocalApk(), findGithubApk()]);
  if (remote && (!local || compareVersions(remote.version, local.version) > 0)) return remote;
  return local;
}

const downloads = new Map<string, Promise<string>>();

/** Path of the APK on disk, downloading a GitHub APK first if needed. */
export async function ensureLocalFile(apk: TvApk): Promise<string> {
  if (apk.file) return apk.file;
  if (!apk.remoteUrl) throw new Error("APK has no source");
  const target = path.join(DOWNLOAD_DIR, apk.name);
  let job = downloads.get(target);
  if (!job) {
    job = (async () => {
      await fs.mkdir(DOWNLOAD_DIR, { recursive: true });
      const res = await fetch(apk.remoteUrl!, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok || !res.body) throw new Error(`APK download failed: ${res.status}`);
      const partial = `${target}.part`;
      const hash = createHash("sha256");
      const body = Readable.fromWeb(res.body as never);
      body.on("data", (chunk: Buffer) => hash.update(chunk));
      await pipeline(body, createWriteStream(partial));
      const { size } = await fs.stat(partial);
      const digest = hash.digest("hex");
      if ((apk.size && size !== apk.size) || (apk.sha256 && digest !== apk.sha256.toLowerCase())) {
        await fs.rm(partial, { force: true });
        throw new Error(`APK download did not match (${size}/${apk.size} bytes)`);
      }
      await fs.rename(partial, target);
      return target;
    })().finally(() => downloads.delete(target));
    downloads.set(target, job);
  }
  return job;
}
