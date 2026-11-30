import { msg } from "@lingui/core/runtime-macro";
import { t } from "@/lib/i18n";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import type { ReactNode } from "react";
import { MARK_R } from "@/components/logo";
import { REFRAMES, REPLAY } from "@/content/demo";
import type { Glance, PageVisual, Partner } from "@/content/types";
import { boxCornerRadii } from "@/lib/frame-box";
import { SITE } from "@/lib/site";

/** The reframe source frame on the card: 12px radius, 2px border, so 10px inside it. */
const FRAME_INNER = 10;

/** Per-corner radii as style keys (Satori reads the long-hand properties). */
function cornerStyle([tl, tr, br, bl]: [number, number, number, number]) {
  return { borderTopLeftRadius: tl, borderTopRightRadius: tr, borderBottomRightRadius: br, borderBottomLeftRadius: bl };
}

// The Open Graph / Twitter card every page shares: the brand and the page's headline on the left, one real piece of
// Reelsaw's output on the right (clips it rendered, a reframe, a replay heatmap, a terminal, a comparison). The
// colours are the app's dark tokens (apps/web/src/index.css) in hex, since the renderer takes no oklch; the fonts
// are static instances of the site's own (fonts/og/, cut from the variable woff2 the renderer cannot read).

export const ogSize = { width: 1200, height: 630 } as const;
export const ogContentType = "image/png";

export const defaultOgAlt = t(msg`${{ name: SITE.name }}: AI video clipper you self-host or run hosted`);
export const defaultOgTitle = t(msg`Long videos in. Vertical clips out. On your hardware, or hosted.`);
export const defaultOgDescription = t(
  msg`Open-source AI clipper: transcribe, pick moments, reframe to 9:16, caption. Self-host with no meter, or use app.reelsaw.com. Fully local with no API keys, or any AI provider.`,
);

/** The dark theme's tokens (apps/web/src/index.css [data-theme=dark]), oklch converted to hex. */
const C = {
  bg: "#131314",
  panel: "#1c1c1e",
  sunk: "#0f0f10",
  film: "#202023",
  ink: "#f1f1f2",
  ink2: "#bcbcc1",
  ink3: "#8e8e94",
  line: "#2d2d30",
  line2: "#3d3d41",
  acc: "#ab91f2",
  accInk: "#17121f",
  accSoft: "#302749",
  accText: "#c9b6ff",
  ok: "#6fc884",
  err: "#f47b74",
} as const;

const MONO = "JetBrains Mono";
const SANS = "Hanken Grotesk";

/** The vs card's subject. `logo` is a file name in public/logos/ (an svg or png), else a monogram stands in. */
export type OgVersus = { kind: "versus"; name: string; logo?: string; glance: Glance };
export type OgVisual = PageVisual | OgVersus | { kind: "plans"; plans: { label: string; price: string; minutes: string; accent?: boolean }[] };

type OgCard = {
  /** Large headline on the card. Prefer a short h1 over a long meta title. */
  title: string;
  /** Supporting line under the title. */
  description: string;
  /** Optional small label above the title (e.g. "Guide", "Reelsaw vs Opus Clip"). */
  eyebrow?: string;
  /** The picture on the right; the clips Reelsaw rendered when omitted. */
  visual?: OgVisual;
};

// Each read names its folder and extension literally, so the build's file tracing ships those files and not the
// whole project (a fully dynamic path would pull in public/ with every clip).
const cache = new Map<string, Promise<Buffer>>();
const once = (key: string, read: () => Promise<Buffer>) => {
  let p = cache.get(key);
  if (!p) {
    p = read();
    cache.set(key, p);
  }
  return p;
};
const font = (name: string) => once(`font:${name}`, () => readFile(join(process.cwd(), "fonts/og", `${name}.ttf`)));
const base64 = async (type: string, data: Promise<Buffer>) => `data:${type};base64,${(await data).toString("base64")}`;
/** public/clips/<name>.jpg, a demo clip's poster frame */
const poster = (name: string) =>
  base64(
    "image/jpeg",
    once(`clip:${name}`, () => readFile(join(process.cwd(), "public/clips", `${name}.jpg`))),
  );
