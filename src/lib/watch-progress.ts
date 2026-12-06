/**
 * Watch progress service.
 *
 * Single source of truth for "resume where I left off" and "which episodes
 * have I watched". Progress is stored in the PocketBase `watch_progress`
 * collection (one row per user + anime + episode) and mirrored to
 * localStorage so that:
 *   - resume is instant (no network round-trip before the player seeks),
 *   - guests (not logged in) still get resume + watched markers,
 *   - a flaky connection never loses the last known position.
 *
 * Writes are serialized per episode, so overlapping saves never race into
 * duplicate rows. The unique index (user, animeId, episodeNumber) guards the
 * database side too.
 */
import type { ClientResponseError, RecordModel } from "pocketbase";
import { pb } from "@/lib/pocketbase";

export const WATCH_PROGRESS_COLLECTION = "watch_progress";

/** A position is only worth resuming once the viewer is this far in (s). */
export const RESUME_MIN_SECONDS = 10;
/** ...and not when they are this close to the end (s). */
export const RESUME_END_MARGIN_SECONDS = 30;
/** Fraction of the runtime after which an episode counts as watched. */
export const COMPLETION_RATIO = 0.9;

const LOCAL_KEY = "kitsune_progress_v1";
const LOCAL_MAX_ANIME = 200;

export interface EpisodeProgress {
  id?: string;
  animeId: string;
  animeTitle?: string;
  poster?: string;
  episodeNumber: number;
  episodeId?: string;
  category?: string;
  current: number;
  duration: number;
  completed: boolean;
  /** ISO timestamp of the last change. */
  updated: string;
}

export type AnimeProgressMap = Record<number, EpisodeProgress>;

export interface SaveProgressInput {
  animeId: string;
  animeTitle?: string;
  poster?: string;
  episodeNumber: number;
  episodeId?: string;
  category?: string;
  current: number;
  duration: number;
  /** Force the completed flag (manual "mark as watched / unwatched"). */
  completed?: boolean;
}

interface ProgressRecord extends RecordModel {
  user: string;
  animeId: string;
  animeTitle: string;
  poster: string;
  episodeNumber: number;
  episodeId: string;
  category: string;
  current: number;
  duration: number;
  completed: boolean;
  updated: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const isCompletedPosition = (current: number, duration: number) =>
  duration > 0 && current / duration >= COMPLETION_RATIO;

/**
 * Seconds to resume from, or null when the episode should start from the top
 * (barely started, essentially finished, or already completed).
 */
export const getResumePosition = (
  progress: EpisodeProgress | null | undefined,
): number | null => {
  if (!progress || progress.completed) return null;
  const { current, duration } = progress;
  if (!Number.isFinite(current) || current < RESUME_MIN_SECONDS) return null;
  if (duration > 0 && current > duration - RESUME_END_MARGIN_SECONDS) {
    return null;
  }
  return Math.floor(current);
};

export const progressPercent = (p?: EpisodeProgress | null) => {
  if (!p) return 0;
  if (p.completed) return 100;
  if (!p.duration) return 0;
  return Math.max(0, Math.min(100, (p.current / p.duration) * 100));
};

export const getCurrentUserId = (): string | null => {
  if (!pb.authStore.isValid) return null;
  return pb.authStore.record?.id ?? null;
};

const fromRecord = (r: ProgressRecord): EpisodeProgress => ({
  id: r.id,
  animeId: r.animeId,
  animeTitle: r.animeTitle || undefined,
  poster: r.poster || undefined,
  episodeNumber: Number(r.episodeNumber),
  episodeId: r.episodeId || undefined,
  category: r.category || undefined,
  current: Number(r.current) || 0,
  duration: Number(r.duration) || 0,
  completed: Boolean(r.completed),
  updated: r.updated,
});

const newer = (
  a: EpisodeProgress | null | undefined,
  b: EpisodeProgress | null | undefined,
) => {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(a.updated) >= Date.parse(b.updated) ? a : b;
};

const isStatus = (err: unknown, status: number) =>
  (err as ClientResponseError)?.status === status;

// ---------------------------------------------------------------------------
// Local mirror (localStorage)
// ---------------------------------------------------------------------------

interface LocalAnimeEntry {
  animeTitle?: string;
  poster?: string;
  updated: string;
  episodes: Record<string, Omit<EpisodeProgress, "animeId" | "animeTitle" | "poster">>;
}
type LocalStore = Record<string, LocalAnimeEntry>;

let localCache: LocalStore | null = null;

const readLocal = (): LocalStore => {
  if (localCache) return localCache;
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}");
    localCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    localCache = {};
  }
  return localCache!;
};

