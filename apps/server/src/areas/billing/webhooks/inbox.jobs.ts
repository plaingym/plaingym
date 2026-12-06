// SPDX-License-Identifier: AGPL-3.0-only
import { caughtUpFirst, type EnsureCaughtUp } from '../../../core/audit-catchup.js';
import type { JobRegistration } from '../../../core/registry.js';
import { ensureCaughtUp } from '../../health/audit-catchup.steps.js';
import { webhookDispatchJob, type WebhookInbox } from './inbox.js';

export function createWebhookInboxJobs(inbox: WebhookInbox, caughtUp: EnsureCaughtUp = ensureCaughtUp): readonly JobRegistration[] {
  return caughtUpFirst([{ id: webhookDispatchJob, handler: (payload, context) => inbox.dispatch(payload, context) }], caughtUp);
}
let configured: WebhookInbox | undefined;
export function configuredWebhookInbox() { return configured; }
export function configureWebhookInboxJobs(inbox: WebhookInbox) { configured = inbox; }
export const jobs: readonly JobRegistration[] = caughtUpFirst([{ id: webhookDispatchJob, async handler(payload, context) {
  if (!configured) throw new Error('Webhook inbox jobs are not configured');
  await configured.dispatch(payload, context);
} }], ensureCaughtUp);
