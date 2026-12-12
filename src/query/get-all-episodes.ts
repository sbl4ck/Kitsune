import { GET_ALL_EPISODES } from "@/constants/query-keys";
import { api } from "@/lib/api";
import { resolveApiEndpoint } from "@/lib/local-proxy";
import { Episode, IEpisodes } from "@/types/episodes";
import { EpisodeResponse, NextAiringEpisode } from "@/types/miruro-api";
import { useQuery } from "@tanstack/react-query";

const KNOWN_PROVIDERS = [
  "anizone",
  "reanime",
  "anikoto",
  "aniwaves",
  "animegg",
  "animenosub",
  "kaa",
  "animedunya",
  "animeonsen",
  "senshi",
  "anipm",
  "mkissa",
];

export interface IEpisodesData extends IEpisodes {
  rawResponse?: EpisodeResponse;
  availableProviders?: string[];
  nextAiringEpisode?: NextAiringEpisode | null;
}

const fetchAniListEpisodesFallback = async (
  animeId: string,
): Promise<IEpisodesData> => {
  try {
    const query = `
      query ($id: Int) {
        Media (id: $id, type: ANIME) {
          id
          episodes
          nextAiringEpisode {
            episode
            airingAt
            timeUntilAiring
          }
        }
      }
    `;
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        variables: { id: parseInt(animeId, 10) || 0 },
      }),
    });

    const json = await res.json();
    const media = json?.data?.Media;
    const totalEpCount = media?.nextAiringEpisode?.episode
      ? media.nextAiringEpisode.episode - 1
      : media?.episodes || 12;

    const episodes: Episode[] = Array.from(
      { length: totalEpCount > 0 ? totalEpCount : 12 },
      (_, i) => {
        const epNum = i + 1;
        return {
          title: `Episode ${epNum}`,
          episodeId: `${epNum}`,
          number: epNum,
          isFiller: false,
          hasSub: true,
          hasDub: false,
        };
      },
    );

    return {
      totalEpisodes: episodes.length,
      episodes,
      availableProviders: [],
      nextAiringEpisode: media?.nextAiringEpisode || null,
    };
  } catch (err) {
    console.error("AniList fallback error:", err);
    const fallbackEpisodes: Episode[] = Array.from({ length: 12 }, (_, i) => ({
      title: `Episode ${i + 1}`,
      episodeId: `${i + 1}`,
      number: i + 1,
      isFiller: false,
      hasSub: true,
      hasDub: false,
    }));
    return {
      totalEpisodes: 12,
      episodes: fallbackEpisodes,
      availableProviders: [],
    };
  }
};

const getAllEpisodes = async (animeId: string): Promise<IEpisodesData> => {
  try {
    void resolveApiEndpoint(`/episodes/${animeId}`);
    const res = await api.get<EpisodeResponse>(`/episodes/${animeId}`);
    const data: any = res.data;

    const providersMap: Record<string, any> = { ...(data.providers || {}) };
    for (const p of KNOWN_PROVIDERS) {
      if (!providersMap[p] && data[p] && !data[p].error && data[p].episodes) {
        const subLen = data[p].episodes?.sub?.length || 0;
        const dubLen = data[p].episodes?.dub?.length || 0;
        if (subLen > 0 || dubLen > 0) {
          providersMap[p] = data[p];
        }
      }
    }

    const providerNames = Object.keys(providersMap).sort((a, b) => {
      const idxA = KNOWN_PROVIDERS.indexOf(a);
      const idxB = KNOWN_PROVIDERS.indexOf(b);
      return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
    });

    // Single linear pass over every provider list. For each episode number keep
    // the first sub entry by provider priority, else the first dub entry.
    // (Long series have 1000+ episodes across a dozen providers, so the old
    // per-episode .find() scan was O(episodes^2 * providers).)
    const subEpNumbers = new Set<number>();
    const dubEpNumbers = new Set<number>();
    const firstSub = new Map<number, any>();
    const firstDub = new Map<number, any>();

    for (const pName of providerNames) {
      const pData = providersMap[pName]?.episodes;
      if (Array.isArray(pData?.sub)) {
        for (const ep of pData.sub) {
          const n = Number(ep?.number);
          subEpNumbers.add(n);
          if (!firstSub.has(n)) firstSub.set(n, ep);
        }
      }
      if (Array.isArray(pData?.dub)) {
        for (const ep of pData.dub) {
          const n = Number(ep?.number);
          dubEpNumbers.add(n);
          if (!firstDub.has(n)) firstDub.set(n, ep);
        }
      }
    }

    const allEpisodeNumbers = Array.from(
      new Set<number>([...subEpNumbers, ...dubEpNumbers]),
    )
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    const episodeList: Episode[] = allEpisodeNumbers.map((epNum) => {
      const epDetail = firstSub.get(epNum) ?? firstDub.get(epNum) ?? null;
      return {
        title: epDetail?.title || `Episode ${epNum}`,
        episodeId: epDetail?.id || `${epNum}`,
        number: epNum,
        isFiller: !!epDetail?.filler,
        hasSub: subEpNumbers.has(epNum),
        hasDub: dubEpNumbers.has(epNum),
      };
    });

    if (episodeList.length === 0) {
      return await fetchAniListEpisodesFallback(animeId);
    }

    const normalizedRawResponse: EpisodeResponse = {
      ...data,
      mappings: data.mappings || { anilistId: Number(animeId) },
      providers: providersMap,
    };

    return {
      totalEpisodes: episodeList.length,
      episodes: episodeList,
      rawResponse: normalizedRawResponse,
      availableProviders: providerNames,
      nextAiringEpisode: data.mappings?.nextAiringEpisode || null,
    };
  } catch (err) {
    console.warn(
      `Upstream /episodes API failed for animeId ${animeId}. Using AniList fallback:`,
      err,
    );
    return await fetchAniListEpisodesFallback(animeId);
  }
};

export const allEpisodesQueryOptions = (animeId: string) => ({
  queryFn: () => getAllEpisodes(animeId),
  queryKey: [GET_ALL_EPISODES, animeId],
  staleTime: 1000 * 60 * 2,
});

export const useGetAllEpisodes = (animeId: string) => {
  return useQuery({
    ...allEpisodesQueryOptions(animeId),
    enabled: !!animeId,
  });
};