let localWriteScheduled = false;
const writeLocal = () => {
  if (typeof window === "undefined" || localWriteScheduled) return;
  localWriteScheduled = true;
  // Coalesce bursts of updates into a single serialization.
  queueMicrotask(() => {
    localWriteScheduled = false;
    const store = readLocal();
    const ids = Object.keys(store);
    if (ids.length > LOCAL_MAX_ANIME) {
      ids
        .sort((a, b) => Date.parse(store[a].updated) - Date.parse(store[b].updated))
        .slice(0, ids.length - LOCAL_MAX_ANIME)
        .forEach((id) => delete store[id]);
    }
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(store));
    } catch {
      // Quota exceeded or storage disabled; the server copy still exists.
    }
  });
};

const putLocal = (p: EpisodeProgress) => {
  const store = readLocal();
  const entry: LocalAnimeEntry = store[p.animeId] || {
    updated: p.updated,
    episodes: {},
  };
  entry.animeTitle = p.animeTitle || entry.animeTitle;
  entry.poster = p.poster || entry.poster;
  entry.updated = p.updated;
  entry.episodes[String(p.episodeNumber)] = {
    id: p.id,
    episodeNumber: p.episodeNumber,
    episodeId: p.episodeId,
    category: p.category,
    current: p.current,
    duration: p.duration,
    completed: p.completed,
    updated: p.updated,
  };
  store[p.animeId] = entry;
  writeLocal();
};

const getLocalAnime = (animeId: string): AnimeProgressMap => {
  const entry = readLocal()[animeId];
  if (!entry) return {};
  const out: AnimeProgressMap = {};
  for (const ep of Object.values(entry.episodes)) {
    out[ep.episodeNumber] = {
      ...ep,
      animeId,
      animeTitle: entry.animeTitle,
      poster: entry.poster,
    };
  }
  return out;
};

const getLocalLatestPerAnime = (): EpisodeProgress[] => {
  const store = readLocal();
  const out: EpisodeProgress[] = [];
  for (const [animeId, entry] of Object.entries(store)) {
    let latest: EpisodeProgress | null = null;
    for (const ep of Object.values(entry.episodes)) {
      latest = newer(latest, {
        ...ep,
        animeId,
        animeTitle: entry.animeTitle,
        poster: entry.poster,
      });
    }
    if (latest) out.push(latest);
  }
  return out.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
};

// ---------------------------------------------------------------------------
// Remote (PocketBase)
// ---------------------------------------------------------------------------

/** Known remote rows keyed by `${userId}:${animeId}:${episodeNumber}`. */
const recordIds = new Map<string, { id: string; completed: boolean }>();
const remember = (key: string, rec: { id: string; completed?: boolean }) =>
  recordIds.set(key, { id: rec.id, completed: Boolean(rec.completed) });
/** per-episode promise chain so saves never overlap */
const writeQueues = new Map<string, Promise<unknown>>();

const keyFor = (userId: string, animeId: string, ep: number) =>
  `${userId}:${animeId}:${ep}`;

const findRemote = async (
  userId: string,
  animeId: string,
  ep: number,
): Promise<ProgressRecord | null> => {
  try {
    return await pb
      .collection<ProgressRecord>(WATCH_PROGRESS_COLLECTION)
      .getFirstListItem(
        pb.filter("user = {:u} && animeId = {:a} && episodeNumber = {:e}", {
          u: userId,
          a: animeId,
          e: ep,
        }),
        { requestKey: null },
      );
  } catch (err) {
    if (isStatus(err, 404)) return null;
    throw err;
  }
};

