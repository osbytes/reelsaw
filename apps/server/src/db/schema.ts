import { sql } from "drizzle-orm";
import type { EventType } from "../event-types.js";
import type { SignupRuleAction, SignupRuleKind } from "../signup-rules-schema.js";
import { pgTable, text, timestamp, boolean, integer, real, jsonb, bigserial, bigint, numeric, index, uniqueIndex, primaryKey } from "drizzle-orm/pg-core";
import type {
  EmailPrefSource,
  EndCause,
  EmailTopic,
  ProjectSettings,
  UserProjectDefaults,
  ProjectStatus,
  RunReason,
  ClipStatus,
  Word,
  TranscriptSegment,
  ReframeMode,
  TranscriptFlag,
  RefineStatus,
  LayoutSection,
  DetectedSegment,
  StyleOverride,
  ClipScores,
  ClipOrigin,
  ClipDiagnostics,
  ClipBumpers,
  ClipOverlay,
  ClipAudio,
  ClipLayer,
  TemplateLayer,
  AssetProvenance,
  RenderedCaptions,
  Teaser,
  TeaserSuggestion,
  SourceOverlay,
  TextProfile,
  DecisionKind,
  SourceRef,
  RangeMode,
  RangeOrigin,
  SocialPlatform,
  SocialPostStatus,
  SocialPrivacy,
} from "@reelsaw/shared";

export const USER_ROLES = ["user", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

// ---------- Better Auth core tables ----------

export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    /** admin: sees system settings and manages users. The first account is admin. */
    role: text("role").$type<UserRole>().default("user").notNull(),
    /** null = waiting for an admin (SIGNUP_MODE=approval). */
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    banned: boolean("banned").default(false).notNull(),
    banReason: text("ban_reason"),
    /** one key per real mailbox (abuse.ts `emailKey`); unique, so `a.b+x@gmail.com` cannot register twice */
    emailKey: text("email_key"),
    /** the address the sign-up came from (behind the proxy's headers); null when unknown */
    signupIp: text("signup_ip"),
    /** abuse flags computed hourly (abuse.ts); shown on the Users page, never acted on automatically */
    flags: jsonb("flags").$type<string[]>().notNull().default([]),
    /**
     * The sign-up rule that sent this account to approval (`hold`, signup-rules.ts), as it read then
     * ("ip 203.0.113.0/24"); null otherwise. Admins see it; the account never does.
     */
    heldBy: text("held_by"),
    /** operator set a temporary password (`reelsaw set-password --must-change`); the account must choose theirs before using the app */
    mustChangePassword: boolean("must_change_password").default(false).notNull(),
    /** language of this account's emails, notices and messages (a SHIPPED_LOCALES code); null = the browser's, English in mail (notify/locale.ts) */
    locale: text("locale"),
    /** IANA zone the days in its emails and notices are read in; null = UTC in mail, the browser's own on screen */
    timeZone: text("time_zone"),
    /** last seen in the web app (visible tab with recent input) or over MCP, coalesced (presence.ts). Null until then. */
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    // admin Users search: ILIKE '%q%' and word similarity on name and email
    index("user_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
    index("user_email_trgm_idx").using("gin", t.email.op("gin_trgm_ops")),
    uniqueIndex("user_email_key_idx").on(t.emailKey),
    index("user_signup_ip_idx").on(t.signupIp, t.createdAt),
    // the Users filter "held by this rule" (accounts-list.ts); most accounts have none
    index("user_held_by_idx").on(t.heldBy).where(sql`${t.heldBy} is not null`),
    // the admin Users list order (accounts-list.ts `approvedRank`): pending first, then newest. NULLS FIRST is what
    // `order by … desc` means, so the index matches the query (the columns are never null)
    index("user_list_idx").on(sql`(case when ${t.approvedAt} is null then 0 else 1 end)`, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
  ],
);

/**
 * Admin rules applied to each sign-up (signup-rules.ts): an address or range, an email glob, a domain or an abuse
 * flag, and what a match does (hold for approval, block, allow). A small list (MAX_SIGNUP_RULES) read whole per sign-up.
 */
export const signupRules = pgTable(
  "signup_rules",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<SignupRuleKind>().notNull(),
    /** normalized (signup-rules.ts `normalizePattern`): lower-case email and domain, an address or CIDR range as typed */
    pattern: text("pattern").notNull(),
    action: text("action").$type<SignupRuleAction>().notNull(),
    note: text("note"),
    /** the address of the admin who added it, as it was then ("cli" from the operator CLI) */
    createdBy: text("created_by"),
    /** sign-ups it decided (blocked ones included); bumped atomically at sign-up */
    hits: integer("hits").notNull().default(0),
    lastHitAt: timestamp("last_hit_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // one rule per pattern: two rules on the same address with different actions would read as a contradiction
  (t) => [uniqueIndex("signup_rules_pattern_idx").on(t.kind, t.pattern)],
);
export type SignupRuleRow = typeof signupRules.$inferSelect;

/**
 * Fonts an admin uploaded (fonts.ts): instance-wide, beside the ones in the image (`TEXT_FONTS`). Any account can pick
 * one for its captions, hooks and text layers; every render job copies them to `DATA_DIR/fonts` and points libass at
 * that folder. Removing one is for good: clips that used it fall back to the instance caption font on their next render.
 */
export const fonts = pgTable(
  "fonts",
  {
    id: text("id").primaryKey(),
    /** the family as fontconfig reads it from the file (`fc-scan`), the name styles and layers store */
    family: text("family").notNull(),
    /** `fonts/<id><ext>` in the store */
    storageKey: text("storage_key").notNull(),
    /** the uploaded file name, for the list */
    filename: text("filename").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** the address of the admin who added it, as it was then ("cli" from the operator CLI) */
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // one file per family: a second would make which face libass picks a coin toss
  (t) => [uniqueIndex("fonts_family_idx").on(sql`lower(${t.family})`)],
);
export type FontRow = typeof fonts.$inferSelect;

/** Per-account request counter for the mutation rate limit (abuse.ts `checkRequestRate`): one row per user and minute, pruned hourly. */
export const userRate = pgTable(
  "user_rate",
  {
    userId: text("user_id").notNull(),
    bucket: timestamp("bucket", { withTimezone: true }).notNull(),
    n: integer("n").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.bucket] })],
);

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user_id_idx").on(t.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("account_user_id_idx").on(t.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);

// ---------- App tables ----------

/** Better Auth api-key plugin (@better-auth/api-key): bearer tokens for the MCP server and the HTTP API. */
export const apikey = pgTable(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull().default("default"),
    name: text("name"),
    start: text("start"),
    prefix: text("prefix"),
    key: text("key").notNull(),
    referenceId: text("reference_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    refillInterval: integer("refill_interval"),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at"),
    enabled: boolean("enabled").default(true).notNull(),
    rateLimitEnabled: boolean("rate_limit_enabled").default(true).notNull(),
    rateLimitTimeWindow: integer("rate_limit_time_window"),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0).notNull(),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request"),
    expiresAt: timestamp("expires_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (t) => [index("apikey_reference_id_idx").on(t.referenceId), index("apikey_key_idx").on(t.key)],
);

