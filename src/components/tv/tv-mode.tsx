"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { isTvMode } from "@/lib/tv";
import {
  handleTvBack,
  installSpatialNavigation,
  placeFocusAfterNavigation,
} from "@/lib/spatial-navigation";

declare global {
  interface Window {
    /** Called by the Kitsune TV app on Back; true = handled by the page. */
    __kitsuneTvBack?: () => boolean;
  }
}

/**
 * Enables the TV experience when running inside the Kitsune TV app (or with
 * `?tv=1`): adds the `tv-mode` class used by globals.css for focus rings and
 * lighter visuals, installs D-pad spatial navigation and places focus on each
 * page's content.
 */
export default function TvMode() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();

  useEffect(() => {
    if (!isTvMode()) return;
    document.documentElement.classList.add("tv-mode");
    const uninstall = installSpatialNavigation();
    window.__kitsuneTvBack = handleTvBack;
    return () => {
      uninstall();
      delete window.__kitsuneTvBack;
      document.documentElement.classList.remove("tv-mode");
    };
  }, []);

  // On first load and after every navigation, put focus on the page's content
  // (or back on the item this page was left from).
  useEffect(() => {
    if (!isTvMode()) return;
    return placeFocusAfterNavigation();
  }, [pathname, search]);

  return null;
}
