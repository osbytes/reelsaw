# Engineering principles

How Reelsaw is built. These are defaults, not afterthoughts: new code follows them, reviews check
for them, and a change that has to break one says why in the code. Each rule exists because the
project already hit the problem it prevents.

## Product

- **Decide automatically; settings are overrides.** If the app can work something out (framing,
  slides vs. captions, which text to hide), it does, explains what it chose, and offers a one-click
  override where the user is looking. A new setting needs a reason the app can't decide.
- **A feature earns its place.** Before how it is built, whether it belongs: whose job, the evidence,
  the automatic version, what it costs every surface forever, and the honest case against
  ([FEATURES.md](FEATURES.md), Part 1). Reelsaw makes finished shorts with the decisions made for
  you; a feature that turns it into a general editor needs a stronger case.
- **A wrong automatic edit is worse than a missed one.** Destructive automation (jump cuts,
  blurring, deleting) favours precision. Anything uncertain goes to review instead of being applied.
- **The user's decisions are durable.** Their fixes, cuts and rejections survive re-runs of the
  pipeline. User content is soft-deleted and restorable, and an edit that replaced something gives
  it back when undone.
- **Confirm risky changes.** A change asks first when a slip would be costly and cannot simply be
  taken back: it destroys data for good (purging, deleting an account), grants or removes privilege
  (the admin role, an API key that can administer), cuts off something already handed out (revoking
  a key or share link, rotating a secret, removing stored credentials), throws away the user's work
  (re-running refine, replacing a transcript, a style for all clips that clears per-clip styles), or
  loosens or deletes for every account (opening sign-ups, dropping a sign-up guard, lowering
  retention).
  - In the UI that is `ConfirmDialog`. It names the target, says what happens and what cannot be
    recovered, and its button repeats the verb ("Make admin", never "OK"). `danger` is for destroying
    data and granting privilege. A menu item that opens one ends in "…".
  - Do not confirm what is easy to take back: a soft delete can rely on its Undo toast, and a toggle,
    a preference or a re-render that only spends quota just runs. A dialog on everything teaches
    people to click through. A setting confirms only in its risky direction.
  - A form that already states the consequence beside a button naming the action is its own confirm.
    A single checkbox or a generic "Save" is not.
  - MCP has no dialog, so the client asks: the tool sets `destructiveHint: true` and its description
    says what is lost. A CLI command typed by name is its own confirmation. None of this replaces the
    service's guards (the last admin, your own role), which hold on every surface.
