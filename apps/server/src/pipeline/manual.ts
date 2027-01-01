import { requestRender } from "./lifecycle.js";
import {
  TEASER_PROMPT_VERSION,
  clipWords,
  decideTeaser,
  teaserAnswers,
  teaserAnswersSchema,
  teaserEvent,
  unsavedTeaserAnswers,
  type TeaserClip,
} from "./teaser.js";
/**
 * Clips the user carved out of the transcript.
 *
 *  exact – keep the user's bounds; the AI only writes title / hook / caption / hashtags and scores it
 *  ai    – the selection is a search window: find the best standalone moment inside it (same map +
 *          rubric scoring as full analysis), falling back to the whole selection if nothing fits
 *
 * Runs as its own queue job (`clip.prepare`) so it is resumable; afterwards the clip is rendered.
 */
import { and, eq, isNull, ne } from "drizzle-orm";
import { generateText, Output, NoObjectGeneratedError } from "ai";
import { z } from "zod";
import { schema } from "../db/index.js";
import { ProjectGoneError, StageTimeoutError, StaleJobError, type StageContext } from "./common.js";
import { snapCandidate } from "./analyze.js";
import { abortOpt, callSignal, isAbortError } from "./steps.js";
import {
  MAP_PROMPT_VERSION,
  supportedNamesRule,
  SCORE_PROMPT_VERSION,
  aggregateScores,
  chunkTranscript,
  extractJson,
  lacksCaption,
  mapChunk,
  normalizeCandidate,
  distinctTitles,
  scoreBatches,
  scoreItem,
  scoreSample,
  type LlmOpts,
  type ScoreInput,
  type ScoreResult,
  type SelectContext,
} from "./select.js";
import type { Logger } from "../log.js";
import { mapLimit } from "../lib/batch.js";
import { isSelfHostedModel } from "../ai/self-hosted.js";
import { fmtTs } from "./transcript.js";
import { outputLanguage, outputLanguageRule } from "./language.js";
import { sentenceRules } from "./thought.js";
import { clipCandidateSchema, clipLayers, type ClipCandidate, type TranscriptSegment, plural } from "@reelsaw/shared";
import { bumpersForNewClip, layersForNewClip, templateForNewClips } from "../library/templates.js";
import { syncClipsRefs } from "../library/refs.js";

const describeSchema = z.object({
  title: z.string(),
  hook: z.string(),
  caption: z.string().default(""),
  hashtags: z.array(z.string()).max(8).default([]),
});

/** Bump when the describe prompt changes: saved describe steps (job_steps) are keyed on it. */
export const DESCRIBE_PROMPT_VERSION = "describe-2";

function segmentsIn(segments: TranscriptSegment[], start: number, end: number) {
  return segments.filter((s) => s.end > start + 0.05 && s.start < end - 0.05);
}

/** The prompt that writes a title, hook, caption and hashtags for a clip the user cut themselves. */
export function buildDescribePrompt(title: string, text: string, language?: string | null): string {
  return `You write packaging for short-form clips (TikTok / Shorts / Reels) cut from a longer video titled "${title}".

Clip transcript:
${text}

Write:
- "title": specific, punchy, max 80 characters, never generic
- "hook": a 3-8 word on-screen text overlay in the voice of a creator, not a summary
- "caption": the post text, 1-2 sentences that make people watch, no hashtags
- "hashtags": up to 6, without the # symbol
${supportedNamesRule('"title", "hook" and "caption"', title, text)}${outputLanguageRule(language, "all four")}
Respond with JSON only: {"title":"...","hook":"...","caption":"...","hashtags":["..."]}`;
}

