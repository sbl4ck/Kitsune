import { useState, useEffect } from "react";
import { IWatchedAnime } from "@/types/watched-anime";
import { WatchHistory } from "./use-get-bookmark";

// Legacy (pre-v3) local watch history. Parsed once and shared by every card,
// instead of each episode card JSON-parsing localStorage on mount.
let legacyRaw: string | null | undefined;
let legacyParsed: IWatchedAnime[] = [];

function readLegacyWatched(): IWatchedAnime[] {
  if (typeof window === "undefined") return [];
  const raw = localStorage.getItem("watched");
  if (raw === legacyRaw) return legacyParsed;
  legacyRaw = raw;
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) {
      localStorage.removeItem("watched");
      legacyParsed = [];
    } else {
      legacyParsed = parsed;
    }
  } catch {
    legacyParsed = [];
  }
  return legacyParsed;
}

export const useHasAnimeWatched = (
  animeId: string,
  episodeId?: string,
  watchedEpisodes?: WatchHistory[],
  episodeNumber?: number,
) => {
  const [hasWatchedAnime, setHasWatchedAnime] = useState(false);
  const [hasWatchedEpisode, setHasWatchedEpisode] = useState(false);
  const hasRemoteHistory = !!watchedEpisodes && watchedEpisodes.length > 0;

  useEffect(() => {
    if (hasRemoteHistory) return;
    const anime = readLegacyWatched().find(
      (watchedAnime) => watchedAnime?.anime?.id === animeId,
    );
    setHasWatchedAnime(!!anime);
    setHasWatchedEpisode(
      !!anime && !!episodeId && anime.episodes.includes(episodeId),
    );
  }, [animeId, episodeId, hasRemoteHistory]);

  if (hasRemoteHistory && (episodeId || episodeNumber !== undefined)) {
    const episodeWatched = watchedEpisodes!.some(
      (episode) =>
        (episodeId && episode.episodeId === episodeId) ||
        (episodeNumber !== undefined &&
          Number(episode.episodeNumber) === Number(episodeNumber)),
    );
    return { hasWatchedAnime: true, hasWatchedEpisode: episodeWatched };
  }

  return { hasWatchedAnime, hasWatchedEpisode };
};
