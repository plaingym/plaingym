// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { auditEvents, signedLinkSessions } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0059_billing_state', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));

it('keeps each session a link started, from its start audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), otherHouseholdId = uuidv7(), invoiceId = uuidv7();
  const payLink = uuidv7(), cardLink = uuidv7(), otherLink = uuidv7(), laterLink = uuidv7();
  const audits = { checkout: uuidv7(), setup: uuidv7(), first: uuidv7(), second: uuidv7() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (id: string, gym: string, action: string, targetId: string, after: unknown, minute: number, targetType = 'signed_link') => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${id}, ${gym}, 'system', ${action}, ${targetType}, ${targetId}, ${after === null ? null : JSON.stringify(after)}::jsonb,
      ${at(minute).toISOString()}::timestamptz)`;
  };
  const hash = (digit: string) => digit.repeat(64);
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    for (const [id, gym] of [[householdId, gymId], [otherHouseholdId, otherGymId]] as const)
      await maintenance.sql`insert into households (id, gym_id, name) values (${id}, ${gym}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'open', 1, '2026-11-01', 5000, 'USD')`;
    const link = (id: string, gym: string, household: string, purpose: string, digit: string, invoice: string | null = null) =>
      maintenance.sql`insert into signed_links (id, gym_id, household_id, token_hash, purpose, invoice_id, expires_at)
        values (${id}, ${gym}, ${household}, ${hash(digit)}, ${purpose}, ${invoice}, '2027-01-01T00:00:00Z'::timestamptz)`;
    await link(payLink, gymId, householdId, 'pay_invoice', '1', invoiceId);
    await link(cardLink, gymId, householdId, 'update_card', '2');
    await link(laterLink, gymId, householdId, 'update_card', '3');
    await link(otherLink, otherGymId, otherHouseholdId, 'update_card', '4');
    await audit(audits.checkout, gymId, 'billing.checkout.started', payLink, { sessionId: 'cs_pay' }, 1);
    await audit(audits.setup, gymId, 'billing.card_setup.started', cardLink, { sessionId: 'cs_card', customerId: 'cus_1' }, 2);
    // A session two links name belongs to the link that started it first.
    await audit(audits.first, gymId, 'billing.card_setup.started', cardLink, { sessionId: 'cs_shared' }, 3);
    await audit(audits.second, gymId, 'billing.card_setup.started', laterLink, { sessionId: 'cs_shared' }, 4);
    // Another gym's audit row naming this gym's link keeps nothing; its own link's start is kept in its own gym.
    await audit(uuidv7(), otherGymId, 'billing.card_setup.started', cardLink, { sessionId: 'cs_foreign' }, 5);
    await audit(uuidv7(), otherGymId, 'billing.card_setup.started', otherLink, { sessionId: 'cs_other' }, 6);
    // A start whose link is gone, that names no session, or that is not a start keeps nothing.
    await audit(uuidv7(), gymId, 'billing.card_setup.started', uuidv7(), { sessionId: 'cs_gone' }, 7);
    await audit(uuidv7(), gymId, 'billing.card_setup.started', cardLink, { customerId: 'cus_1' }, 8);
    await audit(uuidv7(), gymId, 'billing.card_setup.started', cardLink, { sessionId: '' }, 9);
    await audit(uuidv7(), gymId, 'billing.card_setup.started', cardLink, { sessionId: 7 }, 10);
    await audit(uuidv7(), gymId, 'billing.card_setup.started', cardLink, null, 11);
    await audit(uuidv7(), gymId, 'billing.card_setup.reserved', cardLink, { sessionId: 'cs_reserved' }, 12);
    await audit(uuidv7(), gymId, 'billing.card_setup.started', cardLink, { sessionId: 'cs_other_target' }, 13, 'invoice');
  } finally { await maintenance.close(); }
  const auditCount = await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length);

  await migrateDatabase(database.maintenanceUrl);

  const rows = await database.forGym(gymId, tx => tx.select().from(signedLinkSessions).orderBy(asc(signedLinkSessions.startedAt)));
  expect(rows.map(({ id, gymId: gym, linkId, sessionId, kind, startedAt, createdAt }) => ({ id, gym, linkId, sessionId, kind, startedAt, createdAt })))
    .toEqual([
      { id: audits.checkout, gym: gymId, linkId: payLink, sessionId: 'cs_pay', kind: 'checkout', startedAt: at(1), createdAt: at(1) },
      { id: audits.setup, gym: gymId, linkId: cardLink, sessionId: 'cs_card', kind: 'card_setup', startedAt: at(2), createdAt: at(2) },
      { id: audits.first, gym: gymId, linkId: cardLink, sessionId: 'cs_shared', kind: 'card_setup', startedAt: at(3), createdAt: at(3) },
    ]);
  expect(await database.forGym(otherGymId, tx => tx.select().from(signedLinkSessions))).toMatchObject([
    { gymId: otherGymId, linkId: otherLink, sessionId: 'cs_other', kind: 'card_setup' },
  ]);
  // The audit rows stay as they were.
  expect(await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(found => found.length)).toBe(auditCount);
});
