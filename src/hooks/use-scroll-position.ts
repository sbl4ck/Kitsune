import { useEffect, useState } from "react";

/**
 * Returns true once the page is scrolled past `threshold` pixels.
 * Only re-renders when that boolean flips (the old hook stored x/y and
 * re-rendered its consumer on every scroll event).
 */
export const useIsScrolled = (threshold = 0): boolean => {
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const next = window.scrollY > threshold;
      setScrolled((prev) => (prev === next ? prev : next));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [threshold]);

  return scrolled;
};

export default useIsScrolled;
