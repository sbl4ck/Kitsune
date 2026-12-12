import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

interface BlurFadeProps {
  children: ReactNode;
  className?: string;
  /** Seconds before the fade starts. Capped so long grids never feel sluggish. */
  delay?: number;
  duration?: number;
  /** Kept for API compatibility; the fade always runs on mount. */
  inView?: boolean;
}

/**
 * Lightweight entrance fade. A pure CSS animation of opacity/transform runs on
 * the compositor; the previous framer-motion version animated `filter: blur()`
 * and attached an IntersectionObserver to every card, which caused jank while
 * scrolling long grids on low-end devices.
 */
export default function BlurFade({
  children,
  className,
  delay = 0,
  duration = 0.35,
}: BlurFadeProps) {
  const style = {
    animationDelay: `${Math.min(delay, 0.35)}s`,
    animationDuration: `${duration}s`,
  } as CSSProperties;
  return (
    <div className={cn("kitsune-fade-up", className)} style={style}>
      {children}
    </div>
  );
}