const upsertRemote = async (
  userId: string,
  p: EpisodeProgress,
  keepalive: boolean,
  forceCompleted: boolean,
): Promise<EpisodeProgress> => {
  const key = keyFor(userId, p.animeId, p.episodeNumber);
  const body = {
    user: userId,
    animeId: p.animeId,
    animeTitle: p.animeTitle ?? "",
    poster: p.poster ?? "",
    episodeNumber: p.episodeNumber,
    episodeId: p.episodeId ?? "",
    category: p.category ?? "",
    current: Math.round(p.current),
    duration: Math.round(p.duration),
    completed: p.completed,
  };
  // keepalive lets the request outlive the page (tab close / navigation).
  const opts = { requestKey: null, ...(keepalive ? { keepalive: true } : {}) };
  const col = pb.collection<ProgressRecord>(WATCH_PROGRESS_COLLECTION);

  let known = recordIds.get(key);
  if (!known) {
    const existing = await findRemote(userId, p.animeId, p.episodeNumber);
    if (existing) known = { id: existing.id, completed: Boolean(existing.completed) };
  }
  // Completion is sticky: re-watching an episode never un-watches it
  // (unless explicitly un-marked).
  if (known && !forceCompleted) body.completed = body.completed || known.completed;

  if (known) {
    try {
      const rec = await col.update(known.id, body, opts);
      remember(key, rec);
      return fromRecord(rec);
    } catch (err) {
      if (!isStatus(err, 404)) throw err;
      recordIds.delete(key); // row was deleted elsewhere; recreate below
    }
  }

  try {
    const rec = await col.create(body, opts);
    remember(key, rec);
    return fromRecord(rec);
  } catch (err) {
    // Unique-index conflict: another device/tab created it first.
    if (!isStatus(err, 400)) throw err;
    const existing = await findRemote(userId, p.animeId, p.episodeNumber);
    if (!existing) throw err;
    if (!forceCompleted) body.completed = body.completed || Boolean(existing.completed);
    const rec = await col.update(existing.id, body, opts);
    remember(key, rec);
    return fromRecord(rec);
  }
};

// ---------------------------------------------------------------------------
// Legacy fallback (read-only): bookmarks.watchHistory -> watched
// ---------------------------------------------------------------------------
// Accounts created before `watch_progress` existed only have the old relation.
// Reading it keeps their resume points / Continue Watching until new progress
// is recorded (which then takes precedence).

interface LegacyWatched {
  id: string;
  episodeNumber: number;
  episodeId?: string;
  current?: number;
  timestamp?: number;
  updated?: string;
  created?: string;
}
interface LegacyBookmark extends RecordModel {
  animeId: string;
  animeTitle?: string;
  thumbnail?: string;
  updated: string;
  expand?: { watchHistory?: LegacyWatched[] };
}

const fromLegacy = (b: LegacyBookmark, w: LegacyWatched): EpisodeProgress => {
  const current = Number(w.current) || 0;
  const duration = Number(w.timestamp) || 0;
  return {
    animeId: b.animeId,
    animeTitle: b.animeTitle,
    poster: b.thumbnail,
    episodeNumber: Number(w.episodeNumber),
    episodeId: w.episodeId,
    current,
    duration,
    completed: isCompletedPosition(current, duration),
    updated: w.updated || w.created || b.updated,
  };
};

async function legacyBookmarks(userId: string, animeId: string | null, perPage: number) {
  try {
    const res = await pb.collection<LegacyBookmark>("bookmarks").getList(1, perPage, {
      filter: animeId
        ? pb.filter("user = {:u} && animeId = {:a}", { u: userId, a: animeId })
        : pb.filter("user = {:u}", { u: userId }),
      expand: "watchHistory",
      sort: "-updated",
      skipTotal: true,
      requestKey: null,
    });
    return res.items;
  } catch {
    return [];
  }
}

async function legacyAnimeProgress(userId: string, animeId: string): Promise<AnimeProgressMap> {
  const out: AnimeProgressMap = {};
  const items = await legacyBookmarks(userId, animeId, 1);
  for (const b of items) {
    for (const w of b.expand?.watchHistory ?? []) {
      const p = fromLegacy(b, w);
      if (Number.isFinite(p.episodeNumber)) out[p.episodeNumber] = newer(out[p.episodeNumber], p)!;
    }
  }
  return out;
}