/** One row per language-model call, for usage per user (tokens, latency). Written by the LLM middleware. */
export const llmUsage = pgTable(
  "llm_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id"),
    projectId: text("project_id"),
    stage: text("stage"),
    call: text("call"),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    ms: integer("ms").notNull().default(0),
    ok: boolean("ok").notNull().default(true),
    /** USD the provider reported for the call (AI Gateway does); null when it did not say */
    costUsd: numeric("cost_usd", { precision: 14, scale: 8, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("llm_usage_user_id_idx").on(t.userId, t.createdAt)],
);

/**
 * One row per project that used minutes: written at create, duration filled at ingest, first finish recorded
 * once. Survives project delete, purge and "forget what Reelsaw learned" so monthly minutes, first-video-free,
 * admin usage and the ready email's milestones cannot be reset by deleting or forgetting.
 * Not pruned by time: first-video-free reads the account's earliest row, so a retention cut would hand out a
 * second free video (and a cut shorter than a billing period would undercount minutes). One small row per
 * project ever created; the rows go with the account (`removeUser`).
 */
export const sourceUsage = pgTable(
  "source_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id").notNull(),
    /** the project that consumed the minutes; no FK, so a purge of the project keeps this row */
    projectId: text("project_id").notNull(),
    /**
     * 0 = the project's own row (created with it; first-video-free, hourly creates and the milestones read only these);
     * 1, 2, … = an extension of a partly processed video (extendProject), dated when it was asked for, so its minutes
     * count in that period, not the one the project was created in.
     */
    part: integer("part").notNull().default(0),
    /** seconds of source this row processes (part 0: the video, or the start a partial project covers); null until ingest knows the length; minutes only count once it is set */
    durationSec: real("duration_sec"),
    /** when the project was created, or the extension asked for (the window minutes and hourly creates count in) */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** the project's first project.done (events.id), set once; the ready email's "That's 10 projects" counts these */
    firstDoneEventId: bigint("first_done_event_id", { mode: "number" }),
  },
  (t) => [uniqueIndex("source_usage_project_part_idx").on(t.projectId, t.part), index("source_usage_user_id_idx").on(t.userId, t.createdAt)],
);

/**
 * One row per speech-to-text call that reached a provider (cache hits are free and not written), for usage per
 * user: seconds of audio transcribed. Written by the asr hook in services.ts; pruned with llm_usage.
 */
export const sttUsage = pgTable(
  "stt_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id"),
    projectId: text("project_id"),
    stage: text("stage"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    audioSec: real("audio_sec").notNull().default(0),
    ms: integer("ms").notNull().default(0),
    ok: boolean("ok").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("stt_usage_user_id_idx").on(t.userId, t.createdAt)],
);

/**
 * Instance-wide settings an admin changes at runtime, one row per key; absent = the environment.
 * `models`: `{ language?, transcription?, align? }` model ids that override AI_MODEL,
 * TRANSCRIPTION_MODEL and TRANSCRIPT_ALIGN_MODEL (see ai/models.ts). Keys never live here.
 */
