"use client";

import React, {
  useEffect,
  useRef,
  useMemo,
  useState,
  HTMLAttributes,
} from "react";
import Artplayer from "artplayer";
import type { Option } from "artplayer";
import Hls from "hls.js";

// Helper functions and types (keep or import from your types file)
import { IEpisodeServers, IEpisodeSource, IEpisodes } from "@/types/episodes"; // Adjust path as needed
import loadingImage from "@/assets/genkai.gif"; // Adjust path as needed
import artplayerPluginHlsControl from "artplayer-plugin-hls-control";
import artplayerPluginAmbilight from "artplayer-plugin-ambilight";
import { cn, formatSecondsToMMSS } from "@/lib/utils";
import { buildStreamProxyUrl } from "@/lib/local-proxy";
import { useWatchProgressTracker } from "@/hooks/use-watch-progress";
import { isTvMode } from "@/lib/tv";
import Image from "next/image";

/** Device can afford the ambilight canvas effect (it redraws ~10x/s). */
const canAffordAmbilight = () =>
  typeof navigator !== "undefined" &&
  !isTvMode() &&
  (navigator.hardwareConcurrency ?? 4) > 4 &&
  !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** hls.js tuning: steady buffering without hoarding memory on TVs/phones. */
const HLS_CONFIG: Partial<Hls["config"]> = {
  enableWorker: true,
  lowLatencyMode: false,
  backBufferLength: 30,
  maxBufferLength: 30,
  maxMaxBufferLength: 60,
  maxBufferSize: 60 * 1000 * 1000,
  capLevelToPlayerSize: true,
  startFragPrefetch: true,
  fragLoadingMaxRetry: 4,
  manifestLoadingMaxRetry: 3,
  levelLoadingMaxRetry: 3,
};

// --- Define Props for the Combined Player ---
interface ArtPlayerProps extends HTMLAttributes<HTMLDivElement> {
  episodeInfo: IEpisodeSource; // Source info including URLs, tracks, intro/outro
  animeInfo: { title: string; image: string; id: string }; // Basic anime info for poster etc.
  subOrDub: "sub" | "dub"; // Use literal type for clarity
  episodes?: IEpisodes; // Optional: If needed for playlist features later
  getInstance?: (art: Artplayer) => void; // Callback to get the instance
  autoSkip?: boolean;
  serversData: IEpisodeServers;
  onError?: () => void;
}

// --- Helper to generate highlights ---
interface HighlightPoint {
  time: number;
  text: string;
}
// One marker at each edge of the range. (Previously one marker per second,
// i.e. ~180 DOM nodes on the progress bar for a typical intro + outro.)
const generateHighlights = (
  start: number | undefined | null,
  end: number | undefined | null,
  label: string,
): HighlightPoint[] => {
  if (start == null || end == null || start >= end) return [];
  return [
    { time: Math.floor(start), text: `${label} start` },
    ...(end > 0 ? [{ time: Math.floor(end), text: `${label} end` }] : []),
  ];
};

