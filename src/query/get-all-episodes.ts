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
    const endpointUrl = await resolveApiEndpoint(`/episodes/${animeId}`);
    const res = endpointUrl.startsWith("http")
      ? await fetch(endpointUrl).then(async (r) => ({ data: await r.json() }))
      : await api.get<EpisodeResponse>(`/episodes/${animeId}`);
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

    // Index every provider's episodes by number once (O(total episodes)).
    // The previous nested .find() scan was O(episodes x providers x episodes),
    // which froze the UI for long-running series (1000+ episodes).
    type RawEp = { id: string; number: number | string; title?: string; filler?: boolean };
    const subEpNumbers = new Set<number>();
    const dubEpNumbers = new Set<number>();
    const subByProvider: Map<number, RawEp>[] = [];
    const dubByProvider: Map<number, RawEp>[] = [];

    for (const pName of providerNames) {
      const pData = providersMap[pName]?.episodes;
      const subMap = new Map<number, RawEp>();
      const dubMap = new Map<number, RawEp>();
      for (const ep of (pData?.sub ?? []) as RawEp[]) {
        const n = Number(ep.number);
        subEpNumbers.add(n);
        if (!subMap.has(n)) subMap.set(n, ep);
      }
      for (const ep of (pData?.dub ?? []) as RawEp[]) {
        const n = Number(ep.number);
        dubEpNumbers.add(n);
        if (!dubMap.has(n)) dubMap.set(n, ep);
      }
      subByProvider.push(subMap);
      dubByProvider.push(dubMap);
    }

    const allEpisodeNumbers = Array.from(
      new Set<number>([...subEpNumbers, ...dubEpNumbers]),
    )
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    const episodeList: Episode[] = allEpisodeNumbers.map((epNum) => {
      // Same precedence as before: first provider with a sub wins; otherwise
      // the first provider (in priority order) that has a dub.
      let epDetail: RawEp | null = null;
      for (let i = 0; i < providerNames.length; i++) {
        const subMatch = subByProvider[i].get(epNum);
        if (subMatch) {
          epDetail = subMatch;
          break;
        }
        const dubMatch = dubByProvider[i].get(epNum);
        if (dubMatch && !epDetail) epDetail = dubMatch;
      }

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

export const useGetAllEpisodes = (animeId: string) => {
  return useQuery({
    queryFn: () => getAllEpisodes(animeId),
    queryKey: [GET_ALL_EPISODES, animeId],
    enabled: !!animeId,
  });
};