- **Plain language.** Events, errors and notices are sentences a user understands ("No clean cut
  after 8 tries: it clipped the next word"), with the raw detail one click away. Say
  "disfluencies", not "stutters".
- **One precedence chain per setting, written down.** Models, provider keys and instance settings
  (sign-up policy, quotas, refine gates, retention, …; `instance-settings.ts`): `.env`, then the
  admin's runtime override, read at the point of use and never captured at boot; refine steps
  (`TRANSCRIPT_CORRECTION`, `DISFLUENCY_*`, `REFINE_SCENES`): that instance value is a ceiling
  (name fixes and the text scan default on, disfluency off), then the project's `refineEntities` /
  `refineDisfluency` / `disfluencyLlm` / `refineScenes` (from user defaults or the create form)
  decides, the same way round; other stage knobs (`TRANSCRIPT_BIAS`,
  detectors, concurrency): `.env` only; a project: shared defaults, the user's defaults, the create
  input, frozen into `projects.settings`; style: project, then clip; framing: auto, project, clip,
  section; quotas and the watermark: `.env`, then the instance setting, then what the account's plan
  grants (`svc.entitlements`, hosted only), then per-user limits an admin set; queue priority: the plan,
  then the admin's per-user value (`queuePriorityFor`). A new setting says where
  it sits in this chain (docs/SETTINGS.md). A value an operator may want to change
  while the box runs (policy, limits, retention, refine ceilings) is a runtime setting with its
  environment variable as the default, not a new env-only variable.

## Backend

### Consistency: one unit of work per state change

- **State, its event and its jobs commit together.** Anything that changes rows *and* emits an
  event *and/or* enqueues or cancels jobs runs in `svc.tx(async (u) => …)` (see `src/uow.ts`) and
  uses `u.db`, `u.emit`, `u.enqueue` and `u.cancelLiveJobs`. Never update with `svc.database.db`
  and then call `svc.events.emit` or `svc.queue.enqueue` afterwards. A crash between them leaves
  an event for a change that didn't happen, or a "pending" clip with no job.
- **A side effect that must happen because of a change is an event handler, never `afterCommit`.**
  Mail, a call to another service (cancelling at Stripe), anything whose loss someone would notice:
  the change emits an event in its unit of work, and a handler on that event does the work. The
  handler's job commits with the event, so a crash or a provider outage after COMMIT delays the work;
  it never loses it, and pg-boss retries it. `u.afterCommit` is for best-effort work only: logs,
  telemetry, deleting scratch or stored files that a sweep would also find. Mail a person is waiting
  on in the request itself (password reset, email verification) is the one exception: they can ask
  again.
- **One events table, one emit.** Every event is `u.emit(type, payload, meta?)` into `events`, a
  project's history and everything else alike; event-types.ts lists every type and its zod schema
  (the project ones from `projectEventSchemas` in @reelsaw/shared, which the web reads too). The
  payload names what the event is about, and the row's subject columns come from it: `project_id`
  from `projectId` (a project event: the activity feed, live stream and webhooks read these),
  `user_id` from an account event's `userId` or the project's owner, `actor_id` from the request's
  account (or `meta.actorId`; null is the system). `u.emit` writes on the unit's own transaction (the
  connection behind `u.db`), so the event commits or rolls back with the rows beside it. After commit
  the unit of work logs every event once, with its ids and actor (an account's address left out): an
  emit site doesn't log or "audit" the same fact again. Don't add another event table, a second emit
  or a module's own outbox. An event that is about a project and an account is one event with both,
  not two. Only `u.emit` runs handlers: a row written with `eventRow` outside a unit of work (instance
  settings, model changes) or copied in (report import) follows with nothing. Events have no foreign
  keys: a project's events outlive "Delete forever", like its decisions, and are forgotten with them
  when the owner asks (`forgetDecisions`) or the account is removed; an account's own events outlive
  the account as the record. A type a handler reads gets a real schema, not the loose object the
  others start with.
- **An idempotency key names what the effect is about, not the event or the job that caused it.**
  Before choosing one (a handler's job key, a key handed to Resend or Stripe, a webhook id), work out
  every way the effect can be asked for: retries of one job, a transition that ran twice, two events
  about the same thing (a sibling `clip.done` after a re-run, a second `billing.detached` for one
  removal). Key the effect by the thing those share: `approved:<account>`, `cancel:<subscription>`,
  `webhook-disabled:<endpoint>:<when it was turned off>`. Keyed by the event id, siblings each act.
  Keep the occurrence in the key when the same thing can rightly happen again (an endpoint turned
  off, turned back on, and off again is two mails). A webhook's `webhook-id` (`evt_<event id>`) is a
  message id, stable across retries of one delivery as Standard Webhooks requires; where a receiver
  must collapse siblings, the payload names the occurrence (`clipId`, `runSeq`) for it to key on.
- **Work that follows an event is a handler on it, not a call at the emit site.** Every handler is
  listed in one map, `eventHandlerMap` in `event-handler-map.ts` (event type → handler
  name → handler), so what follows each event is visible in one place; the handler itself lives with
  its module (`readyEmail` in `notify/completion.ts`, the account mail in `notify/account.ts`). The
  enterprise edition's handlers are the one other map, `eeEventHandlerMap` in
  `ee/event-handlers.ts`, which services.ts adds after the open one when REELSAW_EE is on (a name on
  one event in both is refused at boot). Each handler has its own pg-boss queue: `key` (select-only
  reads on the emitting transaction; null skips) picks the job's key, and the unit of work writes
  the job on the same connection just before COMMIT, so the event and every handler's job commit or
  roll back together (a transactional outbox whose relay is pg-boss). `handle` runs after commit
  with retries, idempotent per key; a provider that dedups (Resend, Stripe) gets a key naming
  what the call does (above), so a retry or a sibling event after a call that went through is dropped. A handler reads the account or
  project as it is when it runs (a removed account, a suspended one, a sign-up already approved get
  nothing). Concurrency is opt-in and enforced by the queue's policy, not by hand: `coalesce` (a
  waiting job for the key absorbs new ones) and `oneAtATime` (one running job per key, across
  processes). Don't hand-roll claims or leases for that, and don't bring in a second outbox library:
  the relay is the pg-boss we already run, monitor and retry with. Queue and worker options default
  to `EVENT_HANDLER_DEFAULTS` and are overridden on the handler (`queue: { … }`); a handler's
  settings are named `EVENT_<EVENT>_<HANDLER>_<NAME>` (`eventHandlerSetting`).
- **Standalone `svc.events.emit` is only for notifications** that describe no state change, such as
  progress ticks. It is a single atomic statement (insert + NOTIFY).
- **NOTIFY happens inside the transaction**, so listeners are only woken once the data they will
  read has committed.
- **Files and other non-database side effects run after commit** (`u.afterCommit(…)`), or are
  written under a versioned name (mail and other must-happen effects are event handlers, above). A rollback must never leave rows pointing at deleted files, or
  files overwritten under a live row.
- **A stage ends with its hand-off.** `ctx.complete(extra, async (u) => …)` writes the stage's
  results, emits `stage.completed` and enqueues the next stage in one commit.

### Concurrency

- **Lock before read-modify-write.** Reading a row, changing it in memory and writing it back must
  happen under `select … for("update")` in the same unit of work (`withTranscript` does this for
  transcript flags).
- **Better: don't read-modify-write.** Use atomic SQL: `settings || patch::jsonb` for JSON merges,
  `count + 1` for counters.
- **Exactly-once transitions are conditional updates.** For example,
  `update … set status = 'analyzing' where status = 'refining' returning id`. Only the caller
  that gets a row back emits and enqueues. Races (last step vs. reconciler, two clips finishing
  together) then resolve themselves.
- **Lock order is fixed: transcript → clip → project.** Taking locks in a different order
  elsewhere can deadlock. If you need a project-level change while holding clip locks, use an
  atomic update rather than a lock.
  - A transaction that re-renders or deletes several clips locks them first (`lockProjectClips`, id
    order) and only then touches the project row.
  - Inserting a row that references the project (a clip, a stage artifact) takes `for key share` on
    it. A project lock taken after such an insert must therefore be `for no key update`, never
    `for update`, or two transactions that both inserted deadlock when they upgrade
    (`finalizeProjectIfDone`).
  - `svc.tx` re-runs a unit that Postgres aborted for a deadlock or serialization failure (up to 3
    attempts), so units must keep their side effects in the unit (`emit`, `enqueue`, `afterCommit`).
- **Work carries a version; stale work exits.** Each render request bumps `clips.render_gen`. A
  job renders a specific generation into files named for it, and commits only while that
  generation is still current. Otherwise it deletes its own output. Use the same pattern for any
  job that can be superseded while running, because cancelling a pg-boss job does not stop a
  process that is already running. Pipeline stages do the same with `projects.stage_seq`: retry,
  re-analyze, refine and delete bump it, every stage job carries the value it was queued with,
  and a stage writes (start, complete, fail) only while that value is still current and the
  project is not deleted.
- **Size work from a lease, never from a reading.** A job that takes CPU, memory or disk claims it from the
  resource governor in the same step as the check (`resources.withCpu`, `acquire` for disk), and its
  ffmpeg `-threads` is the grant. A sample of "what is free" that reserves nothing lets two jobs pass on
  the same cores or bytes. Design and the slices still to come: [docs/specs/resource-leases.md](specs/resource-leases.md).
- **Jobs are idempotent.** A job may run twice (retries, the reconciler, restarts). It checks
  for existing output and either skips or converges.
- **The reconciler is a safety net, not the mechanism.** Correctness can't depend on it
  repairing things five minutes later.

### Structure

- **12-factor and explicit dependency injection.** Services are built in `createServices()`,
  self-check at boot, and fail fast with a readable reason. Config comes from the environment and
  nothing else; runtime settings default from it and are read through `svc.settings.get()`.
- **One path per transition.** Shared transitions live in `pipeline/lifecycle.ts`
  (`requestRender`, `requestPrepare`, `startRun`, `finalizeProjectIfDone`). API routes, workers, the
  reconciler and the CLI call them instead of re-implementing them.
- **Runs are explicit.** A run is one stretch of work on a project, from leaving idle (created,
  or done / failed) until it is done / failed again. It starts in exactly one place,
  `startRun` in `pipeline/lifecycle.ts`: a conditional update on the idle status that bumps
  `projects.run_seq`, stamps `run_started_at` / `run_reason`, and emits `run.started { seq, reason }`
  only for the caller that got a row back. Every API route, worker and CLI path that moves an idle
  project to working goes through it. Durations are facts written into payloads when they happen
  (`stage.completed.durationSec` from `stage_started_at`; `project.done` / `project.failed`
  `runSec`, `runSeq`, `runReason`), never recomputed from event timestamps by a reader. The only
  reader of history is `pipeline/runs.ts` (`runsOf`); it alone falls back to timestamps for old
  events. Expected-time estimates, the Processing times page, `reelsaw status` and the bench use it.
- **Validate at the edge.** Inputs are zod schemas on the tRPC procedure. Ownership is checked
  in the same transaction as the write.
- **Migrations come from the schema.** Change `db/schema.ts`, then run
  `npx drizzle-kit generate --name <what>`. Never edit an applied migration.
- **No type ascriptions in application code.** `x as T` (and `x as unknown as T`) tells the checker
  to trust you, and it stops checking the thing most likely to be wrong: data from outside (a webhook
  payload, a query row, an SDK object). Narrow it instead: a discriminated union (`switch (event.type)`),
  a type guard, `instanceof`, zod at the edge, a typed query (`db.execute<Row>(…)`), or a smaller
  parameter type (`Pick<Row, …>`) so the caller can pass what it has. `as const` and `satisfies` are
  fine; `{} as Record<Key, V>` while filling a record is tolerated; test fixtures may cast. A cast that
  stays needs a comment saying what guarantees it. The same goes for `!`: with
  `noUncheckedIndexedAccess`, `rows[0]!` becomes `const [row] = rows; if (!row) …`. Old code holds
  about two thousand of them; `scripts/lint-ratchet.mjs` counts them and the count may only go down.
- **State is a discriminated union, and matches on it are exhaustive.** `{ status: "failed"; reason }`
  and `{ status: "done"; output }`, not a status plus optional fields that are valid in some states.
  A `switch` over a union covers every member (Biome's `useExhaustiveSwitchCases` is an error), so a
  new member fails to compile until every switch handles it. Never replace the union with a class
  hierarchy.
- **Expected failures are values or a `TRPCError` with a code; anything else thrown is a bug.** A
  `catch` handles the error, rethrows it with context (`new Error(msg, { cause })`), or logs it with
  the ids it concerns. An empty or log-and-continue `catch` carries a comment saying why going on
  is safe.
- **Decisions are pure functions; services do the I/O around them.** A service loads rows, calls a
  function that decides from plain data and `now` (which moments to keep, whether a quota is
  exceeded, the next state), then writes the result in one unit of work. New deciding code takes
  `now` as a parameter rather than calling `Date.now()`, so it is tested with plain values.
- **A test does not care what time it runs.** Deciding code gets a fixed `now`. A test that has to use
  the real clock (a stack test, a limit counted in SQL) keeps everything it compares inside one
  calendar minute, day or month: usage written before the turn and read after it counts as zero.
  Call `roomInPeriod` (`apps/server/test/calendar.ts`) before the first use, and write rows at
  `now()` or later, never backdated. Example: "refuses the fourth change in a minute" began at
  15:32:59.8 and nothing was refused. `test/calendar-guard.test.ts` fails on a test that uses up one
  of today's calendar limits without it; a new calendar limit is added to its list. A red run that
  passes on a rerun is a bug in the test: find why, then fix its class.
- **Services depend on interfaces we own, never on an SDK's types.** Storage, email and model
  providers are drivers behind our own interface (`STORAGE_DRIVER`, `EMAIL_DRIVER`, the provider
  registry), and only the adapter imports the SDK. A wrapper with one implementation and no fake is a
  pass-through layer: inline it. Postgres is not faked; tests use a real one.
- **Locks have names.** Every advisory lock is taken through `locks.ts` (`txLock.quota(userId)`,
  `txLock.billing(userId)`, …), never by spelling a key string at the call site, so two paths that
  must exclude each other cannot drift apart.
- **A Postgres client always has an `error` listener.** node-postgres turns a dropped connection
  into an `error` event, and one with no listener ends the process. A pooled client loses the pool's
  listener while checked out, so every checkout is `checkout(pool)` from `db/clients.ts`, and a
  dedicated (LISTEN) client is put away with `retireClient`, never a bare `removeAllListeners()`
  (test/pg-clients.test.ts).
- **Don't rebuild what exists.** Before writing a utility, matcher, parser, retry loop or UI
  primitive, look in this order: something in the repo already does it (`apps/*/src/lib`,
  `components`, `packages/shared`, the `reelsaw` CLI); a dependency already in a `package.json`
  does it (fuzzy search is Fuse.js, comboboxes are Radix + cmdk, schemas are zod, dates are
  the platform with date-fns for date math, object paths, type guards and small utilities like `clamp`,
  `chunk`, `escape` and `uniqBy` are lodash-es, waits are `node:timers/promises`); a canonical, maintained
  library does it. `test/shared-helpers-guard.test.ts` fails on a local copy of one of those. Only then write it, and put it where the
  next person will look (`lib/`, `packages/shared`), with the one caller that proves it. The
  question to answer in review is "what did you search for first?"
- **Generalise on the third use, and count it.** Copying or closely mirroring existing code on
  purpose is fine once; say so at the copy with `// dup-of: <path>#<symbol>`.
  `node scripts/dup-ledger.mjs --check` (in `pnpm guards`, run by CI) fails when a target reaches
  its third use: merge them, or add `dup-ok: <reason>` next to a marker. Generalising earlier is fine
  when the spec or config already names the cases (`STORAGE_DRIVER=local|s3`). An abstraction that
  grows `if (kind === …)` branches and flags only one caller passes is the wrong one: inline it back
  into its callers and extract again once the shared part is visible.
- **A count that must not go down lives in a ledger, never in history a user can delete or forget.**
  Quota usage, first-video-free and the ready email's milestones count rows of `source_usage`, which
  survives deleting a project, purging it and "forget what Reelsaw learned", and goes only with the
  account. Events and decisions are history: a user may delete or forget them, so anything derived
  from them (a total, "the 10th project") may drop, and must not be what a limit or a
  once-only announcement reads. A new such count adds a column to that ledger, set once, rather
  than counting events.
- **A general helper gets a general name in a shared place, never a local one.** Cutting text
  with an ellipsis, reading a number out of a payload, a person's first name: none of these is
  about the module that first needs it. Write it once in `packages/shared` (or the app's `lib/`)
  under the name of what it does (`truncate`, `finiteNumber`, `firstName`), taking the smallest
  shape that works (`{ name }`, not a user row), and call it from there. A module-private
  `clipLabel` or `greetingName` that wraps a general operation is the same helper written again,
  under a name nobody will search for. Equally, don't wrap two lines in a helper with one caller
  (`whenMailOn`, a lookup used once): inline it.
  Formatting for people is the usual offender, because each copy is one line and looks harmless:
  counts with a noun (`plural`, `pluralWord`), sizes (`formatBytes`, `formatMb`) and days
  (`formatDay`, `utcDay`) live in `packages/shared/src/format.ts` and nowhere else. That covers the
  inline spellings too (`${n} clip${n === 1 ? "" : "s"}`, `clip(s)`). Twenty local copies drifted
  apart before this was enforced: decimal vs binary GB, one vs two decimals, viewer locale vs UTC.
  `apps/server/test/shared-helpers-guard.test.ts` fails on a local copy or an inline plural. When
  you need a format the module lacks, add it there with a case in that test.

#### Logging

Any issue must be debuggable from the logs alone. The logs say *what was decided and why*; they
are not the metrics.

- **Logs are not telemetry.** Logs hold decisions, their inputs and reasons, state transitions,
  recoveries and failures. Durations, throughput and counters belong to the spans and metrics
  (`withSpan`, the OpenTelemetry auto-instrumentation), to `llm_usage`, and to the `durationSec`
  in event payloads; do not log them again. A duration or a count goes on a line only when the
  line is an anomaly (a slow request, a truncated model answer) or the number *is* the reason
  for a decision (`dropped: 3 overlapping`, `confidence 0.4 < 0.5`). Before adding `ms` or a
  total to a log call, ask which span, metric or event already carries it.
- **Levels mean one thing each.**
  - `fatal`: the process cannot continue (a boot self-check failed, uncaught exception).
  - `error`: an operation failed and a person must act, or a user saw a failure (clip failed,
    request 5xx, job dead-lettered, project failed). Always with `err`. An `error` (or `fatal`)
    line with `err` is also the error report: with `SENTRY_DSN` set it goes to Sentry, tagged
    with the line's ids (`log.ts`), so there is no separate capture call to forget. A failure
    that will be retried is therefore `warn` until its last attempt.
  - `warn`: degraded or recovered automatically, a limit hit, something skipped (retry,
    fallback model, bumper skipped, truncated list, slow request, 4xx that is not routine).
  - `info`: one line per state transition or milestone, countable: project events (run started,
    stage started / completed, clip done), API requests, sign-in, admin actions, MCP tool calls.
  - `debug`: the decisions and inputs you need to explain a wrong result: moments chosen with
    scores, layout per section and why, each cut accepted or rejected and why, ffmpeg argv, the
    framing requested, bumpers used. Never prompt bodies (that is `LLM_TRACE`). Safe to run in
    production for a project for a few minutes.
  - `trace`: per-item loops (per word, per frame, per candidate decision). Never above `trace`.
- **Every line carries its ids.** Derive child loggers per module and per unit of work
  (`module`, `projectId`, `clipId`, `jobId`, `runSeq`, `userId`, `requestId`, `tool` for MCP) so
  one `grep projectId=` (or `reelsaw logs <id>`) reconstructs a project's whole story. A new
  module takes `log` from the composition root or its context (`svc.log`, `ctx.log` in a
  pipeline stage, `c.get("log")` in an HTTP handler, `ctx.log` in a tRPC procedure) and never
  builds its own. No `console.*` in server code (the CLI prints output, it does not log).
  The `module` binding is what runtime levels key on, so name it for the part of the system
  (`render`, `analyze`, `http`, `storage`).
- **Message is a constant phrase; data goes in fields.** `log.info({ cuts }, "applying jump cuts")`,
  never a sentence with the numbers in it. Errors in `err` so the stack serialises. Pure
  decision functions return their reasons; the stage that calls them logs the decision.
- **Secrets never.** Passwords, API keys, tokens, cookies, `Authorization`, proxy URLs. The
  redaction list in `log.ts` stays current when a new kind of secret appears, and argv or URLs
  are logged through a masking helper (`loggableArgv`). Issue-report logs go through the
  redactor again.
- **Level is adjustable without a restart,** globally and per module, for a bounded time:
  `LOG_LEVEL=info,render=debug,http=warn` at boot; `reelsaw log-level render=debug --for 15m`
  (or Settings → System → Log level) at runtime, applied by every process within about five
  seconds and reverted on its own. The default is `info`.
- **A request has one id from edge to job.** `x-request-id` is accepted or generated, returned
  on the response, and carried by the access line, the tRPC error line, the MCP tool line and
  the lines of that handler; the job it enqueues is found by the `projectId` on both sides.
- **Logs are the first thing a report carries.** The issue-report zip bundles the project's lines
  from the last seven days and the level in force; admins can opt into instance-wide unfinished
  work and error logs for problems that are not just their projects. `docs/TROUBLESHOOTING.md`
  ("Reading the logs") says how to read them. A change that adds a decision point adds its `debug`
  line in the same change.

### Scale

Findings and the fix plan: [docs/specs/scale.md](specs/scale.md). Today's data is small, so
nothing below hurts yet; every rule exists because a query or screen we already ship would.

- **Every list is paginated or bounded, and the UI says so.** A list endpoint takes a `limit` and
  a keyset `cursor` (ordered by an indexed column plus `id`) and returns `{ items, nextCursor,
  total }`. The screen shows "Showing 50 of 1,204" and a way to load more. A bare `findMany` on a
  table that grows with usage is a bug, and so is a magic `limit: 500` nobody can see.
- **A hard limit is never silent.** If a cap cuts data off (an index, a replay, a jsonb array,
  a batch), the response says it was truncated and the UI or CLI says so in a sentence. Silent
  `slice(-500)` loses user data without anyone noticing; `get_transcript` ("truncated at 4:12,
  call again with fromSec") is the model.
- **Search and filtering happen in the database.** Matching runs in SQL against an index
  (`ILIKE` with `pg_trgm`, or `tsvector`), scoped by `user_id`, and returns a page. The client
  may narrow what it already fetched (Fuse over 20 results), never fetch everything to search it.
  Debounce typing, keep the previous results while the next page loads. Approximate matching
  (`<%`, word similarity) is for plain words only (`fuzzyWord` in `search.ts`, through `near`): pg_trgm
  splits text at punctuation, so a fuzzy `bob@example.com` matched every address at example.com. A
  word with punctuation in it (an address, a domain, `v1.2`) is meant exactly and matches literally.
- **Sorting happens in the database.** A paged list's sort is a query input (`sort`, `dir`), applied
  in SQL to every match and paged by a keyset on (sort value, `id`) whose cursor names its sort. A
  sortable column header changes the query, never the order of the rows already loaded: sorting a
  loaded page shows "the biggest of the first 50" as if it were the biggest overall. The same sort is
  an MCP tool input and a CLI flag, and the sort is in the hash with the filters. A bounded list that
  is loaded whole (a project's clips) may be ordered in the browser. `apps/server/test/list-sorting.test.ts`
  fails when a component that pages a list (or renders sortable `ListColumn` headers) also sorts in the
  browser; a line ordering something else (tag suggestions) says why with `// sort-ok: …`.
  `users-sort-stack.test.ts` pages every sort key and checks the order against the numbers the rows show.
- **Payload shape follows the screen.** List rows carry list fields; detail queries carry detail
  fields; heavy blobs (transcript words, diagnostics, settings) have their own query. An event
  invalidates the smallest query that changed (a clip event refetches clips, not the project and
  its 5 MB transcript). Estimate the bytes at 1,000 projects before adding a field to a list.
- **A query that waits on another site travels alone.** A tRPC batch is answered when its slowest
  call is, so a link lookup would hold back everything else the page asked for. Add such a query to
  `WAITS_ON_ANOTHER_SITE` in `apps/web/src/lib/trpc.ts`.
- **Anything that grows with time has a retention rule.** Event and usage tables prune what no
  screen shows (progress ticks are not history) and roll the rest up. jsonb arrays that grow
  with usage get a cap *and* an archive path (`stage_artifacts`), not `slice(-500)`. Decide the
  rule when the column is added, not after the table is large.
- **Don't rewrite big rows for small edits.** A value over about 100 KB (transcript words) is
  stored in ranges or chunks, read by range, and changed by patch, so an edit moves kilobytes
  and holds a lock for milliseconds.
- **Background loops work per batch with a stable cursor, never "all rows".** A sweep, retention
  or reconcile step selects a bounded batch ordered by an indexed key, remembers where it
  stopped, and cannot be starved by rows that never qualify. No `inArray` over an unbounded id
  list (Postgres stops at 65,535 parameters); no per-row query inside the loop when one grouped
  query does it; no directory walk without a bound on concurrency.
- **Per-tenant resources are enforced in the database.** Quotas, rate limits, job concurrency
  and stream counts are counted from rows in the transaction that consumes them, keyed by
  `user_id`, so they hold across replicas. A process-local counter is a per-process limit, not a
  tenant limit. One user's burst queues behind others instead of ahead of them.
- **Every query a hot path runs has an index.** New predicate or sort on a growing table means an
  index in the same migration (`user_id` first, then the sort column). jsonb `->>` filters on
  big tables are a smell: promote the key to a column. Check with `EXPLAIN (ANALYZE, BUFFERS)`.
- **Measure with realistic data before and after.** Performance work states its numbers (rows
  scanned, payload bytes, ms) from `apps/server/scripts/seed-scale.ts` at 1,000 projects / 50,000
  clips, and the change keeps them in its description.

### Quality

- **Measure before and after.** Model-facing or heuristic behaviour (selection, cuts, framing,
  text masking, disfluencies) changes only with an eval run (`pnpm eval <suite>`). Real
  failures become fixtures; build them from user decisions (accepted/rejected) where possible.
  Framing layouts, triggers and their fixture coverage: [LAYOUTS.md](LAYOUTS.md).
  Update baselines deliberately with `--update`.
- **Don't overfit.** A fix should be a general rule that explains the failure, not a special
  case for one video. The regression fixture proves the case. Other fixtures prove you didn't
  break them. (The pipeline form of "Fix the class, not the instance" under Process.)
- **Prompted models over-delete and over-claim.** Put structural guards (rules) in front and a
  verifier behind, and keep only verified uncertain results, for review.
- **Vocabularies come from data, not from code.** An open-ended set of words (everyday English,
  names, slang, brands, another language's stop words) typed into the source is never finished:
  it misses the next video's words and grows one incident at a time, forever. Take it from a
  curated dataset with a known source and licence, installed as a dependency so the lockfile pins
  it, and choose its cut-off on purpose (a frequency tier, a size) with fixtures on both sides of
  the line. A list in code is fine only for a **closed** set, one the grammar or our own code
  fixes (English determiners and contraction endings, our event names), and its comment says why
  it is closed. When no dataset fits, the judgement belongs to a model or an eval-backed rule,
  not to a growing list. Example: entity fixes over everyday words were auto-applied because a
  ~900-word hand list missed "don't", "gonna" and "noticing"; it is now SCOWL's dictionary
  sizes (`wordlist-english`). `test/word-lists.test.ts` fails on a new long word list in the
  source that is not marked closed.
- **No stage assumes Latin script or English punctuation.** What a language needs (script,
  direction, capitals, spaces between words, how a sentence ends, its letters) is its profile,
  `languageProfile` in `@reelsaw/shared`, read from Unicode and CLDR (`Intl.Locale`,
  `Intl.Segmenter`, the pinned `cldr-misc-full`), and what a stage does for it is the registry in
  `pipeline/language.ts`. A stage that joins words, upper-cases, splits sentences or draws text
  asks those (`joinWords`, `upperCase`, `endsSentence`, `segmentWords`, `capability`), never
  `.join(" ")`, `toUpperCase()` or `/[.!?]/`; one that does less for a language says so in its
  registry entry and records a `language.degraded` event. Example: Hindi captions burned in as
  empty boxes because no installed font drew Devanagari, and nothing said so.
  `test/language-matrix.test.ts` sweeps every language the transcription model takes.
- **Operable by default.** Logs are the first debugging tool (see "Logging" under Backend /
  Structure). Every diagnosis you need more than once becomes a `reelsaw` CLI command. Events are
  readable in the activity feed.
- **Test on the binaries you ship.** The pipeline's output depends on native tools as much as
  on our code: ffmpeg (filters, libass, scene scores), yt-dlp, the ONNX runtime and models, Node.
  Each one is pinned in exactly one place (a version plus a hash, the way the Dockerfile pins
  yt-dlp and `scripts/download-models.sh` pins the models), and CI, the image and a developer's
  machine read that one place, so an eval run proves the build that ships and not a neighbour of
  it. A tool CI gets from somewhere else (a distro package, a "latest" download) is a known gap:
  write it down next to the pin with what differs, and close it rather than widen it. Bumping a
  tool is a deliberate change with an eval run and a release note; automated updaters bump
  digests and patches within a major, never the major.

## Frontend

- **Tokens, not colours.** Use only the theme tokens from `index.css` (`bg-panel`, `text-ink2`,
  `bg-acc-soft`, …) so light and dark both work. Global styles live in `@layer base` so
  utilities can override them.
- **Primitives:** Radix and shadcn-style components. Scrolling regions use the `ScrollArea`
  component, never native `overflow-auto`. To cap a ScrollArea's height, give the ScrollArea
  itself a max height. For any UI control (select, menu, tooltip, tabs, date picker, toggle…)
  look first in `components/ui.tsx` and `components/`, then at what shadcn/ui or Radix already
  ships for it (add the Radix package, wrap it once in `ui.tsx`, style it with our tokens), then
  at a maintained library. Browser-native widgets with their own OS chrome (`<select>`,
  `<input type="date">`) are not used where a themed primitive exists. See "Don't rebuild what
  exists". Overlay stacking (a Select inside a Dialog that paints but ignores clicks) is a known
  Radix/shadcn trap: three choices is `Segmented`, portaled menus over a dialog use `z-[80]`, and
  the scale plus upstream issues live in [UI.md](UI.md). Do not invent a new z-index on one screen.
  The other UI.md class is the mobile viewport: a full-height shell sized with `100vh` is taller
  than the visible phone screen while the URL bar is showing.
- **No layout shift.**
  - Nothing appears *above* what the user is interacting with and pushes it down.
  - Follow-up actions go into space reserved for them (a label row, a status line that's always
    present).
  - Transient warnings are overlays.
  - Buttons whose label changes get a minimum width.
  - Remember that popovers anchored above their trigger grow upward.
- **Loading is not empty.** A region backed by a query has three states and renders each one
  distinctly: loading (a skeleton with the approximate size and shape of the content: same row
  count, line widths, thumbnail boxes), empty (the "nothing here yet" message, only once the query
  has resolved with no data), and data.
  - Never show the empty-state text while `isPending`/`isLoading`; never collapse a region's height
    while it loads.
  - Refetches and background updates keep the current content (`placeholderData: keepPreviousData`
    or the query's previous data); they do not flash a skeleton.
  - Skeletons use the `Skeleton` primitive in `components/ui.tsx` (wrap a region in
    `SkeletonRegion` for the screen-reader "Loading…") and the same layout classes as the real rows,
    so the swap is a content change, not a layout change.
- **Work in flight shows.** From the click until the server answers, the user can see that something is running
  where they started it, and cannot start it twice. Group actions (a selection bar, "delete all", "retry all") most
  of all: they take long enough to look broken otherwise.
  - A confirm dialog waits for its work: `ConfirmDialog`'s `onConfirm` must return the promise (`mutateAsync`, never
    `mutate`); the type enforces it. The dialog keeps a spinner on its button (`Pending`, which keeps the label's width)
    and shows a failure inline instead of closing over it.
  - A selection bar takes a required `busy` (the OR of every mutation it starts): its ✓ turns into a spinner in place
    and its actions are disabled with the same flag.
  - Work started from something that closes at once (a ⋯ menu item, a command palette row) goes through
    `pendingToast` (`lib/pendingToast.ts`): a loading toast right away that becomes the result or the failure.
  - A button that runs work itself is `disabled` + `aria-busy` while `isPending`, its label wrapped in `Pending`.
  - Progress that has a count (chunked bulk work) says it ("120 of 400…") where the action was started.
  - Every action answers within 100 ms: pressed, pending or optimistic. Toasts are for consequences
    and Undo, not for every save.
- **A disabled control says why.** Its `title` (or a line beside it) names what is missing, and
  submit is never disabled just to signal validation errors: let it submit and show the errors
  under the fields, with focus on the first.
- **Unsaved work is not lost silently.** Closing or leaving with unsaved changes asks first (the clip
  and template editors do, through `beforeunload`). New long-form inputs keep a draft that survives a
  refresh; the editors do not yet.
- **Motion is short and optional.** 150 to 200 ms, easing out, explaining a change. Reduced motion
  is honoured for every element by one rule in `index.css`; spinners keep turning.
- **Server state is TanStack Query.** Reads are `useQuery` / `useInfiniteQuery` (see "Loading is
  not empty"). Writes are `useMutation`: tRPC via `trpc.x.y.mutationOptions()`, anything else
  (better-auth, a one-shot `fetch`) via `mutationFn`. Pending, error and result come from the hook
  (`isPending`, `error`, `data`). Do not keep a parallel `useState` for busy/error around the same
  call. `onSuccess` invalidates the smallest query that changed (`pathKey()`). Extra local state is
  only for what Query cannot express: form drafts, XHR upload progress, per-row concurrent pending,
  blob-download side effects, SSE. A component that gates its children on a query (a skeleton while
  pending) handles the error state too and never falls through to children that read the same query:
  their mount refetches it, the gate sees pending again and unmounts them, and the failure becomes a
  request loop (`Protected` in `App.tsx` did this with `me.get`). A server that does not answer
  reads as `serverUnreachableText` (`lib/errors.ts`): the tRPC link and `authErrorText` (`lib/auth.ts`,
  the one way to show a better-auth `{ error }`) apply it, so no screen shows a bare "Something went
  wrong" or a JSON parse error for a dead or wrong server.
- **Lists align.** A full-page list is built from `components/ListPage.tsx` (page frame, table, empty
  state, count footer), so its width, row height, fold width and actions match the others.
  - Search, filters, grouping and sort are one `ListToolbar` (`components/ListToolbar.tsx`) directly
    above the list, in a fixed order: the search box (widest, first), one Filter menu holding every
    facet, then Group and Sort. Never a row of selects in the page header. Under it, one line with the
    count of every match ("1,204 accounts", "3 matches") and a removable chip per filter in force,
    including filters that only arrive by link; it keeps its height when empty. The count is above
    the list because it is what a search answers; the footer repeats "Showing 50 of 1,204".
  - Sort is a toolbar menu as well as the column headers (`listSortToggle` is both), so it works on
    cards and below the fold width where headers hide. Search, filters, group and sort are server
    query inputs, in the hash, and the same inputs on the MCP tool and CLI command.
  - A paged list loads the next page as its end scrolls near (`ListLoadMore`: a sentinel plus the
    button, for keyboards and for saying what is left). Nobody hunts for "Load more" below the fold.
  - Rows of one list share one column grid (a `<table>` with fixed layout, or CSS grid with fixed
    tracks), never per-row flex that wraps differently. Every column has a fixed or minimum width
    and an explicit alignment: text left, numbers right with `tabular-nums`, status glyph plus word
    left, actions right. Headers take the alignment of their data.
  - Conditional cells keep their slot. An action that does not apply renders disabled (with a title
    saying why) or as an invisible placeholder of the same width, so buttons line up down the list.
    Badges ("admin", "you") live inside the name cell and never move another column.
  - One row height per list. Secondary text goes on a second line inside the cell, not into extra
    height for some rows.
  - Actions: up to three primary inline, the rest in a ⋯ menu. Never hover-only: touch and keyboard
    users cannot find them.
  - Responsive: columns collapse in a defined order. Hide the least important first, then fold them
    into a second line inside the row, then scroll the row. The actions column stays reachable.
  - Semantics: a real `<table>` when the data is tabular and column headers help (add `scope`,
    `aria-sort` and a caption); `role="grid"` only for a keyboard-navigable widget. Headers are
    sticky inside the list's `ScrollArea`.
- **One source of truth.** State shared by several components lives in one store (for example
  the theme in `lib/theme.ts`), not in separate copies of local state that can drift apart.
- **The URL is state.** Anything worth linking to (a fix, a selection, a clip, a time, an editor
  tab) is in hash params, kept in sync with `replaceState`, and re-applied from the router
  location. Offer a copy-link button where it's useful. A page writes a key back only after it
  has applied the link's value: state that starts from the hash (`useState(() => readHash()…)`)
  is safe at once, while a value applied later (once data or a video's metadata loads) holds its
  writer back until then (`hydrated` in `TranscriptPanel`, `linkTimeApplied` in `ClipEditor`).
  Otherwise the page's starting state replaces the link before it is read.
- **Status is a glyph plus a word**, never colour alone. Every icon-only control has an
  `aria-label` and a tooltip.
- **The visible viewport, not 100vh.** Full-height shells (`overflow-hidden`, pages own scrolling)
  use `h-dvh` / `100dvh`, never `h-screen` / `100vh`. `html, body, #root` already do. On a phone,
  `100vh` is the *large* viewport (browser chrome hidden). The shell cannot scroll, so that extra
  height is clipped and anything at the bottom of the layout (a sticky selection bar, a last flex
  child, `fixed bottom-0`) sits below the fold. Desktop device mode and a 390 px iframe do not
  simulate that chrome: they set one viewport height, so `100vh` looks fine there. A bottom bar
  that only fails on a real phone is this, not a z-index or overflow bug. The shell tracking
  `dvh` as chrome shows and hides is that fit, not the layout-shift rule (nothing is being
  inserted above the user). Dialogs and other `max-h-[…vh]` caps use `dvh` too. Details and
  the incident: [UI.md](UI.md).
- **Responsive by default.** Check every screen at 390 px wide: the important content gets the
  space, secondary panels collapse into tabs, and rows that would wrap become scrollable rows
  instead. Check height the same way: a bottom action, toast or sticky footer has to stay on
  screen while the mobile URL bar is showing (`h-dvh`, not `h-screen`). Device-toolbar width is
  not a phone-height check.
- **Live data comes from events.** After a mutation invalidates (see "Server state is TanStack
  Query"), the project event stream drives refreshes and progress. Don't poll when an event exists.
- **Keyboard first in editors.** Shortcuts are consistent across views and listed in the UI
  (`?`). Typing in an input never triggers a shortcut. A binding is one `useShortcut("mod+s", …)`
  call (`lib/shortcuts.ts`, react-hotkeys-hook underneath) next to a `useShortcuts()` entry that
  documents it; never a hand-rolled `keydown` listener on `window`, so the typing rule, the platform
  modifier and the sheet cannot drift apart.

## Surfaces: UI, MCP, CLI

- **MCP is the UI for agents, and the glue for integrations.** Anything a person can do in the app
  (create a project, pick moments, assign an intro, re-render, export) an agent can do over MCP with
  the same semantics, and the CLI covers it for operators. A feature is not finished until an agent
  can reach it, in the same change as the screen, not as a follow-up. Parity is of capabilities, not
  of screens: a screen is not a tool, and a button is not a tool.
- **Tools are shaped around agent jobs, not screens or endpoints.** Every tool in the list costs
  context on every conversation, and picking the right one gets worse as the list grows (Anthropic
  sees selection degrade past 30–50 tools; GitHub cut Copilot's default set from 40 to 13 and its
  benchmarks rose). So a new capability is, in this order:
  1. a field, option or value on an existing tool (`update_clip { layers }`, a new style field);
  2. a `kind` or `action` on a general tool for the same object, when permissions and risk match
     (delete / restore / purge of one item kind; one tool that takes `ids`, not a `_one` and a
     `_many` pair);
  3. a new tool only when an agent's task has no home: one tool per job an agent is asked to do,
     doing the lookups that job needs (resolve the clip, then act) rather than making the agent chain
     reads into a write.
  Keep reads apart from writes, and split a tool where the permission, the risk or the confirmation
  differs: a destructive variant is its own tool so `destructiveHint` means something.
- **The default list is small and budgeted.** `tools/list` lists only what the caller can use: admin
  tools only for an admin key that may administer, rare operator work on the CLI. The aim is about
  30 tools and 15k tokens for a signed-in user. `mcp-definitions.test.ts` ratchets the count and
  the size of the list like the lint baseline: they may only go down, and a change that lowers them
  lowers the ceiling. Names are `verb_object` with one word per object (`_clip`, `_project`,
  `_asset`) so a client's tool search finds the group; client-side tool search is a fallback, not
  the plan, because not every client has it. Tool names are a contract (`SUPPORT.md`): merging two
  tools keeps the old names working for a release and says so in the changelog.
- **Results are sized for a context window.** Lists page and filter with sensible defaults, long
  results truncate with a note on how to get the rest, and a `detail: "concise" | "full"` option
  exists where the full shape is large (transcripts, a project with every clip). Errors say what to
  do next ("No clip c_12 in this project; get_project lists its clips"), never a bare code.
  Annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are set on
  every tool; clients may ignore them, so they never replace the service's guards.
- **One implementation behind every surface.** tRPC procedures, MCP tools and CLI commands call the
  same service functions (`pipeline/lifecycle.ts`, `*/service.ts`); none of them re-implements
  validation, ownership checks, transitions or re-render rules. If a tool needs logic the route has
  inline, move the logic into a service function and call it from both.
- **Tools describe state before changing it.** Read tools return the effective state an agent
  needs to decide (for example the intro/outro a clip will actually render with and where it came
  from), and write tools say what they changed and what still needs a re-render, in the same plain
  language the UI uses. Inputs are zod schemas; results are structured.
- **The editor preview is a surface too.** What the editor shows and plays is what renders. The
  logic that decides it (a span, a window, a curve) lives once in `packages/shared` and both the
  renderer and the preview call it (`planTeaser`, `planPunchIns`); where the preview cannot match
  (it plays the source, so it does not apply jump cuts), the spec says so, and so does the UI where a
  user would be surprised. A shape several surfaces read gets a field ledger (`layer-surfaces.ts`)
  so a new field cannot be ignored by one of them. The whole pass is [FEATURES.md](FEATURES.md).
- **Integrations go through MCP, not around it.** Automations, other apps and scripts use the MCP
  endpoint (or the CLI on the box), never the database or internal routes, so every path gets the
  same guards, events and runs.

## Process

- Typecheck both apps, build, deploy (`docker compose --profile local-ai up -d --build app`) and
  check the change in the browser, including at phone width for UI work. Device-toolbar Chrome
  is not a phone-height check: a bottom bar needs a real phone (or at least `h-dvh`, never a
  new `h-screen`). Run the relevant evals for pipeline work.
- Commit and push only when asked. Commit messages describe the change and why; no
  tool-attribution trailers.
- **One concern per pull request.** A refactor, a feature and a dependency bump are separate; a
  sweeping rename lands on its own, before the change that needs it. Aim for under about 400
  changed lines, generated files and lockfiles aside. The description says what changed, why, how
  it was checked, and what was not checked.
- **A refactor is its own commit, with no change in behaviour.** Make the change easy, then make the
  easy change: refactor first, tests green after each step, and revert a refactor that did not make
  the code clearer.
- **A rule a machine can check is a check, not a sentence.** Lint is errors or off: a rule old code
  still breaks stays at `warn` (or is listed in `scripts/lint-ratchet.mjs`) and its count in
  `scripts/lint-baseline.json` may only go down; CI fails on a rise, and on a drop until the baseline
  is lowered in the same change. When a count reaches 0 the rule becomes an error. A suppression
  (`biome-ignore`, `@ts-expect-error`) always says why. A review comment made twice becomes a rule
  (`biome.json`, a GritQL plugin, or a test that scans the source) before it becomes a line in
  `AGENTS.md`.
- **Every string a person reads goes through the catalogue.** Reelsaw ships in English and
  Russian and is built for more: web copy uses Lingui's `<Trans>` and `t`; server errors are `AppError` with a
  catalogue message (a stable code), and emails, notices, MCP results and CLI lines render with
  `t(msg…)` in the reader's locale (mail: the recipient's); whole sentences as one message, plurals
  as ICU messages; numbers, money and dates through `@reelsaw/shared` formatting; layout uses
  logical CSS classes only; check UI work in the `?locale=en-XA` pseudo-locale. Log lines, config
  keys, MCP tool names and CLI flags stay English. How: [I18N.md](I18N.md).
- **Fix the class, not the instance.** A bug is evidence that the codebase made a mistake easy.
  Patching the one place it showed up leaves every sibling in place and the next person free to
  write it again. Every fix answers four questions, in the same change:
  1. **What is the class?** Name the mistake, not the symptom: not "the settings footer scrolls
     away" but "a page-height layout without a bounded scroll container", not "this job ran twice"
     but "a side effect outside the transaction that claims the work". Ask why it was easy to get
     wrong: a missing helper, an API that invites misuse, a rule nobody wrote down.
  2. **Where else is it?** Search for the pattern (`rg`), not just the file you were in. Fix the
     siblings in the same change, or list the ones you left and why.
  3. **What stops the next one?** Take the strongest guard whose cost fits the class:
     - *Unrepresentable*: a type, a zod schema, or the one shared helper or component that is the
       only way to do the thing (`ConfirmDialog`, the transaction helpers, the shared geometry), so
       the wrong version does not compile or has nowhere to live.
     - *Fails CI*: a Biome rule or GritQL plugin (`biome.json`), a test that scans the source for
       the pattern, a `docs:check`-style drift check, an eval fixture for pipeline behaviour.
     - *Written down*: a rule in this file, `UI.md`, `EVALS.md` or `TROUBLESHOOTING.md`, phrased as
       the general rule with the incident as its example. Prose is the weakest guard: use it when a
       check would be noisy or the class is about judgement, and say so.
  4. **Is the general solution better than the fix?** Often the right change is the abstraction
     the bug pointed at (a primitive that owns the scroll container, a wrapper that owns the
     lock) and the original fix falls out of adopting it everywhere.

  Keep guards honest. A rule earned by one incident stays as narrow as the evidence; widen it when
  the class shows up again. Edit the existing rule rather than adding a near-duplicate, and delete
  a rule a check now enforces, pointing at the check. The commit or PR says the class, the guard,
  and the siblings fixed. Reviews ask the same thing: "what stops this happening again?" A fix
  with no answer is a whack-a-mole fix; take it only when it is urgent, and leave the class as a
  tracked follow-up, not a memory.
- **Docs ship with the capability.** A user-facing feature or improvement is not finished until
  the public copy matches the code, in the same change, not as a follow-up. Leaving
  "Reelsaw cannot X" on the site after X shipped is the same class of bug as shipping a screen
  an agent cannot reach. That means:
  - `README.md` is the landing page, not the manual: pitch, pictures, install, one agent example,
    a task-routed table of docs, the roadmap (delete items that shipped). Detail goes on the
    matching `docs/` page (`CAPABILITIES.md`, `MCP.md`, `CLI.md`, `MODELS.md`, `HOSTING.md`, …; index in
    `docs/README.md`), and the README gets at most a line and a link. Link pages, never README
    anchors, from code comments and the website. `pnpm guards` fails on a broken relative link or
    anchor and on a README over 200 lines (`scripts/check-doc-links.mjs`).
  - `docs/RESEARCH.md`: its status line names what is still open; move shipped items out of it.
  - `website/`: home-page features and MCP chips (`app/page.tsx`; chips must name tools that exist),
    the Reelsaw column in `content/reelsaw.ts`, competitor `betterAt` / `pickThem` / `pickReelsaw` /
    FAQs that claim what Reelsaw cannot do (`content/competitors.ts`), the matching guides
    (`content/guides.ts`) and use-case pages (`content/use-cases.ts`), and `app/llms.txt`. Hosted Reelsaw at app.reelsaw.com is part of the product: say so, do not
    gate copy or `/pricing` / `/terms` / `/privacy` behind a flag. Vendor prices: re-read the public
    page before bumping `CHECKED`. Claims about Reelsaw come from the README, `docs/` and source
    ([website/README.md](../website/README.md)).
  - `docs/`: `LAYOUTS.md` for framing, `TROUBLESHOOTING.md` for operator recipes, `EVALS.md` for
    suites, `RESEARCH.md` when a listed gap closed (a status note; do not rewrite the snapshot as
    if it was always current), `UI.md` for overlay/portal/stacking and mobile-viewport gotchas, and
    this file for principles. Generated tables (`docs/CONFIG.md`, CLI, eval suites) from
    `pnpm docs:gen`.
- **One agent context, no agent-specific concepts.** `AGENTS.md` is the only agent instruction
  file, and it follows the shared [AGENTS.md convention](https://agents.md) every coding agent
  reads. No `CLAUDE.md`, `.cursor/rules`, `.cursorrules`, `copilot-instructions.md` or other
  tool-specific rule files: they drift from each other, duplicate the docs, and bind the project to
  one vendor. `AGENTS.md` stays a short map (layout, everyday commands, what to read first); the
  rules themselves live in the docs it points at (`PRINCIPLES.md`, `UI.md`, `EVALS.md`), where
  people read them too. A tool that needs its own file gets a local, untracked pointer to
  `AGENTS.md`, never a second copy of the content.
