/**
 * Every event handler, in one place: event type → handler name → handler (event-handlers.ts).
 * Every event comes through `u.emit` into the `events` table, a project's or not. The handlers live with their
 * modules; this map is the only list of what follows each event.
 */
import { defineEventHandlers } from "./event-handlers.js";
import { approvalRequestEmail, approvedEmail, webhookDisabledEmail } from "./notify/account.js";
import { readyEmail } from "./notify/completion.js";
import { retryRefusedWork } from "./ops/failures.js";
import { finishPartialWork } from "./projects/after-upgrade.js";
import { checkClipRights } from "./rights/handler.js";

export const eventHandlerMap = defineEventHandlers({
  // project events
  "stage.completed": { checkClipRights },
  "project.done": { readyEmail },
  // events
  "user.signed_up": { approvalRequestEmail },
  "user.approved": { approvedEmail },
  // an admin raised the account's limits: resume what they refused
  "user.limits_changed": { retryRefusedWork: retryRefusedWork<"user.limits_changed">(), finishPartialWork: finishPartialWork<"user.limits_changed">() },
  "webhook.disabled": { webhookDisabledEmail },
});
