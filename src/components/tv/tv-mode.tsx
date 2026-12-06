"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { isTvMode } from "@/lib/tv";
import { focusFirst, installSpatialNavigation } from "@/lib/spatial-navigation";

/**
 * Enables the TV experience when running inside the Kitsune TV app (or with
 * `?tv=1`): adds the `tv-mode` class used by globals.css for focus rings and
 * lighter visuals, and installs D-pad spatial navigation.
 */
export default function TvMode() {
  const pathname = usePathname();

  useEffect(() => {
    if (!isTvMode()) return;
    document.documentElement.classList.add("tv-mode");
    const uninstall = installSpatialNavigation();
    return () => {
      uninstall();
      document.documentElement.classList.remove("tv-mode");
    };
  }, []);

  // After client-side navigation, put focus on the new page's content.
  useEffect(() => {
    if (!isTvMode()) return;
    const t = window.setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !document.body.contains(active)) {
        focusFirst();
      }
    }, 350);
    return () => window.clearTimeout(t);
  }, [pathname]);

  return null;
}