export const instanceSettings = pgTable("instance_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull().default({}),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
export type InstanceSettingsRow = typeof instanceSettings.$inferSelect;

/**
 * Provider credentials an admin entered in Settings (ai/providers.ts). The key is encrypted with a
 * key derived from BETTER_AUTH_SECRET (ai/crypto.ts) and never leaves the server; the UI only sees
 * its last characters. A row overrides the environment for that provider; absent = the environment.
 */
export const providerSettings = pgTable("provider_settings", {
  provider: text("provider").primaryKey(),
  apiKeyEnc: text("api_key_enc"),
  /** last 4 characters, for the UI */
  apiKeyHint: text("api_key_hint"),
  baseUrl: text("base_url"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
export type ProviderSettingsRow = typeof providerSettings.$inferSelect;

/** Per-user settings. One row per user, created on first write; absent = defaults. */
export const userSettings = pgTable("user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** applied under the built-in defaults and over-ridden by what the new-project form sends */
  projectDefaults: jsonb("project_defaults").$type<UserProjectDefaults>().notNull().default({}),
  /** admin-set overrides of the instance quotas (hosted); keys match the MAX_* settings */
  limits: jsonb("limits").$type<Record<string, number>>().notNull().default({}),
  /** admin's per-user watermark decision: true / false; null = follow the plan and the instance setting (quota.ts `watermarkFor`) */
  watermark: boolean("watermark"),
  /** admin's per-user queue priority (points on each job's fair-share priority); null = follow the plan (quota.ts `queuePriorityFor`) */
  queuePriority: integer("queue_priority"),
  /** admin's per-user resource ceiling (the most cores and memory the account's leases hold at once); null = follow the plan (quota.ts `resourceCeilingFor`) */
  resources: jsonb("resources").$type<{ maxCores: number; maxMemMB: number }>(),
  /** record this user's accepts, rejects and edits in user_decisions (decisions/service.ts); off stops recording, keeps what exists */
  learnFromDecisions: boolean("learn_from_decisions").notNull().default(true),
  /**
   * The project an upgrade started from (an offer on its page or its Download) and when checkout began: after the plan
   * change only that project is finished and rendered without the watermark by itself (projects/after-upgrade.ts);
   * the others wait for the owner's pick. Read for a day after `upgradeProjectAt`.
   */
  upgradeProjectId: text("upgrade_project_id"),
  upgradeProjectAt: timestamp("upgrade_project_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
export type UserSettingsRow = typeof userSettings.$inferSelect;

export const uploads = pgTable(
  "uploads",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    storageKey: text("storage_key").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("uploads_user_id_idx").on(t.userId)],
);

/**
 * The user's library: intros / outros, logos, stickers, b-roll, music and sound effects. Immutable: replacing
 * one is a new row, so a cache keyed by id is correct and a clip's diagnostics say exactly which version it
 * used. Soft-deleted rows still resolve at render time so projects that snapshotted the id keep working.
 * Storage keys are stored in full (`source_key`), so rows made before the rename keep their `bumpers/<id>/…`
 * objects and new rows write `assets/<id>/…`.
 */
export const assets = pgTable(
  "assets",
  {
    id: text("id").primaryKey(),
    /** the account that uploaded it; null = an instance-shared row (imported from the catalog or a provider, visible to every account) */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"video" | "image" | "audio">().notNull().default("video"),
    /** exact format (image/svg+xml, image/gif, video/mp4, audio/mpeg…); null for rows made before it existed */
    mime: text("mime"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /** where an imported item came from and its license; null for the user's own uploads */
    provenance: jsonb("provenance").$type<AssetProvenance>(),
    /** came from the Reelsaw catalog (shown with a badge; otherwise an ordinary row) */
    system: boolean("system").notNull().default(false),
    name: text("name").notNull(),
    durationSec: real("duration_sec").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    hasAudio: boolean("has_audio").notNull(),
    sourceKey: text("source_key").notNull(),
    /** 270x480 jpg for pickers and cards; null until generated (made lazily for older assets) */
    thumbnailKey: text("thumbnail_key"),
    sizeBytes: integer("size_bytes").notNull(),
    /** sha256 of the uploaded file, to refuse duplicates; null for assets added before it existed (no backfill) */
    contentHash: text("content_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("assets_user_idx").on(t.userId),
    index("assets_hash_idx").on(t.userId, t.contentHash),
    // the hourly purge looks for removed assets across all users
    index("assets_deleted_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    // one instance-shared row per catalog / provider item (and Iconify colour), however many accounts import it
    uniqueIndex("assets_shared_source_idx")
      .on(sql`(${t.provenance}->>'provider')`, sql`(${t.provenance}->>'externalId')`, sql`coalesce(${t.provenance}->>'variant', '')`)
      .where(sql`${t.userId} is null and ${t.deletedAt} is null`),
  ],
);
export type Asset = typeof assets.$inferSelect;
/** @deprecated use Asset */
export type LibraryAsset = Asset;

/**
 * Which library assets a project or clip uses, and how, maintained in the same transaction as the write
 * that changed `clips.layers`, `clips.bumpers` or the project's intro/outro settings. "Used by N", the
 * purge's "still referenced" test and the credits list read this instead of scanning jsonb.
 */
export const assetRefs = pgTable(
  "asset_refs",
  {
    assetId: text("asset_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** null = the project's own settings name the asset */
    clipId: text("clip_id").references(() => clips.id, { onDelete: "cascade" }),
    role: text("role").$type<"intro" | "outro" | "layer">().notNull(),
  },
  (t) => [index("asset_refs_asset_idx").on(t.assetId), index("asset_refs_project_idx").on(t.projectId), index("asset_refs_clip_idx").on(t.clipId)],
);
export type AssetRef = typeof assetRefs.$inferSelect;

/**
 * Layer templates: a named set of layers whose windows are placed by a timing mode (head / tail / fill /
 * relative) instead of absolute seconds, so one template fits a 15 s clip and a 90 s clip (docs/specs/layer-templates.md).
 * Applying one materialises ordinary `clips.layers`; the template itself is never read at render time.
 * Removal is a soft delete, restorable from Deleted or `restore_layer_template`.
 */
export const layerTemplates = pgTable(
  "layer_templates",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** the layers with their timing (TemplateLayer[], max MAX_CLIP_LAYERS) */
    layers: jsonb("layers").$type<TemplateLayer[]>().notNull().default([]),
    /** intro / outro applied with the layers (clip-bumper shape; a missing slot leaves the clip's own); null = none */
    bumpers: jsonb("bumpers").$type<ClipBumpers>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [index("layer_templates_user_idx").on(t.userId, t.updatedAt)],
);
export type LayerTemplate = typeof layerTemplates.$inferSelect;

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    sourceType: text("source_type").$type<"url" | "upload">().notNull(),
    sourceUrl: text("source_url"),
    sourceKey: text("source_key"),
    sourceMeta: jsonb("source_meta").$type<Record<string, unknown>>(),
    durationSec: real("duration_sec"),
    /**
     * The pipeline works on [0, source_limit_sec) of the source; null = all of it. Set by ingest when the account's
     * minutes cover only the start of a long video (a whole number of transcription chunks), raised (or cleared) by
     * extendProject (projects/service.ts) when the minutes are there. `processedEndSec` in @reelsaw/shared reads it.
     */
    sourceLimitSec: real("source_limit_sec"),
    /**
     * An extension in flight: the second the new part starts at. Analyze picks moments only after it (the clips that
     * exist stay) and clears it in the commit that adds the new clips; null = no extension waiting for its picks.
     */
    extendFromSec: real("extend_from_sec"),
    width: integer("width"),
    height: integer("height"),
    status: text("status").$type<ProjectStatus>().notNull().default("queued"),
    /** size of the stored source, for usage; null until ingested or after retention removed it */
    sourceBytes: bigint("source_bytes", { mode: "number" }),
    /** when retention deleted the stored source (row kept; Retry re-fetches) */
    sourceExpiredAt: timestamp("source_expired_at", { withTimezone: true }),
    /** the owner pinned it (Keep): the retention sweep leaves its source, its clips and the project itself alone (retention.ts) */
    retentionKeep: boolean("retention_keep").notNull().default(false),
    /**
     * When the retention sweep last told the owner something of this project is about to go (`retention.notice`). With
     * RETENTION_NOTICE_DAYS on, nothing goes sooner than that many days after a notice that covered it (retention.ts `dueSql`).
     * Written without touching updated_at, which is the clock the policy counts from.
     */
    retentionNoticeAt: timestamp("retention_notice_at", { withTimezone: true }),
    /**
     * The notice stamped in `retention_notice_at` still has to reach the owner by email (notify/retention.ts). While it
     * is set nothing of the project goes; the email clears it and moves the stamp to when it was sent, so removal waits
     * the notice days after the email. Never set for an owner who gets no email (the stamp is the notice then).
     */
    retentionMailPending: boolean("retention_mail_pending").notNull().default(false),
    stage: text("stage"),
    stageProgress: real("stage_progress"),
    /** checkpointed stages: units done, total, seconds left (remaining x rolling median unit time) and that median in ms; null when the stage is not made of steps */
    stageDetail: jsonb("stage_detail").$type<{ done: number; total: number; etaSec: number | null; unitMs: number | null }>(),
    /** explicit runs (see pipeline/lifecycle.ts startRun): how many have started, when and why the current/last one did */
    runSeq: integer("run_seq").notNull().default(0),
    runStartedAt: timestamp("run_started_at", { withTimezone: true }),
    runReason: text("run_reason").$type<RunReason>(),
    /**
     * Version of the project's stage work (ingest → analyze), like clips.render_gen: bumped when a retry, re-analyze,
     * refine or delete supersedes it. Stage jobs carry it and commit only while it is current (see pipeline/common.ts).
     */
    stageSeq: integer("stage_seq").notNull().default(0),
    /** times the reconciler re-enqueued this project's lost job since the last user start or retry; past the limit it fails the project (queue/reconcile.ts) */
    reconcileRequeues: integer("reconcile_requeues").notNull().default(0),
    /** when the stage now running began; stage.completed / stage.failed durations come from it */
    stageStartedAt: timestamp("stage_started_at", { withTimezone: true }),
    error: text("error"),
    /** why it failed (EndCause in @reelsaw/shared: platform, input, quota, or stopped by a person); set with status failed by failedRow (pipeline/common.ts), null on rows from before it was kept */
    failureCause: text("failure_cause").$type<EndCause>(),
    /** an admin cleared this failure from Failed work (ops/failures.ts); a new failure clears it */
    failureDismissedAt: timestamp("failure_dismissed_at", { withTimezone: true }),
    settings: jsonb("settings").$type<ProjectSettings>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    /** soft delete: hidden everywhere, restorable until the purge (DELETED_RETENTION_DAYS) removes the row and its files */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** the owner asked, when deleting it, to forget its decisions too: every purge (theirs or the retention sweep) does; a restore clears it */
    forgetDecisionsOnPurge: boolean("forget_decisions_on_purge").notNull().default(false),
    /**
     * The last `project.done` (events.id) the ready email covered (notify/completion.ts): a later finish, a
     * re-render's, is above it and mailed; null until the first note.
     */
    readyMailedThrough: bigint("ready_mailed_through", { mode: "number" }),
    /** the creator's own key/value pairs (create_project `metadata`), never interpreted; echoed in every webhook for the project */
    metadata: jsonb("metadata").$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [
    // the hourly purge looks for deleted projects across all users
    index("projects_deleted_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    index("projects_user_id_idx").on(t.userId, t.createdAt),
    // searchIndex and "recently updated" lists
    index("projects_user_updated_idx").on(t.userId, t.updatedAt),
    // the reconciler and the stall watchdog look up projects by `status in (<working states>)`
    index("projects_status_idx").on(t.status),
    // "is this upload copied into a project yet" (storedBytes per account, and for every account when the admin
    // list sorts by Stored; upload cleanup): `source_meta->>'uploadId' = …`
    index("projects_upload_id_idx").on(sql`(${t.sourceMeta}->>'uploadId')`).where(sql`${t.sourceMeta}->>'uploadId' is not null`),
    // source retention (every reconciler tick when enabled)
    index("projects_source_retention_idx").on(t.updatedAt).where(sql`${t.sourceKey} is not null and ${t.sourceExpiredAt} is null`),
    // project retention and its notices (PROJECT_RETENTION_DAYS, RETENTION_NOTICE_DAYS): live projects nobody pinned
    index("projects_idle_retention_idx").on(t.updatedAt).where(sql`${t.deletedAt} is null and not ${t.retentionKeep}`),
    // an account's notices waiting for their email (notify/retention.ts)
    index("projects_retention_mail_idx").on(t.userId).where(sql`${t.retentionMailPending}`),
    // palette search (`search`) and the Projects list's `q`: ILIKE '%q%' on the title
    index("projects_title_trgm_idx").using("gin", t.title.op("gin_trgm_ops")),
    // the Projects list sorted by title or by length (projects-list.ts P_SORT: the same expressions)
    index("projects_user_title_idx").on(t.userId, sql`lower(${t.title})`),
    index("projects_user_duration_idx").on(t.userId, sql`coalesce(${t.durationSec}, 0)`),
  ],
);

/**
 * Full-quality windows of a link whose stored source is a small preview (a plan's `sourceHeight`, see
 * pipeline/windows.ts): a clip renders from the window that covers it, fetched once and reused by every
 * rerender. `offsetSec` is the source time at the file's first frame, measured against the preview's audio.
 */
export const sourceSections = pgTable(
  "source_sections",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    startSec: real("start_sec").notNull(),
    endSec: real("end_sec").notNull(),
    offsetSec: real("offset_sec").notNull(),
    key: text("key").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("source_sections_project_idx").on(t.projectId, t.startSec)],
);
export type SourceSection = typeof sourceSections.$inferSelect;

/**
 * The parts of the video a project processes (docs/specs/range-clipping.md): one `whole` range for a video processed
 * whole (or the start a partly processed one covers, plus one per part added since), or the ranges a person or a
 * caller chose. Only their time is fetched, transcribed, picked from and counted (`billed_sec`: what was new when the
 * range was added). `picked_at` is set once moments were picked (or the exact clip made) in it, so a later run picks
 * only in ranges added since.
 */
export const projectRanges = pgTable(
  "project_ranges",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    startSec: real("start_sec").notNull(),
    endSec: real("end_sec").notNull(),
    mode: text("mode").$type<RangeMode>().notNull().default("find"),
    origin: text("origin").$type<RangeOrigin>().notNull(),
    label: text("label"),
    /** the caller's own id for the range, returned on every clip from it */
    ref: text("ref"),
    billedSec: real("billed_sec").notNull(),
    pickedAt: timestamp("picked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("project_ranges_project_idx").on(t.projectId, t.startSec)],
);
export type ProjectRange = typeof projectRanges.$inferSelect;

export const transcriptChunks = pgTable(
  "transcript_chunks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    index: integer("index").notNull(),
    offsetSec: real("offset_sec").notNull(),
    language: text("language"),
    text: text("text").notNull(),
    segments: jsonb("segments").$type<TranscriptSegment[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("transcript_chunks_project_index_idx").on(t.projectId, t.index)],
);

/**
 * Durable checkpoints of a pipeline stage (pipeline/steps.ts, `ctx.step`): one row per unit of work (a map window,
 * a scoring batch). The key hashes the unit's content, model, prompt version and parameters, so a retry, or a
 * re-run with the same inputs, reuses the row and a changed input misses. Cascades with the project; the hourly
 * sweep drops the rows of finished projects after STEP_RETENTION_DAYS.
 */
export const jobSteps = pgTable(
  "job_steps",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** set for clip-scoped steps (prepare); null for project stages */
    clipId: text("clip_id"),
    stage: text("stage").notNull(),
    name: text("name").notNull(),
    key: text("key").notNull(),
    status: text("status").$type<"done" | "failed">().notNull(),
    /** bounded JSON only; validated with the caller's schema on read */
    output: jsonb("output"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    /** the projects.stage_seq that wrote it: diagnostics, not part of the key */
    stageSeq: integer("stage_seq").notNull(),
    ms: integer("ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.stage, t.name, t.key] }), index("job_steps_project_stage_idx").on(t.projectId, t.stage)],
);

export const transcripts = pgTable("transcripts", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  language: text("language"),
  text: text("text").notNull(),
  words: jsonb("words").$type<Word[]>().notNull(),
  /** words exactly as the transcriber returned them; `words` is this with accepted flags applied */
  rawWords: jsonb("raw_words").$type<Word[]>(),
  /**
   * The source time the words cover, as sorted, disjoint `[start, end]` spans: the whole video, the start a partly
   * processed one covers, or its ranges with their padding (docs/specs/range-clipping.md). Transcribe adds the words
   * of whatever a project's ranges need past it (`transcriptSpans`), merged in time order. Null = all of it (a transcript
   * written whole: an imported SRT / VTT, a seeded scenario, a row from before spans); read it through `coverageOf`.
   */
  covered: jsonb("covered").$type<[number, number][]>(),
  /**
   * Deprecated: the covered end before spans (null = all of it). Still written for one release (`legacyCoveredSec`) so
   * a process of the previous version mid-rollout reads what it expects; dropped with source_limit_sec (range-clipping
   * plan 2.4).
   */
  coveredSec: real("covered_sec"),
  flags: jsonb("flags").$type<TranscriptFlag[]>().notNull().default([]),
  /** soft-deleted fixes, newest last; kept out of `flags` so nothing downstream applies them. Restorable. */
  /** how text-heavy the source is (slides, documents); presentations skip masking by default */
  textProfile: jsonb("text_profile").$type<TextProfile>(),
  deletedFlags: jsonb("deleted_flags").$type<Array<TranscriptFlag & { deletedAt: string }>>().notNull().default([]),
  entities: jsonb("entities").$type<string[]>().notNull().default([]),
  /** per-step status of the refine stage (entities / disfluency / scenes) */
  refine: jsonb("refine").$type<RefineStatus>().notNull().default({}),
  segments: jsonb("segments").$type<TranscriptSegment[]>().notNull(),
  sceneCuts: jsonb("scene_cuts").$type<number[]>(),
  /** captions / watermarks burned into the source video */
  overlays: jsonb("overlays").$type<SourceOverlay[]>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const clips = pgTable(
  "clips",
  {
    id: text("id").primaryKey(),
    /** bumped on every render request; a render only commits if its generation is still current */
    renderGen: integer("render_gen").notNull().default(0),
    /** times the reconciler re-enqueued this clip's lost job since the last render or prepare request; past the limit it fails the clip (queue/reconcile.ts) */
    reconcileRequeues: integer("reconcile_requeues").notNull().default(0),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    index: integer("index").notNull(),
    title: text("title").notNull(),
    hook: text("hook").notNull(),
    startSec: real("start_sec").notNull(),
    endSec: real("end_sec").notNull(),
    score: real("score").notNull(),
    reasoning: text("reasoning").notNull(),
    caption: text("caption").notNull().default(""),
    hashtags: jsonb("hashtags").$type<string[]>().notNull(),
    layoutOverride: text("layout_override").$type<ReframeMode>(),
    status: text("status").$type<ClipStatus>().notNull().default("pending"),
    origin: text("origin").$type<ClipOrigin>().notNull().default("ai"),
    /** the project range the clip came from (docs/specs/range-clipping.md); null for clips older than ranges or made by hand outside one */
    rangeId: text("range_id").references(() => projectRanges.id, { onDelete: "set null" }),
    error: text("error"),
    /** as projects.failure_cause */
    failureCause: text("failure_cause").$type<EndCause>(),
    /** as projects.failure_dismissed_at */
    failureDismissedAt: timestamp("failure_dismissed_at", { withTimezone: true }),
    outputKey: text("output_key"),
    /** size of the rendered file at output_key, for the per-user storage total (null: rendered before it was kept) */
    outputBytes: bigint("output_bytes", { mode: "number" }),
    /** the last render burned the instance watermark in (quota.ts `watermarkFor` at render time); a re-render after an upgrade clears it */
    watermark: boolean("watermark").notNull().default(false),
    thumbnailKey: text("thumbnail_key"),
    layout: text("layout"),
    layoutInfo: jsonb("layout_info").$type<{ reason: string; faceRatio: number; faceSize: number }>(),
    /** User-forced framing per section (absolute source seconds). Empty/null = all auto. */
    layoutSections: jsonb("layout_sections").$type<LayoutSection[]>(),
    /** Framing the last render actually used per piece, for the editor timeline and preview. */
    layoutSegments: jsonb("layout_segments").$type<DetectedSegment[]>(),
    /** What the last render did (cuts applied/skipped with reasons, layout, timing). */
    diagnostics: jsonb("diagnostics").$type<ClipDiagnostics>(),
    /** Rubric sub-scores behind `score`. */
    scores: jsonb("scores").$type<ClipScores>(),
    /** Key words the captions emphasise (AI-picked, user-editable). */
    emphasis: jsonb("emphasis").$type<string[]>(),
    /** Per-clip caption/hook style override on top of the project settings. */
    style: jsonb("style").$type<StyleOverride>(),
    /** user decision per slot: missing key = inherit the project, null = none, string = that library asset (survives pipeline re-runs) */
    bumpers: jsonb("bumpers").$type<ClipBumpers>(),
    /** library images/videos laid over the clip for a time range (logos, stickers, b-roll); null = none */
    overlays: jsonb("overlays").$type<ClipOverlay[]>(),
    /** background music under parts of the clip (library audio tracks, ducked under speech); null = none. Read through `clipAudioList` (older rows hold one object). */
    audio: jsonb("audio").$type<ClipAudio[]>(),
    /** everything laid over or played under the clip (assets, text, sounds), replacing `overlays` + `audio`; null = read those (see `clipLayers`) */
    layers: jsonb("layers").$type<ClipLayer[]>(),
    /** the caption lines the last render burned in, in the rendered video's seconds, for SRT / VTT export */
    captions: jsonb("captions").$type<RenderedCaptions>(),
    /** the cold open played before the clip (docs/specs/cold-open.md); null = none */
    teaser: jsonb("teaser").$type<Teaser>(),
    /** what the picker suggested for the cold open, or why nothing; null = not asked yet */
    teaserSuggestion: jsonb("teaser_suggestion").$type<TeaserSuggestion>(),
    /** last time the user edited the clip (clips.update); an edited clip survives a re-analyze */
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    /** soft delete (a re-analyze replaced it): hidden, restorable until the purge (DELETED_RETENTION_DAYS) */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // the hourly purge looks for replaced clips across all users
    index("clips_deleted_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    index("clips_project_id_idx").on(t.projectId, t.index),
    // clip retention (every reconciler tick when enabled)
    index("clips_retention_idx").on(t.updatedAt).where(sql`${t.outputKey} is not null and ${t.status} = 'done'`),
    // palette search (`search`): ILIKE '%q%' on title, hook and caption
    index("clips_title_trgm_idx").using("gin", t.title.op("gin_trgm_ops")),
    index("clips_hook_trgm_idx").using("gin", t.hook.op("gin_trgm_ops")),
    index("clips_caption_trgm_idx").using("gin", t.caption.op("gin_trgm_ops")),
  ],
);

/**
 * Every event, in one table, through one emit (`u.emit`, uow.ts; types and payload schemas in
 * event-types.ts): a project's history (`project_id` set: the activity feed, the live stream, webhooks)
 * and what happens to an account or the instance (`project_id` null: the admin log). The handlers that
 * follow an event (event-handler-map.ts) commit with it.
 *
 * No foreign keys: a project's events outlive "Delete forever", like its decisions (user_decisions), and
 * are forgotten with them when the owner asks (projects/service.ts) or the account is removed; an
 * account event outlives the account. Pruned by retention (events-retention.ts), a project's run
 * skeleton kept.
 */
export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    type: text("type").$type<EventType>().notNull(),
    /** the project it is about (from the payload's projectId) */
    projectId: text("project_id"),
    /** the account it is about: an account event's payload userId, or the project's owner */
    userId: text("user_id"),
    /** who did it, when a person did (the request's account, or the admin acting); null = the system */
    actorId: text("actor_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("events_project_id_idx").on(t.projectId, t.id),
    index("events_user_id_idx").on(t.userId, t.id),
    // account events (the admin log, their retention): a few rows among a project history that is most of the table
    index("events_account_idx").on(t.id).where(sql`project_id is null`),
  ],
);
export type EventRow = typeof events.$inferSelect;

export type Project = typeof projects.$inferSelect;
export type Clip = typeof clips.$inferSelect;
export type Transcript = typeof transcripts.$inferSelect;

/**
 * An account's choice for one topic of optional mail (notify/preferences.ts). No row = the topic's
 * default (`EMAIL_TOPICS` in @reelsaw/shared), so a new topic needs no backfill. `source` says where the
 * choice was made, which is also the consent record an opt-in topic needs (docs/specs/email.md).
 */
export const emailTopicPrefs = pgTable(
  "email_topic_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    topic: text("topic").$type<EmailTopic>().notNull(),
    enabled: boolean("enabled").notNull(),
    source: text("source").$type<EmailPrefSource>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.topic] })],
);

/**
 * What a pipeline stage decided and why, for diagnosis and issue reports: e.g. every candidate
 * moment with its scores and the filter that dropped it. Written in the stage's unit of work.
 * `models` records what actually ran (config at report time may differ).
 */
export const stageArtifacts = pgTable(
  "stage_artifacts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    stage: text("stage").notNull(),
    /** what the data is, within the stage (e.g. "candidates", "disfluency") */
    kind: text("kind").notNull(),
    models: jsonb("models").$type<Record<string, string>>().notNull().default({}),
    data: jsonb("data").$type<unknown>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("stage_artifacts_project_id_idx").on(t.projectId, t.id)],
);

/**
 * Append-only log of what users decided about the pipeline's output (docs/specs/decision-log.md): accepted, rejected,
 * deleted and manual fixes, clip edits, deletes and re-picks, each with the before/after values and enough context
 * to judge it without the project. `project_id` / `clip_id` are deliberately not foreign keys: decisions outlive
 * the project ("Delete forever" keeps them unless the user asks to forget). Written in the action's unit of work
 * (`recordDecisions`); pruned after DECISION_RETENTION_DAYS (events-retention.ts).
 */
export const userDecisions = pgTable(
  "user_decisions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    clipId: text("clip_id"),
    kind: text("kind").$type<DecisionKind>().notNull(),
    /** a person chose it (false: inferred, e.g. a clip a re-analyze replaced) */
    explicit: boolean("explicit").notNull(),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    context: jsonb("context").$type<Record<string, unknown>>().notNull(),
    models: jsonb("models").$type<Record<string, string>>().notNull().default({}),
    source: jsonb("source").$type<SourceRef>().notNull(),
    appVersion: text("app_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("user_decisions_user_idx").on(t.userId, t.id),
    index("user_decisions_user_kind_idx").on(t.userId, t.kind, t.id),
    index("user_decisions_project_idx").on(t.projectId, t.id),
  ],
);
export type UserDecision = typeof userDecisions.$inferSelect;

export * from "./oauth-schema.js";

// ---------- Enterprise edition (apps/server/src/ee, loaded with REELSAW_EE=true) ----------
// The tables exist on every install so there is one schema and one migration history (Cal.com, PostHog do the
// same); self-hosted they stay empty and nothing reads them.

/** One Stripe customer per account, created at the first checkout (ee/billing/service.ts). */
export const billingCustomers = pgTable("billing_customers", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Stripe's subscription statuses plus `complimentary` (an admin granted the plan without Stripe). */
export const BILLING_STATUSES = [
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "paused",
  "complimentary",
] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];
export type BillingInterval = "month" | "year";

/**
 * The account's subscription as last read from Stripe (the source of truth): a cache the `billing.sync` job
 * rewrites whole from `subscriptions.retrieve`, never patched from a webhook payload, so events arriving out of
 * order or twice converge on Stripe's state. One row per account.
 */
export const billingSubscriptions = pgTable(
  "billing_subscriptions",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    /** null = complimentary (no Stripe subscription behind it) */
    stripeSubscriptionId: text("stripe_subscription_id").unique(),
    stripeCustomerId: text("stripe_customer_id"),
    /** Stripe's `created`; when two live subscriptions exist for one account the newer one owns the row */
    stripeCreated: timestamp("stripe_created", { withTimezone: true }),
    /** plan name from ee/billing/plans.ts, resolved from the price's lookup key */
    plan: text("plan").notNull(),
    status: text("status").$type<BillingStatus>().notNull(),
    interval: text("interval").$type<BillingInterval>(),
    priceId: text("price_id"),
    periodStart: timestamp("period_start", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    /**
     * When a scheduled cancellation ends the subscription, however it was scheduled: Stripe's `cancel_at` (a date
     * set in the Dashboard or the API, or the period end when `cancel_at_period_end` is on). null = it renews.
     */
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    /** first time the status became past_due; the grace period (BILLING_GRACE_DAYS) counts from here */
    pastDueSince: timestamp("past_due_since", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** when the row was last rewritten from Stripe */
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("billing_subscriptions_customer_idx").on(t.stripeCustomerId)],
);
export type BillingSubscriptionRow = typeof billingSubscriptions.$inferSelect;

/**
 * Every Stripe webhook event, keyed by Stripe's event id: the insert is the idempotency check (a redelivery
 * conflicts and is acknowledged without a second job). Written in the same transaction as the `billing.sync`
 * job it enqueues, so an acknowledged event always has its job. `processed_at` is set by the sync that
 * read Stripe after it; a pending row older than an hour is picked up by the daily reconcile.
 */
export const billingEvents = pgTable(
  "billing_events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    /** the Stripe subscription the event concerns, when it has one */
    subscriptionId: text("subscription_id"),
    /** Stripe's event time */
    created: timestamp("created", { withTimezone: true }).notNull(),
    /** the event's object as Stripe sent it, for forensics; never read to decide state */
    payload: jsonb("payload").$type<unknown>().notNull().default({}),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [
    index("billing_events_subscription_idx").on(t.subscriptionId, t.created),
    index("billing_events_pending_idx").on(t.receivedAt).where(sql`processed_at is null`),
  ],
);
export type BillingEventRow = typeof billingEvents.$inferSelect;

/** What this process can use a GPU for; stored on each heartbeat so the admin page can show it without asking the box. */
export type WorkerGpu = { vendor: string; devices: string[]; note: string };
export type WorkerRenders = { running: number; limit: number; max: number; mode: "auto" | "fixed" };
export type WorkerJob = { jobId: string; queue: string; projectId: string; clipId?: string; startedAt: string };
export const WORKER_ROLES = ["app", "api", "worker"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

/**
 * One row per live process (API, worker, or combined app). Heartbeat in ops/workers.ts upserts
 * every 15 s; rows last-seen more than 45 s ago are stale, and ones older than an hour are pruned.
 * Identity is WORKER_ID, or `hostname:pid` when unset.
 */
export const workerInstances = pgTable(
  "worker_instances",
  {
    id: text("id").primaryKey(),
    role: text("role").$type<WorkerRole>().notNull(),
    hostname: text("hostname").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    version: text("version").notNull(),
    commit: text("commit").notNull(),
    pid: integer("pid").notNull(),
    cpus: integer("cpus").notNull(),
    memTotalMB: integer("mem_total_mb").notNull(),
    /** -1 when this filesystem cannot report free space (same as ResourceSnapshot) */
    diskFreeMB: integer("disk_free_mb").notNull().default(-1),
    diskTotalMB: integer("disk_total_mb").notNull().default(0),
    /** the filesystem DATA_DIR is on (the `.volume-id` marker, resource-leases.ts); processes sharing it share leases */
    volume: text("volume"),
    /** MB leased to jobs in flight on that volume (every process on it), as of this beat */
    diskLeasedMB: integer("disk_leased_mb").notNull().default(0),
    /** cores and memory leased to jobs in flight on the same host (every process on the volume), as of this beat */
    coresLeased: integer("cores_leased").notNull().default(0),
    memLeasedMB: integer("mem_leased_mb").notNull().default(0),
    gpu: jsonb("gpu").$type<WorkerGpu | null>(),
    renders: jsonb("renders").$type<WorkerRenders>().notNull(),
    queues: text("queues").array().notNull().default(sql`'{}'::text[]`),
    processing: jsonb("processing").$type<WorkerJob[]>().notNull().default(sql`'[]'::jsonb`),
    /** what this process was short of at its last beat (resources.ts `pausedReason`): heavy jobs wait on it; null = room */
    paused: text("paused").$type<"memory" | "CPU" | "disk">(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("worker_instances_last_seen_idx").on(t.lastSeenAt)],
);
export type WorkerInstanceRow = typeof workerInstances.$inferSelect;

/**
 * What a job in flight has claimed on a host: scratch disk (`mb`), cores (`cores`, the ffmpeg `-threads` it was
 * granted) and memory (`memMB`). The host is the volume DATA_DIR is on (the `.volume-id` marker every process
 * sharing it reads). resources.ts takes a lease atomically against the host's live totals, under one advisory
 * lock per volume; it counts while its worker heartbeats and until it expires (the longest a stage job may
 * run), so a crash leaks nothing for long. resource-leases.ts, docs/specs/resource-leases.md.
 */
export const resourceLeases = pgTable(
  "resource_leases",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    volume: text("volume").notNull(),
    /** the machine (resource-leases.ts machineId): cores and memory are summed per machine, disk per volume */
    machine: text("machine").notNull(),
    workerId: text("worker_id").notNull(),
    jobId: text("job_id"),
    projectId: text("project_id"),
    /** the account the work is for, when it is one account's (the plan ceilings of slice 3 sum by it) */
    userId: text("user_id"),
    /** what took it: ingest, transcribe, render, render-encode, scene-scan, … */
    kind: text("kind").notNull(),
    mb: integer("mb").notNull().default(0),
    cores: integer("cores").notNull().default(0),
    memMB: integer("mem_mb").notNull().default(0),
    /** the paid reserve applies to the account (hosted Free): its cores do not count as the reserve's (resources.ts `accountRefusal`) */
    reserved: boolean("reserved").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("resource_leases_volume_idx").on(t.volume, t.expiresAt),
    index("resource_leases_machine_idx").on(t.machine, t.expiresAt),
    index("resource_leases_worker_idx").on(t.workerId),
    /** an account's ceiling sums its live rows (resource-leases.ts `accountLeases`) */
    index("resource_leases_user_idx").on(t.userId, t.expiresAt),
  ],
);
export type ResourceLeaseRow = typeof resourceLeases.$inferSelect;

// ---------- Integrations: share links and webhooks (docs/specs/media-links.md, docs/specs/webhooks.md) ----------

export const MEDIA_LINK_KINDS = ["clip", "thumb", "srt", "vtt", "export"] as const;
export type MediaLinkKind = (typeof MEDIA_LINK_KINDS)[number];
export const MEDIA_LINK_SOURCES = ["ui", "mcp", "cli", "webhook", "social"] as const;
export type MediaLinkSource = (typeof MEDIA_LINK_SOURCES)[number];

/**
 * A share link: anyone with its URL (`/m/<token>/<name>.<ext>`) can fetch the clip's current render, thumbnail, captions
 * or the project's export zip, until it expires or is revoked. Looked up by the token's hash; the token is also kept
 * sealed so the owner can copy the link again. media-links/service.ts.
 */
export const mediaLinks = pgTable(
  "media_links",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** null for kind export */
    clipId: text("clip_id").references(() => clips.id, { onDelete: "cascade" }),
    kind: text("kind").$type<MediaLinkKind>().notNull(),
    /** export only: the subset, as for ?clips=; null = every rendered clip */
    clipIds: text("clip_ids").array(),
    /** sha256 of the token, hex */
    tokenHash: text("token_hash").notNull().unique(),
    /** the token, sealed with the "media-links" secret box */
    tokenSealed: text("token_sealed").notNull(),
    source: text("source").$type<MediaLinkSource>().notNull(),
    label: text("label"),
    /** null = never expires (only where MEDIA_LINK_ALLOW_NEVER) */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    useCount: integer("use_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // the owner's list, newest first (listLinks pages by created_at, id)
    index("media_links_user_idx").on(t.userId, t.createdAt, t.id),
    index("media_links_project_idx").on(t.projectId),
    // reuse lookup (getOrCreateLink) and per-clip revoke
    index("media_links_clip_kind_idx").on(t.clipId, t.kind).where(sql`${t.revokedAt} is null`),
  ],
);
export type MediaLinkRow = typeof mediaLinks.$inferSelect;

/** Events a webhook endpoint may subscribe to; `webhook.test` is sent by Send test only. */
export const WEBHOOK_EVENT_TYPES = ["project.created", "project.done", "project.failed", "clip.done", "clip.failed"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** Where an account's events are POSTed, signed with the Standard Webhooks scheme. webhooks/service.ts. */
export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    description: text("description"),
    events: text("events").array().$type<WebhookEventType[]>().notNull(),
    /** whsec_… sealed with the "webhooks" secret box */
    secretSealed: text("secret_sealed").notNull(),
    /** a rotation keeps the previous secret signing until prev_secret_until */
    prevSecretSealed: text("prev_secret_sealed"),
    prevSecretUntil: timestamp("prev_secret_until", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    /** why it was turned off, as the UI says it; null when the owner turned it off or it is on */
    disabledReason: text("disabled_reason"),
    /** first failed delivery of the current streak; null when healthy */
    failingSince: timestamp("failing_since", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("webhook_endpoints_user_idx").on(t.userId, t.id)],
);
export type WebhookEndpointRow = typeof webhookEndpoints.$inferSelect;

export const WEBHOOK_DELIVERY_STATUSES = ["pending", "sending", "delivered", "failed", "cancelled"] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

/**
 * One event for one endpoint (the outbox): inserted in the unit of work that emitted the event (uow.ts), sent by the
 * `webhooks.deliver` job, retried on a schedule. `body` is built at the first attempt and resent byte for byte.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    /** events.id; no FK: events are pruned. null for webhook.test */
    eventId: bigint("event_id", { mode: "number" }),
    projectId: text("project_id"),
    type: text("type").notNull(),
    status: text("status").$type<WebhookDeliveryStatus>().notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    body: text("body"),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    lastResponse: text("last_response"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("webhook_deliveries_endpoint_idx").on(t.endpointId, t.id),
    index("webhook_deliveries_user_idx").on(t.userId, t.id),
    // the sweep for deliveries whose job was lost (deliver.ts requeueStuckDeliveries)
    index("webhook_deliveries_due_idx").on(t.nextAttemptAt).where(sql`${t.status} in ('pending', 'sending')`),
  ],
);
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;

// ---------- Social posting (social/, docs/SOCIAL.md) ----------

/** Whether a connected account can post: `reconnect` once the platform refused its tokens (revoked, expired for good). */
export const SOCIAL_ACCOUNT_STATUSES = ["active", "reconnect"] as const;
export type SocialAccountStatus = (typeof SOCIAL_ACCOUNT_STATUSES)[number];

/**
 * A social account (a YouTube channel, a TikTok creator, a Facebook Page, …) a user connected over OAuth. Tokens are
 * sealed with the "social-tokens" secret box (SOCIAL_TOKEN_SECRET, else BETTER_AUTH_SECRET); one row per account per
 * user, so connecting again replaces the tokens. social/accounts.ts.
 */
export const socialAccounts = pgTable(
  "social_accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    platform: text("platform").$type<SocialPlatform>().notNull(),
    /** the platform's id for the account (channel id, open_id, Page id, person id, …) */
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    handle: text("handle"),
    /** the scopes the person granted (some platforms let them untick some) */
    scopes: text("scopes").array().notNull(),
    accessTokenSealed: text("access_token_sealed").notNull(),
    refreshTokenSealed: text("refresh_token_sealed"),
    /** when the access token stops working; null = the platform did not say (long-lived Page tokens) */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** platform facts the provider needs again, never secrets (a handle for post URLs, a person URN) */
    meta: jsonb("meta").$type<Record<string, string>>().notNull().default({}),
    status: text("status").$type<SocialAccountStatus>().notNull().default("active"),
    /** why it needs reconnecting, as the UI says it */
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("social_accounts_user_platform_ext_idx").on(t.userId, t.platform, t.externalId)],
);
export type SocialAccountRow = typeof socialAccounts.$inferSelect;

/**
 * One OAuth "connect" in flight: the state the platform hands back (stored as its sha256), the PKCE verifier (sealed)
 * and who started it. Consumed by the callback, which also requires the same signed-in account; expires in 15 minutes.
 */
export const socialOauthStates = pgTable(
  "social_oauth_states",
  {
    stateHash: text("state_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    platform: text("platform").$type<SocialPlatform>().notNull(),
    verifierSealed: text("verifier_sealed"),
    /** an app path to land on afterwards (/settings#social, a clip) */
    returnTo: text("return_to"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("social_oauth_states_expires_idx").on(t.expiresAt)],
);

export const SOCIAL_POST_ORIGINS = ["user", "auto"] as const;
export type SocialPostOrigin = (typeof SOCIAL_POST_ORIGINS)[number];

/**
 * One clip posted (or to be posted) to one connected account: the words, when, and how it went. Posted by the
 * `social.publish` job (social/publish.ts), which carries `seq` and exits when a cancel, a retry or the sweep moved it on.
 * The provider's progress (an upload session, a publish id) is `checkpoint_sealed`, so a retry resumes the upload and
 * never posts twice. Kept when the account is disconnected (account_id null, its name stays) as the record.
 */
export const socialPosts = pgTable(
  "social_posts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    clipId: text("clip_id")
      .notNull()
      .references(() => clips.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => socialAccounts.id, { onDelete: "set null" }),
    platform: text("platform").$type<SocialPlatform>().notNull(),
    /** the account's name when the post was made (kept after a disconnect) */
    accountName: text("account_name").notNull(),
    origin: text("origin").$type<SocialPostOrigin>().notNull().default("user"),
    status: text("status").$type<SocialPostStatus>().notNull(),
    /** version of the post's work: a cancel or retry bumps it; a job carrying an older one exits */
    seq: integer("seq").notNull().default(0),
    /** the owner's words; null = the clip's own (title, caption, hashtags) when the post goes out */
    title: text("title"),
    description: text("description"),
    hashtags: text("hashtags").array(),
    privacy: text("privacy").$type<SocialPrivacy>().notNull(),
    /** when the owner asked for it to go out; null = as soon as possible */
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    /**
     * when this run of the post began: its scheduled time, or when it was asked for or retried. Waiting on a render, a
     * limit or the platform's processing is measured from here (MAX_WAIT_MS), so a retry gets the whole wait again.
     */
    runStartedAt: timestamp("run_started_at", { withTimezone: true }).defaultNow().notNull(),
    attempt: integer("attempt").notNull().default(0),
    /** when the next attempt is due (backoff, a rate limit, the platform still processing) */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /** a running attempt writes this as it goes; the sweep requeues a `posting` row that went quiet */
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    /** the provider's progress as sealed JSON (upload session, publish id, …) */
    checkpointSealed: text("checkpoint_sealed"),
    /** clips.render_gen of the file uploaded */
    renderGen: integer("render_gen"),
    platformPostId: text("platform_post_id"),
    url: text("url"),
    error: text("error"),
    /** the platform may have taken the post before the failure: not retried automatically */
    uncertain: boolean("uncertain").notNull().default(false),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("social_posts_clip_idx").on(t.clipId, t.createdAt),
    index("social_posts_user_idx").on(t.userId, t.createdAt, t.id),
    // a platform's posts-per-day limit counts an account's posts in the last 24 h
    index("social_posts_account_published_idx").on(t.accountId, t.publishedAt),
    // the sweep for attempts whose job was lost
    index("social_posts_due_idx").on(t.nextAttemptAt).where(sql`${t.status} in ('scheduled', 'queued', 'posting')`),
    // auto-post posts a clip to an account once, however often it re-renders
    uniqueIndex("social_posts_auto_idx").on(t.clipId, t.accountId).where(sql`${t.origin} = 'auto'`),
  ],
);
export type SocialPostRow = typeof socialPosts.$inferSelect;
