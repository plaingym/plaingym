// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { auditEvents, expiredCheckoutSessions, stripeDisconnects } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';
import { createFactories } from './testing/factories.js';

const database = useUpgradeTestDatabase('0080_disputed_amount', { applySecurity: true });
const factory = createFactories(database);

it('fills the disconnects and expired sessions from the audit rows of the same gym', async () => {
  const gym = uuidv7(), other = uuidv7(), empty = uuidv7();
  for (const id of [gym, other, empty]) await factory('gyms', id);
  const day = (number: number) => new Date(Date.UTC(2026, 10, number, 12));
  const audit = async (gymId: string, action: string, number: number, after: unknown) =>
    (await factory('auditEvents', gymId, { action, targetType: 'gym', targetId: gymId, after, occurredAt: day(number) })).id;

  const first = await audit(gym, 'integrations.stripe_removed', 5, { mode: null, expiredSessions: ['cs_closed', 'cs_webhook', 7, null] });
  // A disconnect audit from before the sessions were listed, and one whose list isn't a list.
  const second = await audit(gym, 'integrations.stripe_removed', 9, { mode: null });
  const third = await audit(gym, 'integrations.stripe_removed', 10, { expiredSessions: 'cs_not_a_list' });
  await audit(gym, 'billing.webhook.checkout_expired', 6, { checkoutSessionId: null, expiredSessionId: 'cs_webhook' });
  await audit(gym, 'billing.webhook.checkout_expired', 4, { expiredSessionId: 'cs_webhook' });
  await audit(gym, 'billing.runner.checkout_released', 3, { checkoutSessionId: null, expiredSessionId: 'cs_released' });
  await audit(gym, 'billing.webhook.expiry_finished', 7, { expiredSessionId: 'cs_finished' });
  await audit(gym, 'billing.checkout.expired', 2, { sessionId: 'cs_restarted' });
  // None of these names an expired session: earlier releases recorded a restart without one, and a start is no expiry.
  await audit(gym, 'billing.checkout.expired', 1, null);
  await audit(gym, 'billing.webhook.checkout_expired', 1, { expiredSessionId: null });
  await audit(gym, 'billing.checkout.started', 1, { sessionId: 'cs_open' });
  await audit(gym, 'setup.stripe_configured', 1, { configured: false, mode: null });
  const theirs = await audit(other, 'integrations.stripe_removed', 8, { expiredSessions: ['cs_closed'] });
  const audits = () => database.forGym(gym, tx => tx.select().from(auditEvents).orderBy(asc(auditEvents.id)));
  const before = await audits();

  await migrateDatabase(database.maintenanceUrl);

  const read = (gymId: string) => database.forGym(gymId, async tx => ({
    disconnects: await tx.select({ id: stripeDisconnects.id, at: stripeDisconnects.disconnectedAt }).from(stripeDisconnects).orderBy(asc(stripeDisconnects.disconnectedAt)),
    expired: await tx.select({ id: expiredCheckoutSessions.sessionId, at: expiredCheckoutSessions.recordedAt }).from(expiredCheckoutSessions)
      .orderBy(asc(expiredCheckoutSessions.recordedAt)),
  }));
  expect(await read(gym)).toEqual({
    disconnects: [{ id: first, at: day(5) }, { id: second, at: day(9) }, { id: third, at: day(10) }],
    expired: [{ id: 'cs_restarted', at: day(2) }, { id: 'cs_released', at: day(3) }, { id: 'cs_webhook', at: day(4) },
      { id: 'cs_closed', at: day(5) }, { id: 'cs_finished', at: day(7) }],
  });
  expect(await read(other)).toEqual({ disconnects: [{ id: theirs, at: day(8) }], expired: [{ id: 'cs_closed', at: day(8) }] });
  expect(await read(empty)).toEqual({ disconnects: [], expired: [] });
  expect(await audits()).toEqual(before);
});
