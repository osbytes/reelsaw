import { msg } from "@lingui/core/runtime-macro";
import { t } from "@/lib/i18n";
// A guide or use-case page's picture, under its intro: the same real output its share card shows (content/types.ts
// PageVisual), here playing.

import { ArrowRight } from "lucide-react";
import Image from "next/image";
import { REFRAMES, clipPoster, clipVideo } from "@/content/demo";
import type { Partner, PageVisual as Visual } from "@/content/types";
import { SITE } from "@/lib/site";
import { ClipStrip } from "./clip-strip";
import { LogoMark } from "./logo";
import { LoopVideo, MotionToggle } from "./loop-video";
import { ReframeClip, ReframeSource } from "./reframe-media";
import { ReplayFigure } from "./replay-ranges";

/** The clip beside a terminal: the demo run's pick that shows captions and speaker framing at once. */
const TERMINAL_CLIP = "podcast-6";

/** `$ ` a command, `> ` a prompt, `→ ` a result, anything else a tool call (the share card colours them the same). */
function TerminalLine({ line }: { line: string }) {
  const mark = line.startsWith("$ ") || line.startsWith("> ") ? line.slice(0, 1) : null;
  const result = line.startsWith("→ ");
  return (
    <li className={`flex gap-2.5 whitespace-nowrap ${mark ? "text-ink" : result ? "text-ok" : "text-acc-text"}`}>
      {mark && (
        <span className="text-ink3" aria-hidden>
          {mark}
        </span>
      )}
      <span>{mark ? line.slice(2) : line}</span>
    </li>
  );
}

/** "Reelsaw + partner": the marks of what the page integrates with, fanned out when there are several. */
function Partners({ partners }: { partners: Partner[] }) {
  return (
    <div className="flex items-center justify-center gap-4 sm:gap-6">
      <span className="flex flex-col items-center gap-2">
        <span className="grid h-16 w-16 place-items-center rounded-[18px] border-2 border-acc bg-acc-soft sm:h-20 sm:w-20">
          <LogoMark className="h-10 w-10 sm:h-12 sm:w-12" />
        </span>
        <span className="text-sm font-bold text-acc-text">{SITE.name}</span>
      </span>
      <span className="mb-6 text-2xl font-extrabold text-ink3" aria-hidden>
        +
      </span>
      <span className="flex flex-col items-center gap-2">
        {/* a hand of cards: each tile overlaps the next by its margin only, so every mark shows; the first on top */}
        <span className="flex pb-2">
          {partners.map((p, i) => {
            const off = i - (partners.length - 1) / 2;
            return (
              <span
                key={p.logo}
                className="relative grid h-12 w-12 shrink-0 place-items-center rounded-[14px] border-2 border-line2 bg-white shadow-pop not-first:-ml-2.5 sm:h-16 sm:w-16 sm:rounded-[18px] sm:not-first:-ml-3"
                style={{ zIndex: partners.length - i, transform: off ? `translateY(${off * off * 3}px) rotate(${off * 6}deg)` : undefined }}
              >
                <Image src={`/logos/${p.logo}`} alt="" width={40} height={40} unoptimized className="h-8 w-8 object-contain sm:h-10 sm:w-10" />
              </span>
            );
          })}
        </span>
        <span className="text-sm font-bold text-ink2">{partners.map((p) => p.name).join(", ")}</span>
      </span>
    </div>
  );
}

export function PageVisual({ visual }: { visual?: Visual }) {
  if (!visual) return null;
  switch (visual.kind) {
    case "heatmap":
      return <ReplayFigure />;
    case "clips":
      return <ClipStrip />;
    case "reframe": {
      const r = REFRAMES.find((x) => x.file === visual.file);
      if (!r) return null;
      return (
        <figure className="card flex flex-col gap-3 p-4 sm:p-5">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_28%] items-center gap-3 sm:gap-5">
            <ReframeSource r={r} play />
            <ArrowRight className="h-5 w-5 text-acc-text" aria-hidden />
            <ReframeClip r={r} play />
          </div>
          <figcaption className="flex items-start justify-between gap-3 text-xs leading-snug text-ink3">
            <span>
              <span className="font-semibold text-ink2">{r.title}.</span>{" "}
              {t(msg`A real clip from hosted Reelsaw on default settings, next to the same seconds of its source.`)}{" "}
              <span className="font-mono">
                {r.layout} · {r.reason}
              </span>
            </span>
            <MotionToggle />
          </figcaption>
        </figure>
      );
    }
    case "terminal":
      return (
        <figure className="card grid grid-cols-[minmax(0,1fr)_24%] items-center gap-4 p-4 sm:gap-6 sm:p-5">
          <div className="flex min-w-0 flex-col gap-5">
            {visual.partners?.length ? <Partners partners={visual.partners} /> : null}
            <div className="flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-line2 bg-sunk">
              <div className="flex gap-1.5 border-b border-line bg-panel px-3 py-2" aria-hidden>
                <span className="h-2.5 w-2.5 rounded-full bg-line2" />
                <span className="h-2.5 w-2.5 rounded-full bg-line2" />
                <span className="h-2.5 w-2.5 rounded-full bg-line2" />
              </div>
              <ol className="flex flex-col gap-2 overflow-x-auto px-4 py-4 font-mono text-[12.5px] leading-snug sm:text-[13.5px]">
                {visual.lines.map((l) => (
                  <TerminalLine key={l} line={l} />
                ))}
              </ol>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className="relative aspect-[9/16] overflow-hidden rounded-[12px] border border-acc bg-film">
              <LoopVideo src={clipVideo(TERMINAL_CLIP)} poster={clipPoster(TERMINAL_CLIP)} play className="block h-full w-full object-cover" />
            </div>
            <figcaption className="flex items-start justify-between gap-2 text-xs leading-snug text-ink3">
              <span>{t(msg`A clip from a real run, as it arrives.`)}</span>
              <MotionToggle />
            </figcaption>
          </div>
        </figure>
      );
  }
}
