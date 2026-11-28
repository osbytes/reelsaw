"use client";

// A short muted clip on the page: poster first (so nothing shifts), the file fetched only when it is near the
// viewport, and playing only while the parent says so, it is on screen and the visitor has not asked for
// reduced motion. Every demo clip on the home page goes through this one element.

import { msg } from "@lingui/core/runtime-macro";
import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { t } from "@/lib/i18n";

// The visitor's pause (WCAG 2.2.2): one switch for every looping clip and the self-advancing tabs on the page, so
// pausing one pauses them all. Per page view; reduced motion still stops everything on its own.
let motionPaused = false;
const motionListeners = new Set<() => void>();
const subscribeMotion = (fn: () => void) => {
  motionListeners.add(fn);
  return () => motionListeners.delete(fn);
};
function setMotionPaused(v: boolean) {
  motionPaused = v;
  for (const fn of motionListeners) fn();
}
const useMotionPaused = () =>
  useSyncExternalStore(
    subscribeMotion,
    () => motionPaused,
    () => false,
  );

/** Whether nothing should move: the visitor asked for reduced motion, or paused the page's clips (MotionToggle). */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  const paused = useMotionPaused();
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => setReduced(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return reduced || paused;
}

/** Pause or play every moving clip on the page. */
export function MotionToggle({ className = "" }: { className?: string }) {
  const paused = useMotionPaused();
  const label = paused ? t(msg`Play the demo clips`) : t(msg`Pause the demo clips`);
  return (
    <button
      type="button"
      onClick={() => setMotionPaused(!paused)}
      aria-pressed={paused}
      aria-label={label}
      title={label}
      className={`inline-grid h-7 w-7 shrink-0 place-items-center rounded-full border border-line bg-panel text-ink2 transition hover:bg-sunk hover:text-ink ${className}`}
    >
      {paused ? <Play className="ml-px h-3.5 w-3.5" aria-hidden /> : <Pause className="h-3.5 w-3.5" aria-hidden />}
    </button>
  );
}

/** Whether `ref` is on screen (at least `threshold` of it), and whether it has ever come within `margin` of it. */
export function useInView(ref: RefObject<Element | null>, threshold = 0.35, margin = "600px 0px"): { visible: boolean; near: boolean } {
  const [visible, setVisible] = useState(false);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const nearIo = new IntersectionObserver(([e]) => e?.isIntersecting && setNear(true), { rootMargin: margin });
    const seenIo = new IntersectionObserver(([e]) => setVisible(!!e && e.intersectionRatio >= threshold), { threshold: [0, threshold] });
    nearIo.observe(el);
    seenIo.observe(el);
    return () => {
      nearIo.disconnect();
      seenIo.disconnect();
    };
  }, [ref, threshold, margin]);
  return { visible, near };
}

type Props = {
  src: string;
  poster: string;
  /** The parent wants it playing (the active pick, the open tab). */
  play: boolean;
  /** What it shows, for people who can't see it; omit when the text around it already says. */
  label?: string;
  loop?: boolean;
  onEnded?: () => void;
  /** Fetch at once (above the fold) instead of when scrolled near. */
  eager?: boolean;
  /** Called every frame while it plays, with the playhead in seconds (for overlays drawn over it). */
  onTime?: (t: number) => void;
  className?: string;
};

export function LoopVideo({ src, poster, play, label, loop = true, onEnded, eager = false, onTime, className }: Props) {
  const ref = useRef<HTMLVideoElement>(null);
  const { visible, near } = useInView(ref, 0.25);
  const reduced = useReducedMotion();
  const live = play && visible && !reduced;
  const attached = eager || near;

  useEffect(() => {
    const el = ref.current;
    if (!el || !attached) return;
    if (live) void el.play().catch(() => {});
    else el.pause();
  }, [live, attached]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !onTime || !live) return;
    let raf = 0;
    const tick = () => {
      onTime(el.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [onTime, live]);

  return (
    <video
      ref={ref}
      src={attached ? src : undefined}
      poster={poster}
      muted
      loop={loop}
      playsInline
      preload={eager ? "auto" : "metadata"}
      onEnded={onEnded}
      onCanPlay={(e) => {
        if (live) void e.currentTarget.play().catch(() => {});
      }}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={className}
    />
  );
}
