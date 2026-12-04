/**
 * Every event handler, in one place: event type → handler name → handler (event-handlers.ts).
 * Every event comes through `u.emit` into the `events` table, a project's or not. The handlers live with their
 * modules; this map is the only list of what follows each event.
 */
import { defineEventHandlers } from "./event-handlers.js";
import { approvalRequestEmail, approvedEmail, webhookDisabledEmail } from "./notify/account.js";
import { readyEmail } from "./notify/completion.js";
import { retentionEmail } from "./notify/retention.js";
import { retryRefusedWork } from "./ops/failures.js";
import { finishPartialWork } from "./projects/after-upgrade.js";
import { autoPost } from "./social/auto-post.js";

export const eventHandlerMap = defineEventHandlers({
  // project events
  "project.done": { readyEmail },
  "retention.notice": { retentionEmail },
  // projects set to post new clips to social accounts (projects.settings.autoPost)
  "clip.done": { autoPost },
  // events
  "user.signed_up": { approvalRequestEmail },
  "user.approved": { approvedEmail },
  // an admin raised the account's limits: resume what they refused
  "user.limits_changed": { retryRefusedWork: retryRefusedWork<"user.limits_changed">(), finishPartialWork: finishPartialWork<"user.limits_changed">() },
  "webhook.disabled": { webhookDisabledEmail },
});
