"use client";

import { msg } from "@lingui/core/runtime-macro";
import { t as tr } from "@/lib/i18n";
// One reframe example, in two pieces a layout can place: the 16:9 source with what the detector found drawn over it
// (the regions a stack splits, or a marker on the face the crop follows), and the 9:16 clip Reelsaw cut from it.
// The home page's Reframe tab and the guide and use-case pages share them.

import { useCallback, useState } from "react";
import { type DemoReframe, clipPoster, clipVideo } from "@/content/demo";
import { boxBorderRadius } from "@/lib/frame-box";
import { LoopVideo } from "./loop-video";

/** Where the crop centres at `t` seconds into the excerpt (the last point at or before t). */
function trackAt(track: [number, number][], t: number): number {
  let x = track[0]![1];
  for (const [at, v] of track) if (at <= t) x = v;
  return x;
}

/** The source as it was, with the detector's regions or the followed face on it. Key it by file to reset. */
export function ReframeSource({ r, play }: { r: DemoReframe; play: boolean }) {
  const [t, setT] = useState(0);
  // quarter seconds are enough for a marker that jumps at a speaker change, and React skips equal values
  const onTime = useCallback((v: number) => setT(Math.floor(v * 4) / 4), []);
  const x = r.track ? trackAt(r.track, t) : null;
  return (
    <div className="relative aspect-video overflow-hidden rounded-[10px] border border-line bg-film">
      <LoopVideo
        src={clipVideo(`${r.file}-before`)}
        poster={clipPoster(`${r.file}-before`)}
        play={play}
        onTime={r.track ? onTime : undefined}
        className="block h-full w-full object-cover"
      />
      <span className="absolute top-2 left-2 rounded-md bg-black/60 px-1.5 py-0.5 text-[11px] font-semibold text-white">{tr(msg`16:9 source`)}</span>
      {/* What the detector found, where it found it: the regions a stack puts on top and underneath */}
      {r.regions?.map((g) => (
        <span
          key={g.label}
          className="absolute border-2 border-acc bg-acc/10"
          style={{
            // the frame is rounded-[10px] with a 1px border: 9px inside it
            borderRadius: boxBorderRadius(g.box, 9, 4),
            left: `${g.box[0] * 100}%`,
            top: `${g.box[1] * 100}%`,
            width: `${(g.box[2] - g.box[0]) * 100}%`,
            height: `${(g.box[3] - g.box[1]) * 100}%`,
          }}
        >
          <span className="absolute bottom-1 left-1 rounded bg-acc px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-acc-ink">{g.label}</span>
        </span>
      ))}
      {x !== null && (
        <span
          className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full bg-acc px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-acc-ink shadow-pop transition-[left] duration-500"
          style={{ left: `${x * 100}%`, top: `${(r.y ?? 0.35) * 100}%` }}
        >
          {r.marker ?? tr(msg`speaking`)}
        </span>
      )}
    </div>
  );
}

/** The vertical clip Reelsaw rendered from the same seconds, labelled with its layout. */
export function ReframeClip({ r, play, className = "" }: { r: DemoReframe; play: boolean; className?: string }) {
  return (
    <div className={`relative aspect-[9/16] overflow-hidden rounded-[12px] border border-acc bg-film ${className}`}>
      <LoopVideo src={clipVideo(r.file)} poster={clipPoster(r.file)} play={play} className="block h-full w-full object-cover" />
      <span className="absolute right-2 bottom-2 rounded-md bg-acc px-1.5 py-0.5 text-[11px] font-semibold text-acc-ink">{r.layout}</span>
    </div>
  );
}