export async function describe(o: LlmOpts, title: string, text: string, language?: string | null): Promise<z.infer<typeof describeSchema>> {
  const prompt = buildDescribePrompt(title, text, language);
  try {
    const { output } = await generateText({
      model: o.model,
      prompt,
      ...abortOpt(callSignal(o.signal, o.timeoutMs)),
      maxRetries: 2,
      temperature: 0.5,
      output: Output.object({ schema: describeSchema, name: "describe" }),
      telemetry: { isEnabled: o.telemetry, functionId: "manual.describe", recordInputs: false, recordOutputs: false },
    });
    return output;
  } catch (err) {
    if (!NoObjectGeneratedError.isInstance(err)) throw err;
    const r = (extractJson(err.text ?? "") ?? {}) as Record<string, unknown>;
    return {
      title: String(r["title"] ?? text.slice(0, 60)),
      hook: String(r["hook"] ?? ""),
      caption: String(r["caption"] ?? ""),
      hashtags: Array.isArray(r["hashtags"]) ? r["hashtags"].map(String).slice(0, 8) : [],
    };
  }
}

/** The title / hook / caption call as one saved step: clip-scoped, or (analyze, before the clip exists) under its own name. */
export function describeStep(
  ctx: Pick<StageContext, "step">,
  scope: string | { name: string; signal: AbortSignal },
  o: LlmOpts,
  modelId: string,
  unitMs: number,
  title: string,
  text: string,
  language?: string | null,
) {
  return ctx.step(
    typeof scope === "string" ? "describe" : scope.name,
    {
      input: { title, text, ...(outputLanguage(language) ? { language: outputLanguage(language) } : {}) },
      model: modelId,
      promptVersion: DESCRIBE_PROMPT_VERSION,
    },
    (sig) => describe({ ...o, signal: sig, timeoutMs: undefined }, title, text, language),
    { schema: describeSchema, timeoutMs: unitMs, model: modelId, ...(typeof scope === "string" ? { clipId: scope } : { signal: scope.signal }) },
  );
}

/**
 * A user-made clip whose AI preparation never completed (no reasoning note, no scores). Rendering it
 * would produce an untitled clip with the wrong bounds for "ai" mode, so every path that would render
 * it (render worker, re-render, retry, reconciler) routes it back through clip.prepare instead.
 */
export function needsPrepare(c: { origin: string; status: string; reasoning: string; scores: unknown }) {
  return c.status === "preparing" || (c.origin !== "ai" && !c.reasoning && !c.scores);
}
export const prepareModeOf = (c: { origin: string }) => (c.origin === "manual-ai" ? ("ai" as const) : ("exact" as const));

type Packaging = Pick<schema.Clip, "title" | "hook" | "caption" | "hashtags" | "emphasis" | "startSec" | "endSec">;

/**
 * What prepare may write: clips.update does not wait for prep, so a field the user changed while the model worked
 * (`current` differs from `started`, the row the job read) keeps the user's value. Bounds move as a pair. The scores
 * and reasoning are prep's own and always land (they also mark the clip prepared).
 */
export function preparedPatch(started: Packaging, current: Packaging, prepared: Packaging): Partial<Packaging> {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const out: Partial<Packaging> = {};
  for (const k of ["title", "hook", "caption", "hashtags", "emphasis"] as const) if (same(started[k], current[k])) Object.assign(out, { [k]: prepared[k] });
  if (started.startSec === current.startSec && started.endSec === current.endSec) Object.assign(out, { startSec: prepared.startSec, endSec: prepared.endSec });
  return out;
}

/**
 * Rubric scores for candidates as one saved step (clip-scoped): the batches' raw answers are what is stored, and the
 * totals are worked out from them. A cancelled or timed-out call is never swallowed (scoreSample rethrows it).
 */
export async function scoreStep(
  ctx: Pick<StageContext, "step">,
  name: string,
  clipId: string,
  o: LlmOpts,
  modelId: string,
  unitMs: number,
  items: ScoreInput[],
  sc: SelectContext,
): Promise<Map<number, ScoreResult>> {
  const batches = scoreBatches(items);
  const answers = await ctx.step(
    name,
    { input: items, model: modelId, promptVersion: SCORE_PROMPT_VERSION, params: { sc, samples: 1 } },
    async (sig) => {
      const out: Array<z.infer<typeof scoreItem>> = [];
      for (const b of batches) out.push(...(await scoreSample({ ...o, signal: sig, timeoutMs: undefined }, b, sc, 1)));
      return out;
    },
    { schema: z.array(scoreItem), timeoutMs: unitMs * Math.max(1, batches.length), model: modelId, clipId },
  );
  return aggregateScores(items, sc, [answers]);
}

