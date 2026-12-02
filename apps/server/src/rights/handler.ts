/**
 * Collects the clip-rights report once a source is ingested, after the commit and off the pipeline's path: a slow or
 * failing source never delays the clips. The report lands on `projects.source_meta.rights`, which get_project (web,
 * MCP, CLI) already returns.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { EventHandler } from "../event-handlers.js";
import { modelCallTimeoutMs } from "../pipeline/common.js";
import { collectRights } from "./collect.js";
import { providerDeps } from "./deps.js";
import { RIGHTS_PROVIDERS } from "./providers/index.js";
import { rightsReportSchema } from "@reelsaw/shared";
import { RIGHTS_VERSION, sourceFacts } from "./signals.js";

/** The deadline of a provider that needs no model (licence, campaign index); a model's is modelCallTimeoutMs. */
const PROVIDER_TIMEOUT_MS = 60_000;

export const checkClipRights: EventHandler<"stage.completed"> = {
  key: ({ event }) => (event.payload.stage === "ingest" ? `rights:${event.payload.projectId}` : null),
  // a retried or refetched ingest while one is waiting is the same question
  coalesce: true,
  oneAtATime: true,
  // a self-hosted model may have to load first (600 s per call by default): a run must not expire under it
  queue: { expireInSeconds: 3600 },
  handle: async ({ event, svc, signal }) => {
    const projectId = event.payload.projectId;
    const log = svc.log.child({ module: "rights", projectId });
    const db = svc.database.db;
    const [project] = await db
      .select({ sourceMeta: schema.projects.sourceMeta, sourceUrl: schema.projects.sourceUrl })
      .from(schema.projects)
      .where(and(eq(schema.projects.id, projectId), isNull(schema.projects.deletedAt)));
    if (!project) return;
    const facts = sourceFacts(project.sourceMeta, project.sourceUrl);
    const stored = rightsReportSchema.safeParse(project.sourceMeta?.["rights"]);
    // already known for this video, from every source: a report with a failed source is collected again
    const complete = stored.success && stored.data.sources.every((s) => s.status !== "failed");
    if (complete && stored.data.version === RIGHTS_VERSION && stored.data.videoId === facts.videoId) return;
    const report = await collectRights(RIGHTS_PROVIDERS, facts, providerDeps(svc, log), {
      now: new Date(),
      timeoutMs: PROVIDER_TIMEOUT_MS,
      modelTimeoutMs: modelCallTimeoutMs(svc, svc.models.get().language),
      signal,
    });
    // one atomic merge: ingest may rewrite source_meta meanwhile, and only the videoId it is about may take the report
    await db
      .update(schema.projects)
      .set({ sourceMeta: sql`coalesce(${schema.projects.sourceMeta}, '{}'::jsonb) || jsonb_build_object('rights', ${JSON.stringify(report)}::jsonb)` })
      .where(
        and(
          eq(schema.projects.id, projectId),
          report.videoId === null ? sql`${schema.projects.sourceMeta}->>'videoId' is null` : sql`${schema.projects.sourceMeta}->>'videoId' = ${report.videoId}`,
        ),
      );
    log.info({ verdict: report.verdict, signals: report.signals.length, sources: report.sources }, "clip rights checked");
  },
};
