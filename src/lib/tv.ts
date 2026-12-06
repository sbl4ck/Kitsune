/**
 * Android TV integration.
 *
 * The Kitsune TV APK hosts this web app in a WebView and injects a
 * `window.KitsuneNative` bridge. When present we:
 *   - switch the UI into "TV mode" (D-pad navigation, focus rings, no heavy
 *     effects),
 *   - hand video playback to the native ExoPlayer (hardware decoding, far
 *     smoother than hls.js inside a WebView on TV boxes),
 *   - receive playback progress back through `kitsune-native` DOM events so
 *     it can be stored in PocketBase like any other session.
 *
 * TV mode can also be forced in a regular browser for testing with `?tv=1`
 * (and turned off again with `?tv=0`).
 */

export interface NativeSubtitle {
  url: string;
  lang: string;
  /** "vtt" | "srt" | "ass" */
  type: string;
  default?: boolean;
}

export interface NativePlayRequest {
  url: string;
  type: "hls" | "mp4";
  title: string;
  episodeLabel: string;
  poster?: string;
  startPosition: number;
  subtitles: NativeSubtitle[];
  showSubtitles: boolean;
  intro?: { start: number; end: number } | null;
  outro?: { start: number; end: number } | null;
  autoSkip: boolean;
  hasNext: boolean;
  animeId: string;
  episodeNumber: number;
}

export type NativePlayerEvent =
  | {
      type: "progress";
      animeId: string;
      episodeNumber: number;
      current: number;
      duration: number;
    }
  | {
      type: "closed";
      animeId: string;
      episodeNumber: number;
      current: number;
      duration: number;
      /** "back" = user exited, "next" = play next episode, "error" = playback failed */
      reason: "back" | "next" | "error";
    };

interface KitsuneNativeBridge {
  play(requestJson: string): void;
  getVersion(): string;
  openSettings(): void;
  exitApp(): void;
}

declare global {
  interface Window {
    KitsuneNative?: KitsuneNativeBridge;
  }
}

export const NATIVE_EVENT = "kitsune-native";
const TV_FLAG_KEY = "kitsune_tv_mode";

export const hasNativeBridge = (): boolean =>
  typeof window !== "undefined" && typeof window.KitsuneNative?.play === "function";

let tvModeCache: boolean | null = null;

export function isTvMode(): boolean {
  if (typeof window === "undefined") return false;
  if (tvModeCache !== null) return tvModeCache;

  const param = new URLSearchParams(window.location.search).get("tv");
  if (param === "1") localStorage.setItem(TV_FLAG_KEY, "1");
  if (param === "0") localStorage.removeItem(TV_FLAG_KEY);

  tvModeCache =
    hasNativeBridge() ||
    /KitsuneTV/i.test(navigator.userAgent) ||
    localStorage.getItem(TV_FLAG_KEY) === "1";
  return tvModeCache;
}

export function playNatively(request: NativePlayRequest): boolean {
  if (!hasNativeBridge()) return false;
  try {
    window.KitsuneNative!.play(JSON.stringify(request));
    return true;
  } catch (err) {
    console.error("[tv] native player failed to start", err);
    return false;
  }
}

export function onNativePlayerEvent(
  handler: (event: NativePlayerEvent) => void,
): () => void {
  const listener = (e: Event) => handler((e as CustomEvent<NativePlayerEvent>).detail);
  window.addEventListener(NATIVE_EVENT, listener);
  return () => window.removeEventListener(NATIVE_EVENT, listener);
}

/** Absolute URL; the native player cannot resolve app-relative paths. */
export const toAbsoluteUrl = (url: string) =>
  new URL(url, window.location.origin).toString();