/**
 * The "ai" mode search over the user's selection: windowed like a full analysis (a long selection in one prompt is read
 * badly and times out), every window a saved clip-scoped step so a retry maps only the windows still missing. A window
 * the model answered badly is skipped; a timeout, a cancel or a superseded job ends the run.
 */
export async function mapSelection(
  ctx: Pick<StageContext, "step" | "signal" | "progress">,
  o: LlmOpts,
  a: { inside: TranscriptSegment[]; sc: SelectContext; clipId: string; modelId: string; unitMs: number; concurrency: number; log: Logger },
): Promise<ClipCandidate[]> {
  const chunks = chunkTranscript(a.inside);
  const candidatesSchema = z.array(clipCandidateSchema);
  let mapped = 0;
  const perChunk = await mapLimit(chunks, a.concurrency, async (ch, i) => {
    ctx.signal.throwIfAborted();
    const found = await ctx
      .step(
        `map:${i}`,
        { input: { lines: ch.lines, start: ch.start, end: ch.end }, model: a.modelId, promptVersion: MAP_PROMPT_VERSION, params: a.sc },
        (sig) => mapChunk({ ...o, signal: sig, timeoutMs: undefined }, ch, a.sc),
        { schema: candidatesSchema, timeoutMs: a.unitMs, model: a.modelId, clipId: a.clipId },
      )
      .catch((err: unknown): ClipCandidate[] => {
        if (err instanceof StageTimeoutError || err instanceof StaleJobError || err instanceof ProjectGoneError || isAbortError(err) || ctx.signal.aborted)
          throw err;
        a.log.warn({ err, window: i }, "candidate search failed for a window");
        return [];
      });
    await ctx
      .progress(0.1 + 0.4 * (++mapped / chunks.length), `Looking for the best moment in your selection (${mapped}/${chunks.length})`, { clipId: a.clipId })
      .catch(() => {});
    return found;
  });
  return perChunk.flat();
}