/** public/logos/<file>, a competitor's mark */
const logoImage = (file: string) =>
  base64(
    file.endsWith(".svg") ? "image/svg+xml" : "image/png",
    once(`logo:${file}`, () => readFile(join(process.cwd(), "public/logos", file))),
  );

async function fonts() {
  const [w500, w700, w800, mono] = await Promise.all([
    font("hanken-grotesk-500"),
    font("hanken-grotesk-700"),
    font("hanken-grotesk-800"),
    font("jetbrains-mono-600"),
  ]);
  return [
    { name: SANS, data: w500, weight: 500 as const, style: "normal" as const },
    { name: SANS, data: w700, weight: 700 as const, style: "normal" as const },
    { name: SANS, data: w800, weight: 800 as const, style: "normal" as const },
    { name: MONO, data: mono, weight: 600 as const, style: "normal" as const },
  ];
}

/** The renderer draws only <img>, so every picture on the card goes through this one. */
function Img({ src, w, h, fit = "cover", radius = 0 }: { src: string; w: number; h: number; fit?: "cover" | "contain"; radius?: number }) {
  // biome-ignore lint/performance/noImgElement: next/og renders plain <img> only; next/image does not apply
  return <img src={src} width={w} height={h} alt="" style={{ width: w, height: h, objectFit: fit, borderRadius: radius }} />;
}

function Mark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill={C.acc} />
      <path d={MARK_R} fill={C.accInk} />
      <line x1="14" y1="40" x2="50" y2="26" strokeWidth="4" stroke={C.acc} />
    </svg>
  );
}

function Wordmark({ size }: { size: number }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: size * 0.4 }}>
      <Mark size={size * 1.5} />
      <div style={{ display: "flex", fontSize: size, fontWeight: 800, letterSpacing: -0.5, color: C.ink }}>
        reel<span style={{ color: C.accText, fontWeight: 500, margin: "0 1px" }}>/</span>saw
      </div>
    </div>
  );
}

function titleSize(title: string) {
  if (title.length > 72) return 40;
  if (title.length > 52) return 46;
  return 52;
}

/** A 9:16 clip poster, as the app shows a rendered clip. */
function Phone({ src, w, rotate = 0, accent = false }: { src: string; w: number; rotate?: number; accent?: boolean }) {
  const h = Math.round((w * 16) / 9);
  return (
    <div
      style={{
        display: "flex",
        width: w,
        height: h,
        borderRadius: 18,
        overflow: "hidden",
        border: `3px solid ${accent ? C.acc : C.line2}`,
        boxShadow: "0 24px 60px rgba(0,0,0,0.55)",
        ...(rotate ? { transform: `rotate(${rotate}deg)` } : {}),
      }}
    >
      <Img src={src} w={w} h={h} />
    </div>
  );
}

function Chip({ children, solid = false }: { children: ReactNode; solid?: boolean }) {
  return (
    <div
      style={{
        display: "flex",
        padding: "4px 10px",
        borderRadius: 8,
        fontSize: 15,
        fontWeight: 700,
        background: solid ? C.acc : "rgba(0,0,0,0.65)",
        color: solid ? C.accInk : "#fff",
      }}
    >
      {children}
    </div>
  );
}

