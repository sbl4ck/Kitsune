"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/store/auth-store";
import { GET_BOOKMARKS_KEY } from "@/hooks/use-get-bookmark";
import { mirrorLegacyHistory } from "@/lib/legacy-watch-history";
import {
  AnimeProgressMap,
  EpisodeProgress,
  getAnimeProgress,
  getResumePosition,
  listContinueWatching,
  saveProgress,
  setEpisodeWatched,
} from "@/lib/watch-progress";

export const WATCH_PROGRESS_KEY = "WATCH_PROGRESS";

/** How often a playing video persists its position. */
const SAVE_INTERVAL_MS = 10_000;

const animeKey = (animeId: string, userId: string | null | undefined) => [
  WATCH_PROGRESS_KEY,
  "anime",
  animeId,
  userId ?? "guest",
];

/** Progress for every episode of one anime: `{ [episodeNumber]: progress }`. */
export function useAnimeProgress(animeId: string | null | undefined) {
  const userId = useAuthStore((s) => s.auth?.id);
  return useQuery<AnimeProgressMap>({
    queryKey: animeKey(animeId ?? "", userId),
    queryFn: () => getAnimeProgress(animeId as string),
    enabled: !!animeId,
    staleTime: 60_000,
  });
}

export function useContinueWatching(limit = 14) {
  const userId = useAuthStore((s) => s.auth?.id);
  return useQuery<EpisodeProgress[]>({
    queryKey: [WATCH_PROGRESS_KEY, "continue", userId ?? "guest", limit],
    queryFn: () => listContinueWatching(limit),
    staleTime: 30_000,
  });
}

/** Mark/unmark an episode as watched and refresh the cached map. */
export function useToggleEpisodeWatched() {
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.auth?.id);
  return useCallback(
    async (args: Parameters<typeof setEpisodeWatched>[0]) => {
      const stored = await setEpisodeWatched(args);
      queryClient.setQueryData<AnimeProgressMap>(
        animeKey(args.animeId, userId),
        (prev) => ({ ...(prev ?? {}), [stored.episodeNumber]: stored }),
      );
      queryClient.invalidateQueries({
        queryKey: [WATCH_PROGRESS_KEY, "continue"],
      });
      return stored;
    },
    [queryClient, userId],
  );
}

export interface TrackerMeta {
  animeId: string;
  animeTitle?: string;
  poster?: string;
  episodeNumber: number;
  episodeId?: string;
  category?: string;
}

/**
 * Wires a player to the progress store for one episode.
 *
 * - `resumeAt` is the position to seek to (null = start from 0) and `ready`
 *   flips true once it is known, so the player can seek exactly once.
 * - `report()` can be called on every timeupdate; it throttles itself.
 * - `flush()` saves immediately (pause, seek, ended, unmount, tab hidden).
 */
export function useWatchProgressTracker(meta: TrackerMeta | null) {
  const queryClient = useQueryClient();
  const userId = useAuthStore((s) => s.auth?.id);
  const metaRef = useRef(meta);
  metaRef.current = meta;

  const lastSaveRef = useRef(0);
  const mirroredRef = useRef(false);
  const lastPosRef = useRef<{ current: number; duration: number } | null>(null);
  const [state, setState] = useState<{
    key: string;
    ready: boolean;
    resumeAt: number | null;
    progress: EpisodeProgress | null;
  }>({ key: "", ready: false, resumeAt: null, progress: null });

  const episodeKey = meta ? `${meta.animeId}:${meta.episodeNumber}` : "";

  // Resolve the resume point for this episode. Uses the cached anime map when
  // available (instant) and falls back to a fetch.
  useEffect(() => {
    lastSaveRef.current = 0;
    mirroredRef.current = false;
    lastPosRef.current = null;
    if (!meta) return;
    let cancelled = false;
    const key = animeKey(meta.animeId, userId);
    const cached = queryClient.getQueryData<AnimeProgressMap>(key);

    const resolve = (map: AnimeProgressMap | undefined) => {
      if (cancelled) return;
      const progress = map?.[meta.episodeNumber] ?? null;
      setState({
        key: episodeKey,
        ready: true,
        resumeAt: getResumePosition(progress),
        progress,
      });
    };

    if (cached) {
      resolve(cached);
    } else {
      queryClient
        .fetchQuery({ queryKey: key, queryFn: () => getAnimeProgress(meta.animeId) })
        .then(resolve)
        .catch(() => resolve(undefined));
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episodeKey, userId, queryClient]);

  const persist = useCallback(
    (current: number, duration: number, keepalive = false, milestone = false) => {
      const m = metaRef.current;
      if (!m || !(duration > 0) || !Number.isFinite(current)) return;
      lastSaveRef.current = Date.now();
      const promise = saveProgress(
        {
          animeId: m.animeId,
          animeTitle: m.animeTitle,
          poster: m.poster,
          episodeNumber: m.episodeNumber,
          episodeId: m.episodeId,
          category: m.category,
          current,
          duration,
        },
        { keepalive },
      );
      // Patch the cache in place: the playlist updates without refetching.
      promise.then((stored) => {
        queryClient.setQueryData<AnimeProgressMap>(
          animeKey(m.animeId, userId),
          (prev) => ({ ...(prev ?? {}), [stored.episodeNumber]: stored }),
        );
      });
      // Legacy profile history: first save of the episode + milestones only.
      if (milestone) {
        queryClient.invalidateQueries({ queryKey: [WATCH_PROGRESS_KEY, "continue"] });
      }
      if (userId && (milestone || !mirroredRef.current)) {
        mirroredRef.current = true;
        mirrorLegacyHistory({ ...m, current, duration }).then((created) => {
          if (created) {
            queryClient.invalidateQueries({ queryKey: [GET_BOOKMARKS_KEY] });
          }
        });
      }
      return promise;
    },
    [queryClient, userId],
  );

  const report = useCallback(
    (current: number, duration: number) => {
      lastPosRef.current = { current, duration };
      // Don't create rows for accidental clicks; wait for real viewing.
      if (current < 5) return;
      if (Date.now() - lastSaveRef.current < SAVE_INTERVAL_MS) return;
      persist(current, duration);
    },
    [persist],
  );

  const flush = useCallback(
    (current?: number, duration?: number, keepalive = false) => {
      const pos =
        current !== undefined && duration !== undefined
          ? { current, duration }
          : lastPosRef.current;
      if (!pos || pos.current < 5) return;
      lastPosRef.current = pos;
      return persist(pos.current, pos.duration, keepalive, true);
    },
    [persist],
  );

  /** Immediate save without the legacy-history milestone (e.g. after a seek). */
  const saveNow = useCallback(
    (current: number, duration: number) => {
      lastPosRef.current = { current, duration };
      if (current < 5) return;
      return persist(current, duration);
    },
    [persist],
  );

  // Save when the tab is hidden or the page is being unloaded (TV home button,
  // closing the tab, app switch). keepalive lets the request finish.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") flush(undefined, undefined, true);
    };
    const onPageHide = () => flush(undefined, undefined, true);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [flush]);

  const isCurrent = state.key === episodeKey;
  return {
    ready: isCurrent && state.ready,
    resumeAt: isCurrent ? state.resumeAt : null,
    progress: isCurrent ? state.progress : null,
    report,
    saveNow,
    flush,
  };
}
