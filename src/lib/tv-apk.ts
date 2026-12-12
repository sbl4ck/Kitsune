import { promises as fs } from "node:fs";
import path from "node:path";

export interface TvApk {
  file: string;
  name: string;
  size: number;
  version: string | null;
  modified: Date;
}

/**
 * Folders searched for the Kitsune TV APK:
 *  - KITSUNE_APK_DIR (e.g. a folder mounted into the container), and
 *  - ./tv, which the Docker image ships with the APK built from this branch.
 * The APK with the highest version in its file name wins (kitsune-tv-1.0.2.apk
 * beats kitsune-tv-1.0.1.apk), so dropping a newer APK into the mounted folder
 * replaces the bundled one without rebuilding the image. On a tie the mounted
 * folder wins, then the newer file.
 */
function apkDirs(): string[] {
  const dirs = [process.env.KITSUNE_APK_DIR, path.join(process.cwd(), "tv")];
  return dirs.filter((d): d is string => Boolean(d));
}

function compareVersions(a: string | null, b: string | null): number {
  const pa = (a ?? "0").split(".").map(Number);
  const pb = (b ?? "0").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export async function findTvApk(): Promise<TvApk | null> {
  let best: TvApk | null = null;
  for (const dir of apkDirs()) {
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
        const version = name.match(/(\d+(?:\.\d+)+)/)?.[1] ?? null;
        const candidate = { file, name, size: stat.size, version, modified: stat.mtime };
        if (!best) {
          best = candidate;
          continue;
        }
        const byVersion = compareVersions(version, best.version);
        // Earlier folders win ties, so only a strictly newer file replaces best
        // when it comes from the same folder.
        const sameDir = path.dirname(best.file) === dir;
        if (byVersion > 0 || (byVersion === 0 && sameDir && stat.mtimeMs > best.modified.getTime())) {
          best = candidate;
        }
      } catch {
        // unreadable entry: skip
      }
    }
  }
  return best;
}