async function ClipsVisual() {
  const [a, b, c] = await Promise.all([poster("game"), poster("podcast-6"), poster("talk")]);
  return (
    <div style={{ display: "flex", position: "relative", width: 500, height: 500, alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", position: "absolute", left: 8, top: 70 }}>
        <Phone src={a} w={190} rotate={-8} />
      </div>
      <div style={{ display: "flex", position: "absolute", right: 8, top: 70 }}>
        <Phone src={c} w={190} rotate={8} />
      </div>
      <div style={{ display: "flex", position: "absolute", left: 125, top: 18 }}>
        <Phone src={b} w={250} accent />
      </div>
    </div>
  );
}

async function ReframeVisual({ file: name }: { file: string }) {
  const r = REFRAMES.find((x) => x.file === name);
  if (!r) return ClipsVisual();
  const [before, after] = await Promise.all([poster(`${r.file}-before`), poster(r.file)]);
  const W = 352;
  const H = Math.round((W * 9) / 16);
  const x = r.track?.[0]?.[1];
  // the 9:16 crop the track centres, kept on the frame the way the renderer keeps it
  const cropW = (H * 9) / 16;
  const cropLeft = x === undefined ? undefined : Math.min(Math.max(x * W - cropW / 2, 0), W - cropW);
  return (
    <div style={{ display: "flex", width: 556, height: 500, alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", position: "relative", width: W, height: H, borderRadius: 12, overflow: "hidden", border: `2px solid ${C.line2}` }}>
          <Img src={before} w={W} h={H} />
          {r.regions?.map((g) => (
            <div
              key={g.label}
              style={{
                display: "flex",
                position: "absolute",
                left: g.box[0] * W,
                top: g.box[1] * H,
                width: (g.box[2] - g.box[0]) * W,
                height: (g.box[3] - g.box[1]) * H,
                border: `3px solid ${C.acc}`,
                ...cornerStyle(boxCornerRadii(g.box, FRAME_INNER, 4)),
                background: "rgba(171,145,242,0.12)",
              }}
            />
          ))}
          {cropLeft !== undefined ? (
            <div
              style={{
                display: "flex",
                position: "absolute",
                left: cropLeft,
                top: 0,
                width: cropW,
                height: H,
                border: `3px solid ${C.acc}`,
                ...cornerStyle(boxCornerRadii([cropLeft / W, 0, (cropLeft + cropW) / W, 1], FRAME_INNER, 4)),
                background: "rgba(171,145,242,0.12)",
              }}
            />
          ) : null}
          <div style={{ display: "flex", position: "absolute", top: 8, left: 8 }}>
            <Chip>16:9</Chip>
          </div>
        </div>
        <div style={{ display: "flex", fontFamily: MONO, fontSize: 15, color: C.ink3 }}>
          {r.layout.toLowerCase()} · {r.title}
        </div>
      </div>
      <svg
        aria-hidden="true"
        width="26"
        height="26"
        viewBox="0 0 24 24"
        fill="none"
        stroke={C.accText}
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
      <div style={{ display: "flex", position: "relative" }}>
        <Phone src={after} w={150} accent />
        <div style={{ display: "flex", position: "absolute", right: 8, bottom: 10 }}>
          <Chip solid>9:16</Chip>
        </div>
      </div>
    </div>
  );
}

function fmtLong(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}` : `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

async function HeatmapVisual() {
  const { source, heat, peaks, billedSec } = REPLAY;
  const stream = await poster("stream");
  const W = 480;
  const H = 170;
  const bin = W / heat.length;
  const inPeak = (i: number) => {
    const mid = ((i + 0.5) / heat.length) * source.seconds;
    return peaks.some((p) => mid >= p.start - source.seconds / heat.length / 2 && mid <= p.end + source.seconds / heat.length / 2);
  };
  const billedMin = Math.round((billedSec / 60) * 10) / 10;
  const totalMin = Math.round(source.seconds / 60);
  return (
    <div style={{ display: "flex", flexDirection: "column", width: 500, gap: 18, padding: 10 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <Img src={stream} w={128} h={72} radius={10} />
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", fontSize: 18, fontWeight: 700, color: C.ink }}>{t(msg`Most replayed`)}</div>
          <div style={{ display: "flex", fontFamily: MONO, fontSize: 15, color: C.ink3 }}>
            {t(msg`${{ length: fmtLong(source.seconds) }} stream · ${{ n: peaks.length }} peaks`)}
          </div>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: 16, borderRadius: 16, background: C.panel, border: `1px solid ${C.line}`, gap: 12 }}>
        <svg aria-hidden="true" width={W - 34} height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {peaks.map((p) => (
            <rect
              key={p.rank}
              x={(p.start / source.seconds) * W - 2}
              y={0}
              width={Math.max(((p.end - p.start) / source.seconds) * W, 4) + 4}
              height={H}
              fill={C.accSoft}
            />
          ))}
          {heat
            .map((v, i) => ({ v, x: i * bin, hot: inPeak(i) }))
            .map(({ v, x, hot }) => (
              <rect key={x} x={x} y={H - Math.max(v, 0.02) * (H - 8)} width={bin + 0.5} height={Math.max(v, 0.02) * (H - 8)} fill={hot ? C.acc : C.line2} />
            ))}
        </svg>
        <div style={{ display: "flex", justifyContent: "space-between", fontFamily: MONO, fontSize: 13, color: C.ink3 }}>
          <span>0:00</span>
          <span>{fmtLong(source.seconds)}</span>
        </div>
        <div style={{ display: "flex", position: "relative", height: 12, borderRadius: 6, background: C.sunk, border: `1px solid ${C.line}` }}>
          {peaks.map((p) => (
            <div
              key={p.rank}
              style={{
                display: "flex",
                position: "absolute",
                top: 0,
                bottom: 0,
                left: `${(p.start / source.seconds) * 100}%`,
                width: `${Math.max(((p.end - p.start) / source.seconds) * 100, 0.8)}%`,
                background: C.acc,
              }}
            />
          ))}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 16, color: C.ink2 }}>
          <span>{t(msg`Downloaded and counted`)}</span>
          <span style={{ fontFamily: MONO, color: C.accText }}>{t(msg`${{ billed: billedMin }} of ${{ total: totalMin }} min`)}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * Several partners as a hand of cards: equal tiles along a shallow arc, each overlapping the next only by its margin so
 * every mark shows, the first (the page's headline partner) on top. Their names underneath.
 */
async function PartnerFan({ partners }: { partners: Partner[] }) {
  const S = 88;
  const STEP = 70;
  const mid = (partners.length - 1) / 2;
  const tiles = await Promise.all(partners.map((p) => Tile({ name: p.name, logo: p.logo, size: S })));
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
      <div style={{ display: "flex", position: "relative", width: S + STEP * (partners.length - 1), height: S + 18 }}>
        {/* drawn last to first, so the first partner sits on top */}
        {partners
          .map((p, i) => ({ p, i, tile: tiles[i], off: i - mid }))
          .reverse()
          .map(({ p, i, tile, off }) => (
            <div
              key={p.logo}
              style={{
                display: "flex",
                position: "absolute",
                left: STEP * i,
                top: Math.round(off * off * 4),
                ...(off ? { transform: `rotate(${off * 6}deg)` } : {}),
                boxShadow: "0 10px 24px rgba(0,0,0,0.45)",
                borderRadius: Math.round(S * 0.22),
              }}
            >
              {tile}
            </div>
          ))}
      </div>
      <div style={{ display: "flex", fontSize: 19, fontWeight: 700, color: C.ink2 }}>{partners.map((p) => p.name).join(", ")}</div>
    </div>
  );
}

async function TerminalVisual({ lines, partners }: { lines: string[]; partners?: Partner[] }) {
  const [first, ...more] = partners ?? [];
  if (first) {
    // an integration: the marks side by side, and the calls between them
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 540, gap: 30 }}>
        <div style={{ display: "flex", alignItems: "center", gap: more.length ? 18 : 28 }}>
          {await LogoTile({ name: SITE.name, ours: true, size: more.length ? 112 : 148 })}
          <div style={{ display: "flex", fontSize: 40, fontWeight: 800, color: C.ink3, marginBottom: 34 }}>+</div>
          {more.length ? await PartnerFan({ partners: [first, ...more] }) : await LogoTile({ name: first.name, logo: first.logo })}
        </div>
        <Terminal lines={lines} partner />
      </div>
    );
  }
  const clip = await poster("podcast-6");
  return (
    <div style={{ display: "flex", position: "relative", width: 540, height: 500, alignItems: "center" }}>
      <Terminal lines={lines} />
      <div style={{ display: "flex", position: "absolute", right: 0, bottom: 10 }}>
        <Phone src={clip} w={150} rotate={4} accent />
      </div>
    </div>
  );
}

function Terminal({ lines, partner = false }: { lines: string[]; partner?: boolean }) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: 470,
        ...(partner ? {} : { marginTop: -90 }),
        borderRadius: 16,
        background: C.sunk,
        border: `1px solid ${C.line2}`,
        boxShadow: "0 24px 60px rgba(0,0,0,0.55)",
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", gap: 8, padding: "14px 16px", borderBottom: `1px solid ${C.line}`, background: C.panel }}>
        {["close", "min", "max"].map((dot) => (
          <div key={dot} style={{ display: "flex", width: 12, height: 12, borderRadius: 6, background: C.line2 }} />
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "20px 22px 26px", fontFamily: MONO, fontSize: 15, lineHeight: 1.35 }}>
        {lines.map((l) => {
          const prompt = l.startsWith("$ ") || l.startsWith("> ");
          const result = l.startsWith("→ ");
          return (
            <div key={l} style={{ display: "flex", color: prompt ? C.ink : result ? C.ok : C.accText }}>
              {prompt ? <span style={{ color: C.ink3, marginRight: 10 }}>{l.slice(0, 1)}</span> : null}
              <span style={{ display: "flex" }}>{prompt ? l.slice(2) : l}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

async function LogoTile({ name, logo, ours = false, size }: { name: string; logo?: string; ours?: boolean; size?: number }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
      {await Tile({ name, logo, ours, size })}
      <div style={{ display: "flex", fontSize: 22, fontWeight: 700, color: ours ? C.accText : C.ink2 }}>{name}</div>
    </div>
  );
}

/** A product's mark on a rounded tile: ours on the accent, a vendor's on white, else its initial. */
async function Tile({ name, logo, ours = false, size: S = 148 }: { name: string; logo?: string; ours?: boolean; size?: number }) {
  let inner: ReactNode;
  if (ours) inner = <Mark size={Math.round(S * 0.65)} />;
  else if (logo) {
    const L = Math.round(S * 0.64);
    inner = <Img src={await logoImage(logo)} w={L} h={L} fit="contain" />;
  } else {
    inner = <div style={{ display: "flex", fontSize: Math.round(S * 0.48), fontWeight: 800, color: C.ink2 }}>{name.slice(0, 1).toUpperCase()}</div>;
  }
  return (
    <div
      style={{
        display: "flex",
        width: S,
        height: S,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: Math.round(S * 0.22),
        background: ours ? C.accSoft : logo ? "#ffffff" : C.panel,
        border: `2px solid ${ours ? C.acc : C.line2}`,
      }}
    >
      {inner}
    </div>
  );
}

function Mark3({ v }: { v: "yes" | "no" | "partly" }) {
  const color = v === "yes" ? C.ok : v === "no" ? C.err : C.ink2;
  const label = v === "yes" ? t(msg`Yes`) : v === "no" ? t(msg`No`) : t(msg`Partly`);
  return <div style={{ display: "flex", width: 120, justifyContent: "center", fontSize: 19, fontWeight: 700, color }}>{label}</div>;
}

async function VersusVisual({ name, logo, glance }: OgVersus) {
  const rows: [string, Glance[keyof Glance]][] = [
    [t(msg`Open source`), glance.openSource],
    [t(msg`Self-host`), glance.selfHost],
    [t(msg`Fully local`), glance.local],
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", width: 500, gap: 26 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 28 }}>
        {await LogoTile({ name: SITE.name, ours: true })}
        <div style={{ display: "flex", fontSize: 28, fontWeight: 800, color: C.ink3, marginBottom: 34 }}>vs</div>
        {await LogoTile({ name, logo })}
      </div>
      <div style={{ display: "flex", flexDirection: "column", borderRadius: 16, background: C.panel, border: `1px solid ${C.line}` }}>
        {rows.map(([label, v], i) => (
          <div key={label} style={{ display: "flex", alignItems: "center", padding: "12px 18px", ...(i ? { borderTop: `1px solid ${C.line}` } : {}) }}>
            <div style={{ display: "flex", flex: 1, fontSize: 19, color: C.ink2 }}>{label}</div>
            <Mark3 v="yes" />
            <Mark3 v={v} />
          </div>
        ))}
      </div>
    </div>
  );
}

function PlansVisual({ plans }: { plans: { label: string; price: string; minutes: string; accent?: boolean }[] }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", width: 480, gap: 12 }}>
      {plans.map((p) => (
        <div
          key={p.label}
          style={{
            display: "flex",
            alignItems: "center",
            padding: "16px 22px",
            borderRadius: 14,
            background: p.accent ? C.accSoft : C.panel,
            border: `2px solid ${p.accent ? C.acc : C.line}`,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", flex: 1, gap: 2 }}>
            <div style={{ display: "flex", fontSize: 22, fontWeight: 800, color: p.accent ? C.accText : C.ink }}>{p.label}</div>
            <div style={{ display: "flex", fontSize: 16, color: C.ink3 }}>{p.minutes}</div>
          </div>
          <div style={{ display: "flex", fontFamily: MONO, fontSize: 26, color: C.ink }}>{p.price}</div>
        </div>
      ))}
    </div>
  );
}

async function Visual({ visual }: { visual: OgVisual }) {
  switch (visual.kind) {
    case "clips":
      return ClipsVisual();
    case "reframe":
      return ReframeVisual({ file: visual.file });
    case "heatmap":
      return HeatmapVisual();
    case "terminal":
      return TerminalVisual({ lines: visual.lines, partners: visual.partners });
    case "versus":
      return VersusVisual(visual);
    case "plans":
      return PlansVisual({ plans: visual.plans });
  }
}

/** Shared Open Graph / Twitter card. Root `opengraph-image.tsx` is the site-wide fallback. */
export async function renderOgImage({ title, description, eyebrow, visual = { kind: "clips" } }: OgCard) {
  const [art, fontList] = await Promise.all([Visual({ visual }), fonts()]);
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        background: `radial-gradient(circle at 88% 55%, rgba(171,145,242,0.22) 0%, rgba(171,145,242,0) 48%), ${C.bg}`,
        color: C.ink,
        fontFamily: SANS,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: 620, padding: "60px 0 56px 64px" }}>
        <Wordmark size={30} />
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          {eyebrow ? (
            <div style={{ display: "flex" }}>
              <div
                style={{
                  display: "flex",
                  padding: "6px 14px",
                  borderRadius: 999,
                  background: C.accSoft,
                  color: C.accText,
                  fontSize: 19,
                  fontWeight: 700,
                }}
              >
                {eyebrow}
              </div>
            </div>
          ) : null}
          <div style={{ display: "flex", fontSize: titleSize(title), fontWeight: 800, lineHeight: 1.08, letterSpacing: -1.6 }}>{title}</div>
          <div style={{ display: "flex", fontSize: 21, fontWeight: 500, color: C.ink2, lineHeight: 1.4 }}>{description}</div>
        </div>
        <div style={{ display: "flex", gap: 12, fontSize: 19, fontWeight: 500, color: C.ink3 }}>
          <span style={{ color: C.accText, fontWeight: 700 }}>reelsaw.com</span>
          <span>·</span>
          <span>{t(msg`Open source, AGPL-3.0`)}</span>
        </div>
      </div>
      <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center", paddingRight: 20 }}>{art}</div>
    </div>,
    { ...ogSize, fonts: fontList },
  );
}

/**
 * Fit a meta description on the card (three lines at most): the whole text when short, else the longest run of
 * whole sentences, else the first clause (up to a colon, else the first comma past 60 characters), else words with an ellipsis.
 */
export function ogBlurb(text: string, max = 130) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  // whole sentences, never ending inside a parenthesis ("(Reelsaw, AGPL-3.0. OpenShorts, MIT)" is one aside)
  const balanced = (x: string) => x.split("(").length === x.split(")").length;
  let out = "";
  let run = "";
  for (const sentence of oneLine.split(/(?<=[.!?])\s+/)) {
    run = run ? `${run} ${sentence}` : sentence;
    if (run.length > max) break;
    if (balanced(run)) out = run;
  }
  if (out) return out;
  const head = oneLine.slice(0, max);
  const cut = (re: RegExp) => [...head.matchAll(re)].map((m) => head.slice(0, m.index)).filter((c) => balanced(c));
  const clause = cut(/[:;]\s/g).find((c) => c.length >= 40) ?? cut(/,\s/g).find((c) => c.length >= 60);
  if (clause) return `${clause}.`;
  return `${oneLine
    .slice(0, max - 1)
    .replace(/\s+\S*$/, "")
    .replace(/[,;:]$/, "")
    .trimEnd()}…`;
}
