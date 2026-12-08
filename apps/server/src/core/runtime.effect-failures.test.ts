// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, gymMarkers, uuidv7 } from '@plaingym/db';
import { healthContracts, exhaustedEffectsResponseSchema } from '@plaingym/shared/contracts';
import { useDemoRuntime } from './runtime.fixture.test-helper.js';
import { inBackground } from './background.js';
import { clock } from './clock.js';
import { configureAuditCatchup } from './ensure-caught-up.js';
import { effectJob } from '../areas/billing/transitions/effects.js';
import { readEffectEvents, seedEffect, type EffectEvent } from '../areas/billing/transitions/effects.test-helper.js';
import { webhookRecoveryJob } from '../areas/billing/webhooks/inbox-recovery.jobs.js';
import { oldMarks } from '../areas/health/audit-catchup.test-helper.js';

// Takes the test setup's catch-up away, so only the one startRuntime hands over works here.
configureAuditCatchup(() => { throw new Error('startRuntime handed over no catch-up'); });
const app = useDemoRuntime({ sandbox: true }), { database, factory } = app;
it('wires the runtime Health list, Retry, Dismiss and effect handler to the same billing service', async () => {
  const { sandbox } = app, gymId = sandbox.gymId, cookie = await app.login('owner');
  const home = await factory('households', gymId), bill = await factory('invoices', gymId, { householdId: home.id, status: 'paid', number: 900001, paidAt: clock.now() });
  const retryId = uuidv7(), dismissId = uuidv7();
  for (const id of [retryId, dismissId]) {
    const work = { invoiceId: bill.id, kind: 'activate_memberships' } as const;
    await seedEffect(database.forGym, gymId, work, { id, at: clock.now(), publishedAt: clock.now(), exhausted: { at: clock.now(), after: work } });
  }
  const get = () => app.runtime.app.request(sandbox.origin + healthContracts.listEffectFailures.path, { headers: app.headers(sandbox, cookie) });
  expect(exhaustedEffectsResponseSchema.parse(await (await get()).json()).data.map(row => row.effectId).sort()).toEqual([retryId, dismissId].sort());
  const retry = await app.post(healthContracts.retryEffect.path, { effectId: retryId }, sandbox.origin, { cookie });
  expect(retry.status, await retry.clone().text()).toBe(200);
  const handler = app.handlers.get(effectJob)!;
  await handler({ effectId: retryId }, { gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock });
  const dismiss = await app.post(healthContracts.dismissEffect.path, { effectId: dismissId }, sandbox.origin, { cookie });
  expect(dismiss.status, await dismiss.clone().text()).toBe(200);
  expect(exhaustedEffectsResponseSchema.parse(await (await get()).json()).data).toEqual([]);
  const events = (event: EffectEvent, id: string) => readEffectEvents(database.forGym, gymId, event, id);
  expect((await events('staff_retried', retryId)).length).toBeGreaterThan(0);
  expect((await events('completed', retryId)).length).toBeGreaterThan(0);
  expect(await events('dismissed', dismissId)).toEqual(expect.arrayContaining([expect.objectContaining({ actorKind: 'user' })]));
});

it('catches a gym up before a job and before a request, with the steps the runtime handed over', async () => {
  const { sandbox } = app, gymId = sandbox.gymId, cookie = await app.login('owner');
  /** The marker the gym has, after `work`, for a deleted image an earlier release recorded only as an audit row. */
  async function markerAfter(work: () => Promise<unknown>) {
    const imageId = uuidv7();
    await oldMarks(database.forGym, gymId);
    await database.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action: 'waiver.signature_image.deleted',
      targetType: 'waiver_signature_image', targetId: imageId, occurredAt: clock.now() }));
    const read = () => database.forGym(gymId, tx => tx.select({ key: gymMarkers.key }).from(gymMarkers).where(eq(gymMarkers.subjectId, imageId)));
    expect(await read()).toEqual([]);
    await work();
    return read();
  }
  const caughtUp = [{ key: 'waiver.signature_image.deleted' }];
  expect(await markerAfter(() => inBackground(async () => app.handlers.get(webhookRecoveryJob)!({},
    { gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock })))).toEqual(caughtUp);
  // Dismissing an effect that doesn't exist changes nothing, but catches the gym up first.
  expect(await markerAfter(async () => {
    const response = await app.post(healthContracts.dismissEffect.path, { effectId: uuidv7() }, sandbox.origin, { cookie });
    expect(response.status, await response.clone().text()).toBe(404);
  })).toEqual(caughtUp);
});
