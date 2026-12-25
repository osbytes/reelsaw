/** The part of a pipeline stage's context that joining a sparse source needs, on this machine's ffmpeg. */
import { probeInfo } from "../media.js";
import type { StageContext } from "../pipeline/common.js";
import type { EvalContext } from "./framework.js";

const probeMedia = async (ctx: EvalContext, file: string) =>
  probeInfo(
    JSON.parse(
      (await ctx.exec(ctx.config().FFPROBE_PATH, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file])).toString(),
    ) as Parameters<typeof probeInfo>[0],
  );

/** the services `buildSparseSource` uses, on this machine's ffmpeg */
export const stageContext = (ctx: EvalContext): StageContext =>
  ({
    projectId: "eval",
    signal: new AbortController().signal,
    log: ctx.log,
    svc: {
      media: {
        ffprobe: (file: string) => probeMedia(ctx, file),
        ffmpeg: (argv: string[]) => ctx.exec(ctx.config().FFMPEG_PATH, ["-hide_banner", "-v", "error", ...argv]),
      },
      resources: { withCpu: (_: unknown, fn: (threads: number) => unknown) => fn(2) },
    },
  }) as unknown as StageContext;
