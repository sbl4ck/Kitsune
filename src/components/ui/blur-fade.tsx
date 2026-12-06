"use client";

import { useEffect, useRef, useState } from "react";
import { motion, useInView, UseInViewOptions, Variants } from "framer-motion";
import { isTvMode } from "@/lib/tv";

type MarginType = UseInViewOptions["margin"];

interface BlurFadeProps {
  children: React.ReactNode;
  className?: string;
  variant?: {
    hidden: { y: number };
    visible: { y: number };
  };
  duration?: number;
  delay?: number;
  yOffset?: number;
  inView?: boolean;
  inViewMargin?: MarginType;
  /** Kept for API compatibility; blur is no longer animated (too costly). */
  blur?: string;
}

const MAX_STAGGER = 0.3;

/**
 * Fade/slide-in on first appearance.
 *
 * Performance notes:
 * - Animates only `opacity` and `transform`, which stay on the compositor.
 *   The previous `filter: blur()` animation forced a repaint of every card on
 *   every frame and was the main cause of jank when scrolling long grids.
 * - The stagger delay is capped so cards deep in a grid don't wait seconds.
 * - In TV mode, or with prefers-reduced-motion, children render directly
 *   with no observers or animation at all.
 */
export default function BlurFade({
  children,
  className,
  variant,
  duration = 0.3,
  delay = 0,
  yOffset = 6,
  inView = false,
  inViewMargin = "-50px",
}: BlurFadeProps) {
  const [staticRender, setStaticRender] = useState(false);

  useEffect(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce || isTvMode()) setStaticRender(true);
  }, []);

  if (staticRender) return <div className={className}>{children}</div>;

  return (
    <AnimatedFade
      className={className}
      variant={variant}
      duration={duration}
      delay={delay}
      yOffset={yOffset}
      inView={inView}
      inViewMargin={inViewMargin}
    >
      {children}
    </AnimatedFade>
  );
}

function AnimatedFade({
  children,
  className,
  variant,
  duration,
  delay,
  yOffset,
  inView,
  inViewMargin,
}: Required<Omit<BlurFadeProps, "blur" | "className" | "variant">> & {
  className?: string;
  variant?: BlurFadeProps["variant"];
}) {
  const ref = useRef(null);
  const inViewResult = useInView(ref, { once: true, margin: inViewMargin });
  const isInView = !inView || inViewResult;
  const defaultVariants: Variants = {
    hidden: { y: yOffset, opacity: 0 },
    visible: { y: 0, opacity: 1 },
  };
  return (
    <motion.div
      ref={ref}
      initial="hidden"
      animate={isInView ? "visible" : "hidden"}
      variants={variant || defaultVariants}
      transition={{
        delay: 0.02 + Math.min(delay, MAX_STAGGER),
        duration,
        ease: "easeOut",
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
