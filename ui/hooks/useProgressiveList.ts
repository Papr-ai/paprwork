/**
 * Show a long list a page at a time: the first `step` items render straight away, and the
 * next page is added when the end of the list scrolls near the screen. Keeps the new chat
 * fast when someone has dozens of apps (each card can carry a preview video).
 */

import { useEffect, useRef, useState } from "react";

export function useProgressiveList<T>(items: T[], step: number) {
  const [count, setCount] = useState(step);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const hasMore = count < items.length;

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    // Re-created after every page, so a sentinel still on screen loads the next page too.
    const io = new IntersectionObserver(
      (seen) => {
        if (seen.some((e) => e.isIntersecting)) setCount((c) => Math.min(items.length, c + step));
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [count, hasMore, items.length, step]);

  return { visible: items.slice(0, count), hasMore, sentinelRef };
}
