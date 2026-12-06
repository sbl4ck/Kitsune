/**
 * Keeps the legacy `bookmarks.watchHistory -> watched` relation in sync so the
 * public profile pages (heatmap, activity feed, lists) keep working.
 *
 * `watch_progress` is the source of truth for resume/watched state; this is a
 * low-frequency mirror (first save of an episode + pause/exit/complete), not
 * a per-tick write like before.
 */
import { pb } from "@/lib/pocketbase";
import { getCurrentUserId } from "@/lib/watch-progress";

interface MirrorInput {
  animeId: string;
  animeTitle?: string;
  poster?: string;
  episodeNumber: number;
  episodeId?: string;
  current: number;
  duration: number;
}

const bookmarkIds = new Map<string, string>();
const watchedIds = new Map<string, string>();
const queues = new Map<string, Promise<unknown>>();

async function ensureBookmark(userId: string, m: MirrorInput): Promise<string> {
  const key = `${userId}:${m.animeId}`;
  const cached = bookmarkIds.get(key);
  if (cached) return cached;

  const filter = pb.filter("user = {:u} && animeId = {:a}", {
    u: userId,
    a: m.animeId,
  });
  try {
    const existing = await pb
      .collection("bookmarks")
      .getFirstListItem(filter, { requestKey: null });
    bookmarkIds.set(key, existing.id);
    return existing.id;
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) throw err;
  }

  try {
    // Only create: never overwrite a status the user chose (e.g. "completed").
    const created = await pb.collection("bookmarks").create(
      {
        user: userId,
        animeId: m.animeId,
        animeTitle: m.animeTitle || "Anime",
        thumbnail: m.poster || "",
        status: "watching",
      },
      { requestKey: null },
    );
    bookmarkIds.set(key, created.id);
    return created.id;
  } catch {
    // Lost a race with another tab: read the winner.
    const existing = await pb
      .collection("bookmarks")
      .getFirstListItem(filter, { requestKey: null });
    bookmarkIds.set(key, existing.id);
    return existing.id;
  }
}

async function mirror(userId: string, m: MirrorInput) {
  const epKey = `${userId}:${m.animeId}:${m.episodeNumber}`;
  const bookmarkId = await ensureBookmark(userId, m);
  const data: Record<string, unknown> = {
    episodeNumber: m.episodeNumber,
    current: Math.round(m.current),
    timestamp: Math.round(m.duration),
  };
  if (m.episodeId) data.episodeId = m.episodeId;

  let watchedId = watchedIds.get(epKey);
  if (!watchedId) {
    const bookmark = await pb.collection("bookmarks").getOne(bookmarkId, {
      expand: "watchHistory",
      fields: "id,expand.watchHistory.id,expand.watchHistory.episodeNumber",
      requestKey: null,
    });
    const history = (bookmark.expand?.watchHistory ?? []) as Array<{
      id: string;
      episodeNumber: number;
    }>;
    watchedId = history.find(
      (w) => Number(w.episodeNumber) === Number(m.episodeNumber),
    )?.id;
  }

  if (watchedId) {
    await pb.collection("watched").update(watchedId, data, { requestKey: null });
    watchedIds.set(epKey, watchedId);
    return false;
  }

  const created = await pb.collection("watched").create(data, { requestKey: null });
  await pb
    .collection("bookmarks")
    .update(bookmarkId, { "watchHistory+": created.id }, { requestKey: null });
  watchedIds.set(epKey, created.id);
  return true;
}

/** Returns true when a new history entry was created. Never throws. */
export function mirrorLegacyHistory(m: MirrorInput): Promise<boolean> {
  const userId = getCurrentUserId();
  if (!userId || !m.animeId || m.animeId === "0") return Promise.resolve(false);
  const key = `${userId}:${m.animeId}:${m.episodeNumber}`;
  const run = (queues.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => mirror(userId, m))
    .catch((err) => {
      console.warn("[watch-history] legacy mirror failed", err);
      return false;
    });
  queues.set(key, run);
  run.finally(() => {
    if (queues.get(key) === run) queues.delete(key);
  });
  return run;
}

export function resetLegacyHistoryCaches() {
  bookmarkIds.clear();
  watchedIds.clear();
  queues.clear();
}

let lastAuthUser = pb.authStore.record?.id ?? null;
pb.authStore.onChange(() => {
  const id = pb.authStore.record?.id ?? null;
  if (id !== lastAuthUser) {
    lastAuthUser = id;
    resetLegacyHistoryCaches();
  }
});
