// SPDX-License-Identifier: AGPL-3.0-only
import { caughtUpFirst, type EnsureCaughtUp } from '../../../core/audit-catchup.js';
import { ensureCaughtUp } from '../../../core/ensure-caught-up.js';
import type { JobRegistration } from '../../../core/registry.js';
import { webhookReadBackJob } from './inbox-missed.js';
import { webhookDispatchJob, webhookRequeueJob, type WebhookInbox } from './inbox.js';

const registrations = (read: () => WebhookInbox, caughtUp: EnsureCaughtUp) => caughtUpFirst([
  { id: webhookDispatchJob, handler: async (payload, context) => read().dispatch(payload, context) },
  { id: webhookRequeueJob, handler: async (payload, context) => read().requeue(payload, context) },
  // A long gap takes many Stripe reads, so it never holds up the gym's other jobs.
  { id: webhookReadBackJob, lane: 'batch', handler: async (payload, context) => read().readBack(payload, context) },
], caughtUp);
export function createWebhookInboxJobs(inbox: WebhookInbox, caughtUp: EnsureCaughtUp = ensureCaughtUp): readonly JobRegistration[] {
  return registrations(() => inbox, caughtUp);
}
let configured: WebhookInbox | undefined;
export function configuredWebhookInbox() { return configured; }
export function configureWebhookInboxJobs(inbox: WebhookInbox) { configured = inbox; }
export const jobs: readonly JobRegistration[] = registrations(() => {
  if (!configured) throw new Error('Webhook inbox jobs are not configured');
  return configured;
}, ensureCaughtUp);