export async function prepareClip(ctx: StageContext, clipId: string, mode: "exact" | "ai") {
  const { svc, db, projectId } = ctx;
  const clip = await db.query.clips.findFirst({ where: eq(schema.clips.id, clipId) });
  if (!clip || clip.deletedAt || !needsPrepare(clip)) return; // deleted, or already prepared before a crash
  const project = await ctx.project();
  const transcript = await db.query.transcripts.findFirst({ where: eq(schema.transcripts.projectId, projectId) });
  if (!transcript) throw new Error("Transcript missing");
  const settings = project.settings;
  const segments = transcript.segments;
  const durationSec = project.durationSec ?? transcript.words.at(-1)?.end ?? clip.endSec;
  const log = ctx.log.child({ clipId, mode });
  const modelId = svc.models.get().language;
  const unitMs = ctx.unitTimeoutMs(modelId);
  // each call is a saved, clip-scoped step with its own limit (inside a step the step's signal carries it)
  const o: LlmOpts = { model: await svc.ai.languageModel(), signal: ctx.signal, telemetry: svc.otel.enabled, log, timeoutMs: unitMs };
  const selfHosted = isSelfHostedModel(svc, modelId);
  const concurrency = svc.config.ANALYZE_CONCURRENCY || (selfHosted ? 1 : 4);
  const selLen = clip.endSec - clip.startSec;

  let pick: ClipCandidate = {
    title: clip.title,
    hook: clip.hook,
    startSec: clip.startSec,
    endSec: clip.endSec,
    score: 50,
    reasoning: clip.reasoning,
    caption: "",
    hashtags: [],
  };
  let note = clip.rangeId ? "One of the project's ranges, kept as one clip." : "Created from a transcript selection.";

  if (mode === "ai") {
    await ctx.progress(0.1, "Looking for the best moment in your selection", { clipId });
    const inside = segmentsIn(segments, clip.startSec, clip.endSec);
    const minSec = Math.max(5, Math.min(settings.minClipSeconds, Math.round(selLen * 0.4)));
    const maxSec = Math.max(minSec + 1, Math.min(settings.maxClipSeconds, Math.ceil(selLen)));
    const sc: SelectContext = {
      title: project.title,
      durationSec,
      minSec,
      maxSec,
      focus: settings.focus,
      instructions: settings.instructions,
      ...(outputLanguage(transcript.language) ? { language: outputLanguage(transcript.language) } : {}),
    };
    const found = await mapSelection(ctx, o, { inside, sc, clipId, modelId, unitMs, concurrency, log });
    const local = { ...settings, minClipSeconds: minSec, maxClipSeconds: maxSec };
    const rules = sentenceRules(transcript.words, transcript.language);
    const snapped = found
      .map((c) =>
        snapCandidate(c, inside, transcript.sceneCuts ?? [], local, durationSec, {
          words: transcript.words,
          log,
          bounds: [clip.startSec, clip.endSec],
          rules,
        }),
      )
      .filter((c): c is ClipCandidate => !!c && c.startSec >= clip.startSec - 1 && c.endSec <= clip.endSec + 1);
    log.info(
      { selection: [clip.startSec, clip.endSec], minSec, maxSec, modelPicks: found.map((c) => [c.startSec, c.endSec]), usable: snapped.length },
      "searched selection",
    );
    if (snapped.length) {
      await ctx.progress(0.5, `Scoring ${plural(snapped.length, "option")}`, { clipId });
      const texts = snapped.map((c, id) => ({
        id,
        durationSec: c.endSec - c.startSec,
        text: segmentsIn(segments, c.startSec, c.endSec)
          .map((s) => s.text.trim())
          .join(" "),
      }));
      const scored = await scoreStep(ctx, "pick-score", clipId, o, modelId, unitMs, texts, sc);
      const best = snapped.map((c, id) => ({ c, t: scored.get(id)?.total ?? c.score })).sort((a, b) => b.t - a.t)[0]!;
      pick = best.c;
      note = `AI picked ${fmtTs(pick.startSec)}–${fmtTs(pick.endSec)} from your selection (${plural(snapped.length, "option")}). ${pick.reasoning}`;
    } else {
      note = "No tighter standalone moment found inside the selection; kept all of it.";
    }
  }

  // exact clips (and AI fallbacks) still need packaging
  const text = segmentsIn(segments, pick.startSec, pick.endSec)
    .map((s) => s.text.trim())
    .join(" ")
    .slice(0, 4000);
  if (mode === "exact" || lacksCaption(pick)) {
    await ctx.progress(0.6, "Writing title, hook and caption", { clipId });
    const d = await describeStep(ctx, clipId, o, modelId, unitMs, project.title, text, transcript.language);
    pick = normalizeCandidate({ ...pick, title: d.title || pick.title, hook: d.hook || pick.hook, caption: d.caption, hashtags: d.hashtags });
  }
  await ctx.progress(0.8, "Scoring", { clipId });
  const sc: SelectContext = { title: project.title, durationSec, minSec: 1, maxSec: 9999, focus: settings.focus };
  const scored = (await scoreStep(ctx, "score", clipId, o, modelId, unitMs, [{ id: 0, durationSec: pick.endSec - pick.startSec, text }], sc)).get(0);

  // the cold open (pipeline/teaser.ts): suggested for every clip, applied in `auto` only to a clip the AI bounded; a
  // person's exact bounds get the suggestion to take or leave
  const coldOpen = settings.coldOpen ?? "suggest";
  let cold: ReturnType<typeof decideTeaser> | null = null;
  if (coldOpen !== "off") {
    await ctx.progress(0.9, "Looking for a cold open", { clipId });
    const tc: TeaserClip = {
      title: pick.title,
      hook: pick.hook,
      words: clipWords(transcript.words, pick.startSec, pick.endSec),
      startSec: pick.startSec,
      endSec: pick.endSec,
    };
    const answers = await ctx
      .step(
        "teaser",
        { input: tc, model: modelId, promptVersion: TEASER_PROMPT_VERSION, params: { samples: 1 } },
        (sig) => teaserAnswers({ ...o, signal: sig, timeoutMs: undefined }, tc, 1),
        { schema: teaserAnswersSchema, timeoutMs: unitMs, model: modelId, clipId },
      )
      // a failed call is not saved, so a retry asks again
      .catch(unsavedTeaserAnswers);
    cold = decideTeaser(answers, tc, mode === "ai" ? coldOpen : "suggest");
  }

  const template = await templateForNewClips(db, project.userId, settings.layerTemplateId, log);
  const prepared: Packaging = {
    title: pick.title.slice(0, 120),
    hook: pick.hook.slice(0, 80),
    caption: (pick.caption ?? "").slice(0, 300),
    hashtags: pick.hashtags.map((h) => h.replace(/^#/, "")).slice(0, 8),
    emphasis: scored?.emphasis.length ? scored.emphasis : null,
    startSec: Number(pick.startSec.toFixed(2)),
    endSec: Number(pick.endSec.toFixed(2)),
  };
  // packaging written, announced and the render queued in one commit
  await svc.tx(async (u) => {
    // the row as it is now, locked: the user's edits since this job read it win (preparedPatch)
    const [cur] = await u.db
      .select()
      .from(schema.clips)
      .where(and(eq(schema.clips.id, clipId), isNull(schema.clips.deletedAt)))
      .for("update");
    if (!cur || !needsPrepare(cur)) return log.info("clip deleted or prepared meanwhile; nothing to write");
    const patch = preparedPatch(clip, cur, prepared);
    if (patch.title !== undefined) {
      // a new clip's title is the model's packaging: it must not repeat a title the project already has
      const others = await u.db
        .select({ title: schema.clips.title })
        .from(schema.clips)
        .where(and(eq(schema.clips.projectId, projectId), ne(schema.clips.id, clipId), isNull(schema.clips.deletedAt)));
      const title =
        distinctTitles(
          [{ title: patch.title, hook: patch.hook ?? cur.hook }],
          others.map((o) => o.title),
        )[0]?.title ?? patch.title;
      if (title !== patch.title) log.debug({ from: patch.title, to: title }, "clip retitled: title already used");
      patch.title = title.slice(0, 120);
    }
    const bounds = { startSec: patch.startSec ?? cur.startSec, endSec: patch.endSec ?? cur.endSec };
    // the project's layer template, placed against the final bounds; a clip that already has layers keeps them, and
    // an intro / outro the user already chose for it wins over the template's
    const layers = clipLayers(cur).length ? null : layersForNewClip(template, bounds);
    const bumpers = template?.bumpers ? bumpersForNewClip(template, cur.bumpers) : undefined;
    // the suggestion fits the bounds it was made for: when the person moved them meanwhile, it is left out
    const fitCold = cold && bounds.startSec === prepared.startSec && bounds.endSec === prepared.endSec ? cold : null;
    const applied = fitCold?.teaser && !cur.teaser ? fitCold.teaser : null;
    const teaserPatch = fitCold ? { teaserSuggestion: fitCold.suggestion, ...(applied ? { teaser: applied } : {}) } : {};
    await requestRender(svc, u, projectId, clipId, {
      ...teaserPatch,
      ...patch,
      score: scored?.total ?? 50,
      scores: scored?.scores ?? null,
      reasoning: note.slice(0, 1000),
      ...(layers ? { layers } : {}),
      ...(bumpers !== undefined ? { bumpers } : {}),
    });
    if (layers || bumpers !== undefined)
      await syncClipsRefs(u.db, projectId, [
        { id: clipId, bumpers: bumpers !== undefined ? bumpers : cur.bumpers, layers: layers ?? cur.layers, overlays: cur.overlays, audio: cur.audio },
      ]);
    await u.emit("clip.created", { projectId: projectId, clipId, index: cur.index, title: patch.title ?? cur.title });
    if (fitCold) await u.emit("clip.teaser_suggested", teaserEvent(projectId, clipId, fitCold.suggestion, applied));
  });
  void db;
}