// --- The Combined ArtPlayer Component ---
function KitsunePlayer({
  episodeInfo,
  animeInfo,
  subOrDub,
  getInstance,
  autoSkip = true,
  serversData,
  onError,
  ...rest // Spread other div attributes like className, id, etc.
}: ArtPlayerProps): React.JSX.Element {
  const artContainerRef = useRef<HTMLDivElement>(null); // Ref for the mounting div
  const artInstanceRef = useRef<Artplayer | null>(null); // Ref for the ArtPlayer instance
  const hlsInstanceRef = useRef<Hls | null>(null); // Ref for the Hls.js instance

  const isAutoSkipEnabledRef = useRef<boolean>(autoSkip);
  const animeInfoRef = useRef(animeInfo);
  const serversDataRef = useRef(serversData);
  animeInfoRef.current = animeInfo;
  serversDataRef.current = serversData;

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // --- Watch progress (PocketBase + local mirror) ---
  const episodeNumber = parseInt(serversData.episodeNo, 10) || 1;
  const trackerMeta = useMemo(
    () =>
      animeInfo.id && animeInfo.id !== "0"
        ? {
            animeId: String(animeInfo.id),
            animeTitle: animeInfo.title,
            poster: animeInfo.image,
            episodeNumber,
            episodeId: serversData.episodeId,
            category: subOrDub,
          }
        : null,
    [animeInfo.id, animeInfo.title, animeInfo.image, episodeNumber, serversData.episodeId, subOrDub],
  );
  const tracker = useWatchProgressTracker(trackerMeta);
  const trackerRef = useRef(tracker);
  trackerRef.current = tracker;
  const resumeAppliedRef = useRef(false);
  const playerReadyRef = useRef(false);

  /** Seek to the saved position exactly once, whenever both sides are ready. */
  const applyResume = React.useCallback(() => {
    const art = artInstanceRef.current;
    const t = trackerRef.current;
    if (resumeAppliedRef.current || !art || !playerReadyRef.current || !t.ready) return;
    resumeAppliedRef.current = true;
    const at = t.resumeAt;
    if (at && (!art.duration || at < art.duration - 5) && art.currentTime < 5) {
      art.seek = at;
      art.notice.show = `Resumed from ${formatSecondsToMMSS(at)}`;
    }
  }, []);

  useEffect(() => {
    applyResume();
  }, [tracker.ready, tracker.resumeAt, applyResume]);

  // --- Construct Stream URI via active HLS proxy (/api/proxy or local companion) ---
  const firstSource = episodeInfo?.sources?.[0];
  const uri = useMemo(() => {
    if (!firstSource?.url) return null;
    return buildStreamProxyUrl({
      url: firstSource.url,
      referer: firstSource.referer || episodeInfo?.headers?.Referer,
      headers: firstSource.headers,
      playlistKey: firstSource.playlist_key,
    });
  }, [firstSource, episodeInfo]);

  const skipTimesRef = useRef<{
    introStart?: number;
    introEnd?: number;
    validIntro: boolean;
    outroStart?: number;
    outroEnd?: number;
    validOutro: boolean;
  }>({ validIntro: false, validOutro: false });

  // --- Effect for Player Initialization and Cleanup ---
  useEffect(() => {
    // Wait for container ref and valid URI
    if (!artContainerRef.current || !uri) {
      // Clean up previous instances if URI becomes invalid or ref detach
      if (hlsInstanceRef.current) {
        hlsInstanceRef.current.destroy();
        hlsInstanceRef.current = null;
      }
      if (artInstanceRef.current) {
        artInstanceRef.current.destroy(true);
        artInstanceRef.current = null;
      }
      return;
    }

    // Make sure start/end are valid numbers before creating range
    const introStart = episodeInfo?.intro?.start;
    const introEnd = episodeInfo?.intro?.end;
    skipTimesRef.current.validIntro =
      typeof introStart === "number" &&
      typeof introEnd === "number" &&
      introStart < introEnd;
    skipTimesRef.current.introStart = introStart;
    skipTimesRef.current.introEnd = introEnd;

    const outroStart = episodeInfo?.outro?.start;
    const outroEnd = episodeInfo?.outro?.end; // Use let for potential modification
    skipTimesRef.current.validOutro =
      typeof outroStart === "number" &&
      typeof outroEnd === "number" &&
      outroStart < outroEnd; // Adjust condition if needed
    skipTimesRef.current.outroStart = outroStart;
    skipTimesRef.current.outroEnd = outroEnd; // Store the raw value

    // Subtitle Track Selector Options - prioritize English as default
    const isEnglish = (lang?: string) => {
      const l = (lang || "").toLowerCase();
      return l === "en" || l === "eng" || l.includes("english");
    };

    const validSubtitles = (episodeInfo?.subtitles ?? []).filter(
      (track) => track.url && !track.url.includes("thumbnails"),
    );

    const defaultTrack =
      validSubtitles.find((t) => isEnglish(t.lang) && t.default)?.url ||
      validSubtitles.find((t) => isEnglish(t.lang))?.url ||
      validSubtitles.find((t) => t.default)?.url ||
      validSubtitles[0]?.url;

    const defaultTrackObj = validSubtitles.find((t) => t.url === defaultTrack);
    const defaultTrackTitle = defaultTrackObj?.lang || (validSubtitles.length > 0 ? "English" : "Off");

    const defaultTrackProxyUrl = defaultTrack
      ? buildStreamProxyUrl({
          url: defaultTrack,
          referer: firstSource?.referer || episodeInfo?.headers?.Referer,
          headers: firstSource?.headers,
        })
      : undefined;

    const trackOptions: any = validSubtitles.map((track) => ({
      default: track.url === defaultTrack,
      html: track.lang || "Subtitle",
      url: track.url,
    }));

    const defaultTrackExt = defaultTrack
      ? defaultTrack.split("?")[0].split("#")[0].split(".").pop()?.toLowerCase()
      : "vtt";
    const defaultTrackType =
      defaultTrackExt === "srt" || defaultTrackExt === "ass" ? defaultTrackExt : "vtt";

    // Direct Subtitle Option based on subOrDub
    const subtitleConfig: Option["subtitle"] =
      subOrDub === "sub" && defaultTrackProxyUrl
        ? {
            url: defaultTrackProxyUrl,
            type: defaultTrackType,
            style: {
              color: "#FFFFFF",
              fontSize: "22px",
              textShadow: "2px 2px 4px rgba(0,0,0,0.8)",
            },
            encoding: "utf-8",
            escape: false,
          }
        : {};

    const manualSkipControl = {
      name: "manual-skip", // Unique name
      position: "right", // Place near other controls
      html: `
                <div style="display: flex; align-items: center; gap: 4px; padding: 0 6px;">
                    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/></svg>
                    <span class="art-skip-text">Skip</span>
                </div>
            `, // Icon + Text (use a class for text if needed)
      tooltip: "Skip", // Initial tooltip
      style: {
        display: "none", // Start hidden
        cursor: "pointer",
        borderRadius: "4px",
        marginRight: "10px", // Space from toggle
        padding: "3px 0", // Adjust padding for vertical centering
      },
      click: function(controlItem: any) {
        const art = artInstanceRef.current;
        if (!art) return;
        const { introEnd, outroStart, outroEnd, validIntro, validOutro } =
          skipTimesRef.current;
        const currentTime = art.currentTime;
        const duration = art.duration;

        let seekTarget: number | null = null;
        const resolvedOutroEnd =
          validOutro && outroEnd === 0 && duration > 0 ? duration : outroEnd;

        if (
          validIntro &&
          typeof introEnd === "number" &&
          currentTime >= skipTimesRef.current.introStart! &&
          currentTime < introEnd
        ) {
          seekTarget = introEnd;
        } else if (
          validOutro &&
          typeof outroStart === "number" &&
          typeof resolvedOutroEnd === "number" &&
          currentTime >= outroStart &&
          currentTime < resolvedOutroEnd
        ) {
          // Seek slightly before end if target is duration
          seekTarget =
            resolvedOutroEnd === duration ? duration - 0.1 : resolvedOutroEnd;
        }

        if (typeof seekTarget === "number") {
          art.seek = Math.min(seekTarget, duration); // Seek
        }

        // Hide the button immediately after click
        if (controlItem.style) controlItem.style.display = "none";
      },
    };

    let currentHlsInstanceForCleanup: Hls | null = null;

    // Combine All Options
    const finalOptions: Option = {
      container: artContainerRef.current,
      url: uri,
      type: firstSource?.type === "mp4" ? "mp4" : "m3u8",
      customType: {
        m3u8: (
          videoElement: HTMLMediaElement,
          url: string,
          artPlayerInstance: Artplayer,
        ) => {
          if (Hls.isSupported()) {
            // Destroy previous HLS instance if attached to this player
            if (hlsInstanceRef.current) {
              hlsInstanceRef.current.destroy();
            }
            const hls = new Hls(HLS_CONFIG);
            hls.loadSource(url);
            hls.attachMedia(videoElement);
            // Try to recover once per error type before giving up on the
            // provider; most fatal errors are transient network/decoder hiccups.
            let recoveredNetwork = false;
            let recoveredMedia = false;
            hls.on(Hls.Events.ERROR, (event, data) => {
              if (!data.fatal) return;
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !recoveredNetwork) {
                recoveredNetwork = true;
                hls.startLoad();
                return;
              }
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
                recoveredMedia = true;
                hls.recoverMediaError();
                return;
              }
              console.error("Fatal HLS error encountered:", data);
              onErrorRef.current?.();
            });
            hlsInstanceRef.current = hls; // Store ref
            currentHlsInstanceForCleanup = hls; // Store for cleanup
            // Make sure HLS instance is destroyed when ArtPlayer instance is destroyed
            artPlayerInstance.on("destroy", () => {
              if (hlsInstanceRef.current === hls) {
                hls.destroy();
                hlsInstanceRef.current = null;
                currentHlsInstanceForCleanup = null;
              }
            });
          } else if (
            videoElement.canPlayType("application/vnd.apple.mpegurl")
          ) {
            videoElement.src = url; // Fallback for Safari native HLS
          } else {
            artPlayerInstance.notice.show =
              "HLS playback is not supported on your browser.";
          }
        },
      },
      plugins: [
        artplayerPluginHlsControl({
          // Configure HLS controls
          quality: {
            control: true,
            setting: true,
            getName: (level: { height?: number; bitrate?: number }) =>
              level.height ? `${level.height}P` : "Auto", // Type level
            title: "Quality",
            auto: "Auto",
          },
          audio: {
            control: true,
            setting: true,
            getName: (track: { name?: string }) => track.name ?? "Unknown", // Type track
            title: "Audio",
            auto: "Auto",
          },
        }),
        ...(canAffordAmbilight()
          ? [
              artplayerPluginAmbilight({
                blur: "30",
                opacity: 0.8,
                frequency: 10,
                duration: 0.3,
                zIndex: -1,
              }),
            ]
          : []),
      ],
      settings: [
        // Configure settings panel items
        {
          width: 250,
          html: "Subtitle",
          tooltip: defaultTrackTitle,
          selector: [
            {
              html: "Display",
              tooltip: subOrDub === "sub" ? "Hide" : "Show", // Initial state based on prop
              switch: subOrDub === "sub", // Switch is ON if sub
              onSwitch: function(item) {
                const showSubtitle = !item.switch; // The new state
                art.subtitle.show = showSubtitle;
                item.tooltip = showSubtitle ? "Hide" : "Show";
                console.log(`Subtitle display set to: ${showSubtitle}`);
                return showSubtitle; // Return the new switch state
              },
            },
            ...trackOptions, // Add subtitle track choices
          ],
          onSelect: async function(item: any) {
            if (item.url && typeof item.url === "string") {
              const proxiedUrl = buildStreamProxyUrl({
                url: item.url,
                referer: firstSource?.referer || episodeInfo?.headers?.Referer,
                headers: firstSource?.headers,
              });
              const cleanUrl = item.url.split("?")[0].split("#")[0];
              const ext = cleanUrl.split(".").pop()?.toLowerCase();
              const subType = ext === "srt" || ext === "ass" ? ext : "vtt";

              art.subtitle.show = true;
              await art.subtitle.switch(proxiedUrl, {
                name: item.html,
                type: subType,
                escape: false,
                encoding: "utf-8",
              });
              return item.html ?? "Subtitle";
            }
            return item.html ?? "Subtitle";
          },
        },
      ],
      controls: [manualSkipControl],
      highlight: [
        ...generateHighlights(
          episodeInfo?.intro?.start,
          episodeInfo?.intro?.end,
          "Intro",
        ),
        ...generateHighlights(
          episodeInfo?.outro?.start,
          episodeInfo?.outro?.end,
          "Outro",
        ),
      ],
      poster: animeInfo.image,
      volume: 0.8,
      isLive: false,
      muted: false,
      autoplay: false,
      autoOrientation: true,
      pip: true,
      autoSize: false,
      autoMini: false,
      screenshot: true,
      setting: true,
      loop: false,
      flip: false,
      playbackRate: true,
      aspectRatio: true,
      fullscreen: true,
      fullscreenWeb: true,
      subtitleOffset: true,
      miniProgressBar: false,
      mutex: true,
      backdrop: true,
      playsInline: true,
      autoPlayback: true,
      airplay: true,
      theme: "#F5316F",
      moreVideoAttr: { crossOrigin: "anonymous" },
      subtitle: subtitleConfig,
      icons: {
        loading: `<img width="60" height="60" src="${loadingImage.src}">`,
      },
    };

    // --- Initialize ArtPlayer ---
    const art = new Artplayer(finalOptions);
    artInstanceRef.current = art;

    // --- Skip Logic Handler ---
    const handleTimeUpdate = () => {
      const art = artInstanceRef.current;
      if (!art || art.loading.show) return;

      if (art.subtitle?.show) {
        (art.subtitle as any).update();
      }

      const currentTime = art.currentTime;
      const duration = art.duration;
      const {
        introStart,
        introEnd,
        validIntro,
        outroStart,
        outroEnd,
        validOutro,
      } = skipTimesRef.current; // Use ref

      const resolvedOutroEnd =
        validOutro && outroEnd === 0 && duration > 0 ? duration : outroEnd;
      const inIntro =
        validIntro &&
        typeof introStart === "number" &&
        typeof introEnd === "number" &&
        currentTime >= introStart &&
        currentTime < introEnd;
      const inOutro =
        validOutro &&
        typeof outroStart === "number" &&
        typeof resolvedOutroEnd === "number" &&
        currentTime >= outroStart &&
        currentTime < resolvedOutroEnd;

      // Get the manual skip control instance *once* per update
      const manualSkip = art.controls["manual-skip"]; // Access by name

      if (isAutoSkipEnabledRef.current) {
        // Auto Skip Logic
        if (manualSkip?.style?.display !== "none") {
          // Ensure manual button is hidden
          if (manualSkip?.style) manualSkip.style.display = "none";
        }
        if (inIntro && typeof introEnd === "number") {
          art.seek = introEnd;
        } else if (inOutro && typeof resolvedOutroEnd === "number") {
          const seekTarget =
            resolvedOutroEnd === duration ? duration - 0.1 : resolvedOutroEnd;
          art.seek = Math.min(seekTarget, duration);
        }
      } else {
        // Manual Skip Button Logic
        if (!manualSkip) return; // Guard if control not found

        if (inIntro || inOutro) {
          // Show the button
          if (manualSkip.style?.display === "none") {
            if (manualSkip.style) manualSkip.style.display = "inline-flex";
          }
          // Update text/tooltip
          const skipText = inIntro ? "Intro" : "Outro";
          const textElement = manualSkip.querySelector(".art-skip-text");
          if (textElement && textElement.textContent !== `Skip ${skipText}`) {
            textElement.textContent = `Skip ${skipText}`;
          }
        } else {
          // Hide the button
          if (manualSkip.style?.display !== "none") {
            if (manualSkip.style) manualSkip.style.display = "none";
          }
        }
      }

      // --- Watch Progress Tracking (self-throttled) ---
      if (duration > 0) trackerRef.current.report(currentTime, duration);
    };

    // --- Event Listeners ---
    art.on("ready", () => {
      try {
        Object.defineProperty(art.subtitle, "textTrack", {
          configurable: true,
          get: () =>
            art.template.$track?.track ||
            art.template.$video?.textTracks?.[0],
        });
      } catch (e) {
        void e;
      }

      if (subOrDub === "sub" && defaultTrackProxyUrl) {
        art.subtitle.show = true;
      }

      art.subtitle.style({
        fontSize: Math.max(14, Math.min(32, art.height * 0.04)) + "px",
      });
      // --- Resume from saved progress ---
      playerReadyRef.current = true;
      applyResume();
    });

    art.on("resize", () => {
      if (!artInstanceRef.current) return;
      const newSize = Math.max(
        14,
        Math.min(32, artInstanceRef.current.height * 0.04),
      );
      artInstanceRef.current.subtitle.style({ fontSize: `${newSize}px` });
    });

    art.on("error", (error, reconnectTime) => {
      console.error(
        "ArtPlayer Error:",
        error,
        "Reconnect attempt:",
        reconnectTime,
      );
      onErrorRef.current?.();
    });

    art.on("video:timeupdate", handleTimeUpdate);

    const handlePauseOrEnd = () => {
      const art = artInstanceRef.current;
      if (!art || !(art.duration > 0)) return;
      trackerRef.current.flush(art.currentTime, art.duration);
    };
    const handleSeeked = () => {
      const art = artInstanceRef.current;
      if (!art || !(art.duration > 0)) return;
      trackerRef.current.saveNow(art.currentTime, art.duration);
    };
    art.on("video:pause", handlePauseOrEnd);
    art.on("video:ended", handlePauseOrEnd);
    art.on("video:seeked", handleSeeked);

    // --- Callback for Parent ---
    if (getInstance && typeof getInstance === "function") {
      getInstance(art);
    }

    // --- Cleanup Function ---
    return () => {
      const art = artInstanceRef.current;
      const hls = hlsInstanceRef.current;

      if (hls) {
        if (hls.media) {
          hls.detachMedia();
        }
        hls.destroy();
        hlsInstanceRef.current = null;
      }

      if (art && art.duration > 0) {
        trackerRef.current.flush(art.currentTime, art.duration);
      }
      playerReadyRef.current = false;
      resumeAppliedRef.current = false;

      if (art) {
        art.off("video:pause", handlePauseOrEnd);
        art.off("video:seeked", handleSeeked);
        art.off("video:ended", handlePauseOrEnd);
        art.off("video:timeupdate", handleTimeUpdate);

        art.pause();

        if (art.video) {
          art.video.removeAttribute("src");
          art.video.load();
        }

        if (currentHlsInstanceForCleanup) {
          currentHlsInstanceForCleanup.destroy();
          if (hlsInstanceRef.current === currentHlsInstanceForCleanup) {
            hlsInstanceRef.current = null;
          }
          currentHlsInstanceForCleanup = null;
        } else if (hlsInstanceRef.current) {
          hlsInstanceRef.current.destroy();
          hlsInstanceRef.current = null;
        }

        art.destroy(true);
        if (artInstanceRef.current === art) {
          artInstanceRef.current = null;
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, subOrDub]);

  // --- Render ---
  return (
    <div
      className={cn(
        "relative w-full h-auto aspect-video  min-h-[20vh] sm:min-h-[30vh] md:min-h-[40vh] lg:min-h-[60vh] max-h-[500px] lg:max-h-[calc(100vh-150px)] bg-black overflow-hidden", // Added relative and overflow-hidden
        rest.className ?? "",
      )}
    >
      <div ref={artContainerRef} className="w-full h-full">
        {!uri && (
          <div
            className="w-full h-full flex items-center justify-center bg-cover bg-center"
            style={{ backgroundImage: `url(${animeInfo.image})` }}
          >
            <Image
              width="60"
              height="60"
              src={loadingImage.src}
              alt="Loading..."
            />
          </div>
        )}
      </div>
    </div>
  );
}

export default KitsunePlayer;
