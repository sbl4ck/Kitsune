"use client";

import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { Play, RotateCcw, SkipForward } from "lucide-react";
import { IEpisodeSource } from "@/types/episodes";
import { buildStreamProxyUrl } from "@/lib/local-proxy";
import { formatSecondsToMMSS } from "@/lib/utils";
import { useWatchProgressTracker } from "@/hooks/use-watch-progress";
import {
  NativePlayRequest,
  NativeSubtitle,
  onNativePlayerEvent,
  playNatively,
  toAbsoluteUrl,
} from "@/lib/tv";

type Props = {
  episodeInfo: IEpisodeSource;
  animeInfo: { id: string; title: string; image: string };
  episodeNumber: number;
  episodeId: string;
  subOrDub: "sub" | "dub";
  autoSkip: boolean;
  hasNext: boolean;
  /** Launch immediately (e.g. arriving from "next episode"). */
  autoStart?: boolean;
  onNext: () => void;
  onError: () => void;
};

const isEnglish = (lang?: string) => {
  const l = (lang || "").toLowerCase();
  return l === "en" || l === "eng" || l.includes("english");
};

/**
 * TV playback: instead of mounting ArtPlayer + hls.js in the WebView, show a
 * focusable poster with Resume / Start over and hand the stream to the native
 * ExoPlayer. Progress events from the native side are saved through the same
 * tracker as the web player, so resume works across TV, web and mobile.
 */
export default function NativePlayerLauncher({
  episodeInfo,
  animeInfo,
  episodeNumber,
  episodeId,
  subOrDub,
  autoSkip,
  hasNext,
  autoStart,
  onNext,
  onError,
}: Props) {
  const tracker = useWatchProgressTracker(
    animeInfo.id && animeInfo.id !== "0"
      ? {
          animeId: animeInfo.id,
          animeTitle: animeInfo.title,
          poster: animeInfo.image,
          episodeNumber,
          episodeId,
          category: subOrDub,
        }
      : null,
  );
  const trackerRef = useRef(tracker);
  trackerRef.current = tracker;
  const callbacksRef = useRef({ onNext, onError });
  callbacksRef.current = { onNext, onError };
  const playButtonRef = useRef<HTMLButtonElement>(null);
  const autoStartedRef = useRef(false);

  const source = episodeInfo.sources?.[0];
  const referer = source?.referer || episodeInfo.headers?.Referer;

  const subtitles: NativeSubtitle[] = useMemo(() => {
    const tracks = (episodeInfo.subtitles ?? []).filter(
      (t) => t.url && !t.url.includes("thumbnails"),
    );
    const defaultUrl =
      tracks.find((t) => isEnglish(t.lang) && t.default)?.url ||
      tracks.find((t) => isEnglish(t.lang))?.url ||
      tracks.find((t) => t.default)?.url ||
      tracks[0]?.url;
    return tracks.map((t) => {
      const ext = t.url.split("?")[0].split("#")[0].split(".").pop()?.toLowerCase();
      return {
        url: toAbsoluteUrl(
          buildStreamProxyUrl({ url: t.url, referer, headers: source?.headers }),
        ),
        lang: t.lang || "Subtitle",
        type: ext === "srt" || ext === "ass" ? ext : "vtt",
        default: t.url === defaultUrl,
      };
    });
  }, [episodeInfo.subtitles, referer, source?.headers]);

  const launch = useCallback(
    (startPosition: number) => {
      if (!source?.url) return;
      const request: NativePlayRequest = {
        url: toAbsoluteUrl(
          buildStreamProxyUrl({
            url: source.url,
            referer,
            headers: source.headers,
            playlistKey: source.playlist_key,
          }),
        ),
        type: source.type === "mp4" ? "mp4" : "hls",
        title: animeInfo.title,
        episodeLabel: `Episode ${episodeNumber}`,
        poster: animeInfo.image,
        startPosition: Math.max(0, Math.floor(startPosition)),
        subtitles,
        showSubtitles: subOrDub === "sub",
        intro: episodeInfo.intro ?? null,
        outro: episodeInfo.outro ?? null,
        autoSkip,
        hasNext,
        animeId: animeInfo.id,
        episodeNumber,
      };
      if (!playNatively(request)) callbacksRef.current.onError();
    },
    [source, referer, animeInfo, episodeNumber, subtitles, subOrDub, episodeInfo.intro, episodeInfo.outro, autoSkip, hasNext],
  );

  // Progress coming back from the native player.
  useEffect(
    () =>
      onNativePlayerEvent((event) => {
        if (event.animeId !== animeInfo.id || event.episodeNumber !== episodeNumber) {
          return;
        }
        if (event.type === "progress") {
          trackerRef.current.report(event.current, event.duration);
          return;
        }
        trackerRef.current.flush(event.current, event.duration);
        if (event.reason === "next") callbacksRef.current.onNext();
        else if (event.reason === "error") callbacksRef.current.onError();
        else playButtonRef.current?.focus();
      }),
    [animeInfo.id, episodeNumber],
  );

  // Auto-start once the resume point is known.
  useEffect(() => {
    if (!autoStart || autoStartedRef.current || !tracker.ready) return;
    autoStartedRef.current = true;
    launch(tracker.resumeAt ?? 0);
  }, [autoStart, tracker.ready, tracker.resumeAt, launch]);

  // Land focus on the main action when the page opens.
  useEffect(() => {
    const t = window.setTimeout(() => playButtonRef.current?.focus(), 400);
    return () => window.clearTimeout(t);
  }, [episodeId]);

  const resumeAt = tracker.resumeAt;
  const watched = tracker.progress?.completed;

  return (
    <div
      className="relative w-full aspect-video max-h-[calc(100vh-150px)] rounded-xl overflow-hidden bg-black bg-cover bg-center"
      style={{ backgroundImage: `url(${animeInfo.image})` }}
    >
      <div className="absolute inset-0 bg-gradient-to-t from-black via-black/70 to-black/30" />
      <div className="relative z-10 h-full flex flex-col justify-end gap-4 p-8">
        <div>
          <p className="text-sm uppercase tracking-widest text-gray-300">
            Episode {episodeNumber} · {subOrDub.toUpperCase()}
            {watched ? " · Watched" : ""}
          </p>
          <h2 className="text-3xl font-black line-clamp-2">{animeInfo.title}</h2>
        </div>
        <div className="flex flex-wrap gap-4">
          <button
            ref={playButtonRef}
            disabled={!tracker.ready}
            onClick={() => launch(resumeAt ?? 0)}
            className="inline-flex items-center gap-2 rounded-lg bg-[#e9376b] px-6 py-3 text-lg font-bold text-white disabled:opacity-60"
          >
            <Play className="h-5 w-5 fill-current" />
            {resumeAt ? `Resume from ${formatSecondsToMMSS(resumeAt)}` : "Play"}
          </button>
          {!!resumeAt && (
            <button
              onClick={() => launch(0)}
              className="inline-flex items-center gap-2 rounded-lg bg-white/15 px-6 py-3 text-lg font-semibold text-white"
            >
              <RotateCcw className="h-5 w-5" />
              Start over
            </button>
          )}
          {hasNext && (
            <button
              onClick={onNext}
              className="inline-flex items-center gap-2 rounded-lg bg-white/15 px-6 py-3 text-lg font-semibold text-white"
            >
              <SkipForward className="h-5 w-5" />
              Next episode
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
