/**
 * App preview video. Still poster by default; it plays only while the pointer is over (or
 * keyboard focus is inside) the card that holds it, so a page of cards stays calm. The card
 * is the nearest `[data-hover-play]` ancestor, else the video's parent. `autoPlay` is for the
 * one video the user opened on purpose (the app page): it plays while visible.
 * Reduced motion → the poster only. Decorative: clicks go to the card underneath.
 */
import { useEffect, useRef, useState } from "react";

/** Where the poster is grabbed in the recording (appDemoRender.cjs: seconds * 0.72). */
const POSTER_AT = 0.72;

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export function DemoVideo({
  src,
  poster,
  className,
  onError,
  autoPlay = false,
}: {
  src: string;
  poster?: string;
  className?: string;
  onError?: () => void;
  autoPlay?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [still] = useState(reducedMotion);

  useEffect(() => {
    const el = ref.current;
    if (!el || still) return;
    const play = () => {
      if (document.visibilityState !== "visible") return;
      if (el.preload !== "auto") el.preload = "auto";
      void el.play().catch(() => undefined);
    };
    const stop = () => el.pause();

    if (autoPlay) {
      let visible = false;
      const sync = () => (visible ? play() : stop());
      const io = new IntersectionObserver(([e]) => { visible = Boolean(e?.isIntersecting); sync(); }, { threshold: 0.35 });
      io.observe(el);
      document.addEventListener("visibilitychange", sync);
      return () => { io.disconnect(); document.removeEventListener("visibilitychange", sync); stop(); };
    }

    const host = el.closest<HTMLElement>("[data-hover-play]") ?? el.parentElement;
    if (!host) return;
    // Leaving parks on the poster frame (recorded at 72% of the story, the hold point).
    // Rewinding to 0 would show frame 0, the empty backdrop before the story fades in: a blank card.
    let parked = false;
    const park = () => { el.currentTime = el.duration * POSTER_AT; parked = true; };
    // Length not known yet (left before it loaded): park as soon as it is, unless playing again.
    const parkWhenReady = () => { if (el.paused) park(); };
    const leave = () => {
      stop();
      if (Number.isFinite(el.duration) && el.duration > 0) park();
      else el.addEventListener("loadedmetadata", parkWhenReady, { once: true });
    };
    const enter = () => {
      if (parked) { el.currentTime = 0; parked = false; }
      play();
    };
    const focusOut = (e: FocusEvent) => { if (!host.contains(e.relatedTarget as Node | null)) leave(); };
    host.addEventListener("pointerenter", enter);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("focusin", enter);
    host.addEventListener("focusout", focusOut);
    document.addEventListener("visibilitychange", leave);
    return () => {
      host.removeEventListener("pointerenter", enter);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("focusin", enter);
      host.removeEventListener("focusout", focusOut);
      document.removeEventListener("visibilitychange", leave);
      el.removeEventListener("loadedmetadata", parkWhenReady);
      stop();
    };
  }, [still, src, autoPlay]);

  if (still && poster) {
    return <img className={className} src={poster} alt="" draggable={false} loading="lazy" onError={onError} />;
  }
  return (
    <video
      ref={ref}
      className={className}
      src={src}
      poster={poster}
      muted
      loop
      playsInline
      preload="none"
      disablePictureInPicture
      aria-hidden="true"
      tabIndex={-1}
      onError={onError}
    />
  );
}
