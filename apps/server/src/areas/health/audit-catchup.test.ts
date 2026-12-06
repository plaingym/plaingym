// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import type { JobRegistration } from '../../core/registry.js';
import { createRunnerJobs, configureChargeRunner, rerunRestoreReconciliation } from '../billing/runner/runner.jobs.js';
import type { ChargeRunner } from '../billing/runner/index.js';
import { createTransitionJobs } from '../billing/transitions/transitions.jobs.js';
import { createWebhookInboxRecoveryJobs } from '../billing/webhooks/inbox-recovery.jobs.js';
import type { WebhookInbox } from '../billing/webhooks/inbox.js';
import { createWebhookInboxJobs } from '../billing/webhooks/inbox.jobs.js';
import { redactEarlierJob } from '../members/erasure-redaction.js';
import { createErasureJobs } from '../members/members.routes.js';
import { createLeftoverPasswordJob } from '../staff/profiles.jobs.js';
import { createAuditCatchupJobs } from './audit-catchup.jobs.js';
import { auditCatchupSteps } from './audit-catchup.steps.js';
import { jobs as healthJobs } from './jobs.js';

const gymId = uuidv7(), context = { gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock: new TestClock(new Date()) };

it('runs the steps in a fixed order, each with a mark of its own', () => {
  expect(auditCatchupSteps().map(step => step.key)).toEqual(['stripe_state', 'stripe_customer_links', 'stripe_customer_creations',
    'unsaved_payment_methods', 'signed_link_sessions', 'webhook_recovery', 'dunning', 'restores', 'payment_intents', 'refunds',
    'transition_effects', 'erasure', 'gym_markers', 'public_requests']);
});

it('schedules the catch-up every 15 minutes in the batch lane, for the job\'s gym', async () => {
  expect(healthJobs.find(job => job.id === 'health.audit_catchup')).toMatchObject({ cron: '*/15 * * * *', lane: 'batch' });
  const run = vi.fn(async () => undefined);
  await createAuditCatchupJobs(run)[0]!.handler({}, context);
  expect(run).toHaveBeenCalledExactlyOnceWith(gymId);
});

const stop = async (id: string) => { throw new Error('caught up ' + id); };
/** The hook stops each handler, so a job that did anything first would fail otherwise: nothing below it is configured. */
const hooked: readonly JobRegistration[] = [
  ...createTransitionJobs(() => undefined, stop),
  ...createRunnerJobs(() => undefined, undefined, undefined, stop),
  ...createWebhookInboxJobs({} as WebhookInbox, stop),
  ...createWebhookInboxRecoveryJobs(() => undefined, stop),
  ...createErasureJobs({}, stop).filter(job => job.id === redactEarlierJob),
  createLeftoverPasswordJob(() => undefined, stop),
];
it('covers the transition, charge runner and webhook jobs, the daily erasure check and the staff password cleanup', () => {
  expect(hooked.map(job => job.id).sort()).toEqual(['billing.runner.charge_failures', 'billing.runner.daily', 'billing.runner.reconcile',
    'billing.runner.restore', 'billing.runner.retry', 'billing.transitions.effect', 'billing.transitions.publish', 'billing.webhooks.dispatch',
    'billing.webhooks.recover', 'members.erasure.redact_earlier', 'staff.leftover_passwords']);
});
it.each(hooked.map(job => [job.id, job] as const))('%s catches its gym up first', async (_id, job) => {
  await expect(job.handler(undefined, context)).rejects.toThrow('caught up ' + gymId);
});

it('catches the gym up before go-live reruns the restore check', async () => {
  const order: string[] = [], restoreId = uuidv7();
  configureChargeRunner({ postRestore: async () => { order.push('check'); } } as unknown as ChargeRunner);
  await rerunRestoreReconciliation(gymId, new Date(), restoreId, async id => { order.push(id); });
  expect(order).toEqual([gymId, 'check']);
});