async function legacyContinueWatching(userId: string, limit: number): Promise<EpisodeProgress[]> {
  const out: EpisodeProgress[] = [];
  for (const b of await legacyBookmarks(userId, null, limit * 2)) {
    let latest: EpisodeProgress | null = null;
    for (const w of b.expand?.watchHistory ?? []) {
      const p = fromLegacy(b, w);
      // Old data has no reliable timestamps per row: prefer the highest episode.
      if (!latest || p.episodeNumber > latest.episodeNumber) latest = p;
    }
    if (latest) out.push(latest);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Progress for every episode of an anime, merged local + remote. */
export async function getAnimeProgress(animeId: string): Promise<AnimeProgressMap> {
  const merged = getLocalAnime(animeId);
  const userId = getCurrentUserId();
  if (!userId || !animeId) return merged;

  try {
    const rows = await pb
      .collection<ProgressRecord>(WATCH_PROGRESS_COLLECTION)
      .getFullList({
        filter: pb.filter("user = {:u} && animeId = {:a}", {
          u: userId,
          a: animeId,
        }),
        sort: "episodeNumber",
        batch: 500,
        requestKey: null,
      });
    if (rows.length === 0) {
      const legacy = await legacyAnimeProgress(userId, animeId);
      for (const p of Object.values(legacy)) {
        merged[p.episodeNumber] = newer(merged[p.episodeNumber], p)!;
      }
    }
    for (const row of rows) {
      const remote = fromRecord(row);
      remember(keyFor(userId, animeId, remote.episodeNumber), row);
      const winner = newer(merged[remote.episodeNumber], remote)!;
      // Keep "watched" if either side has it.
      winner.completed = winner.completed || remote.completed;
      merged[remote.episodeNumber] = winner;
    }
  } catch (err) {
    console.warn("[watch-progress] remote fetch failed, using local copy", err);
  }
  return merged;
}

export async function getEpisodeProgress(
  animeId: string,
  episodeNumber: number,
): Promise<EpisodeProgress | null> {
  const local = getLocalAnime(animeId)[episodeNumber] ?? null;
  const userId = getCurrentUserId();
  if (!userId) return local;
  try {
    const row = await findRemote(userId, animeId, episodeNumber);
    if (!row) return local;
    remember(keyFor(userId, animeId, episodeNumber), row);
    return newer(local, fromRecord(row));
  } catch {
    return local;
  }
}

/** The most recently watched episode of each anime, newest first. */
export async function listContinueWatching(limit = 20): Promise<EpisodeProgress[]> {
  const userId = getCurrentUserId();
  if (!userId) return getLocalLatestPerAnime().slice(0, limit);

  try {
    // PocketBase has no GROUP BY; pull recent rows and keep the newest per anime.
    const res = await pb
      .collection<ProgressRecord>(WATCH_PROGRESS_COLLECTION)
      .getList(1, Math.min(500, limit * 15), {
        filter: pb.filter("user = {:u}", { u: userId }),
        sort: "-updated",
        skipTotal: true,
        requestKey: null,
      });
    const seen = new Set<string>();
    const out: EpisodeProgress[] = [];
    for (const row of res.items) {
      if (seen.has(row.animeId)) continue;
      seen.add(row.animeId);
      out.push(fromRecord(row));
      if (out.length >= limit) break;
    }
    if (out.length === 0) return legacyContinueWatching(userId, limit);
    return out;
  } catch (err) {
    console.warn("[watch-progress] continue-watching fetch failed", err);
    return getLocalLatestPerAnime().slice(0, limit);
  }
}

/**
 * Persist a playback position. Always updates the local mirror synchronously;
 * the remote write is queued and resolves with the stored row.
 */
export function saveProgress(
  input: SaveProgressInput,
  { keepalive = false }: { keepalive?: boolean } = {},
): Promise<EpisodeProgress> {
  const prev = getLocalAnime(input.animeId)[input.episodeNumber];
  const duration =
    input.duration > 0 ? input.duration : (prev?.duration ?? 0);
  const current = Math.max(0, input.current);
  const completed =
    input.completed ?? (Boolean(prev?.completed) || isCompletedPosition(current, duration));

  const progress: EpisodeProgress = {
    id: prev?.id,
    animeId: input.animeId,
    animeTitle: input.animeTitle || prev?.animeTitle,
    poster: input.poster || prev?.poster,
    episodeNumber: input.episodeNumber,
    episodeId: input.episodeId || prev?.episodeId,
    category: input.category || prev?.category,
    current,
    duration,
    completed,
    updated: new Date().toISOString(),
  };
  putLocal(progress);

  const userId = getCurrentUserId();
  if (!userId) return Promise.resolve(progress);

  const key = keyFor(userId, input.animeId, input.episodeNumber);
  const run = (writeQueues.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => upsertRemote(userId, progress, keepalive, input.completed !== undefined))
    .then((stored) => {
      // A forced un-watch must win over the sticky-completed rule.
      putLocal({ ...stored, completed: input.completed ?? stored.completed });
      return stored;
    })
    .catch((err) => {
      console.warn("[watch-progress] remote save failed", err);
      return progress;
    });
  writeQueues.set(key, run);
  run.finally(() => {
    if (writeQueues.get(key) === run) writeQueues.delete(key);
  });
  return run;
}

/** Manually mark an episode watched / unwatched. */
export async function setEpisodeWatched(
  input: Omit<SaveProgressInput, "current" | "duration" | "completed"> & {
    watched: boolean;
  },
): Promise<EpisodeProgress> {
  const prev = getLocalAnime(input.animeId)[input.episodeNumber];
  const { watched, ...rest } = input;
  const userId = getCurrentUserId();

  if (!watched && userId) {
    // Clearing the sticky flag needs an explicit update with completed=false.
    const key = keyFor(userId, input.animeId, input.episodeNumber);
    let id = recordIds.get(key)?.id;
    if (!id) id = (await findRemote(userId, input.animeId, input.episodeNumber))?.id;
    if (id) {
      try {
        const rec = await pb
          .collection<ProgressRecord>(WATCH_PROGRESS_COLLECTION)
          .update(id, { completed: false, current: 0 }, { requestKey: null });
        remember(key, rec);
        const stored = fromRecord(rec);
        putLocal(stored);
        return stored;
      } catch (err) {
        console.warn("[watch-progress] unmark failed", err);
      }
    }
  }

  return saveProgress({
    ...rest,
    current: watched ? (prev?.duration ?? 0) : 0,
    duration: prev?.duration ?? 0,
    completed: watched,
  });
}

/** Clear per-session caches (call on logout / account switch). */
export function resetProgressCaches() {
  recordIds.clear();
  writeQueues.clear();
}

// Record ids are per-user; drop them whenever the signed-in account changes.
let lastAuthUser = pb.authStore.record?.id ?? null;
pb.authStore.onChange(() => {
  const id = pb.authStore.record?.id ?? null;
  if (id !== lastAuthUser) {
    lastAuthUser = id;
    resetProgressCaches();
  }
});

export interface ResumeTarget {
  episodeNumber: number;
  /** Seconds to resume from; null = start of the episode. */
  resumeAt: number | null;
  /** The progress row this target was derived from. */
  from: EpisodeProgress;
  /** True when the target is the episode after a completed one. */
  isNext: boolean;
}

/**
 * Where "Continue watching" should take the viewer: the most recently watched
 * episode if unfinished, otherwise the next episode (when known to exist).
 */
export function pickResumeTarget(
  progress: AnimeProgressMap | EpisodeProgress[] | null | undefined,
  episodeNumbers?: number[],
): ResumeTarget | null {
  const rows = Array.isArray(progress) ? progress : Object.values(progress ?? {});
  let latest: EpisodeProgress | null = null;
  for (const row of rows) latest = newer(latest, row);
  if (!latest) return null;

  if (!latest.completed) {
    return {
      episodeNumber: latest.episodeNumber,
      resumeAt: getResumePosition(latest),
      from: latest,
      isNext: false,
    };
  }

  const next = episodeNumbers
    ? episodeNumbers.filter((n) => n > latest!.episodeNumber).sort((a, b) => a - b)[0]
    : latest.episodeNumber + 1;
  return next !== undefined
    ? { episodeNumber: next, resumeAt: null, from: latest, isNext: true }
    : { episodeNumber: latest.episodeNumber, resumeAt: null, from: latest, isNext: false };
}
