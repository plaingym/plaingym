// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { stripeCustomerCreations } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0065_stripe_customer_links', { applySecurity: true });

it('fills each household\'s customer creation generation, reservation, attempt and holds from the audit rows of the same gym', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7();
  const homes = { fresh: uuidv7(), retried: uuidv7(), changed: uuidv7(), unlinked: uuidv7(), cleared: uuidv7(), ambiguous: uuidv7(),
    staleRetry: uuidv7(), other: uuidv7() };
  const ids: Record<string, string> = Object.create(null) as Record<string, string>, at = (value: string) => new Date(value);
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug) values (${id}, 'Gym', ${id})`;
    for (const [key, id] of Object.entries(homes))
      await maintenance.sql`insert into households (id, gym_id, name) values (${id}, ${key === 'other' ? otherGymId : gymId}, 'Family')`;
    const audit = async (name: string, action: string, householdId: string, after: unknown, time: string, gym = gymId) => {
      ids[name] = uuidv7();
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at, created_at)
        values (${ids[name]}, ${gym}, 'system', ${action}, 'household', ${householdId}, ${JSON.stringify(after)}::jsonb, ${time}, ${time})`;
      return ids[name];
    };
    const reserved = 'billing.customer.creation_reserved', retried = 'billing.customer.creation_retried';
    const released = 'billing.customer.creation_released', unlinked = 'billing.customer.unlinked';
    const ambiguous = 'link_campaign.customer_match_ambiguous', held = 'link_campaign.customer_match_held';
    // A reservation with nothing after it.
    await audit('fresh', reserved, homes.fresh, { requestHash: 'hash-fresh' }, '2026-10-01T12:00:00Z');
    // Retried twice, the newest retry released.
    await audit('retried', reserved, homes.retried, { requestHash: 'hash-retried' }, '2026-10-01T12:00:00Z');
    await audit('retry1', retried, homes.retried, { reservation: ids.retried }, '2026-10-01T13:00:00Z');
    await audit('retry2', retried, homes.retried, { reservation: ids.retried }, '2026-10-01T14:00:00Z');
    await audit('release', released, homes.retried, { reservation: ids.retried, attempt: ids.retry2 }, '2026-10-01T15:00:00Z');
    // Held for changed details; an older release of an attempt since retried releases nothing.
    await audit('changed', reserved, homes.changed, { requestHash: 'hash-changed' }, '2026-10-01T12:00:00Z');
    await audit('changedRelease', released, homes.changed, { reservation: ids.changed, attempt: ids.changed }, '2026-10-01T13:00:00Z');
    await audit('changedRetry', retried, homes.changed, { reservation: ids.changed }, '2026-10-01T14:00:00Z');
    await audit('changedHeld', held, homes.changed, { reservation: ids.changed }, '2026-10-01T15:00:00Z');
    // Unlinked after a reservation, a retry, a hold and an ambiguous match, then reserved again in the new generation.
    await audit('old', reserved, homes.unlinked, { requestHash: 'hash-old' }, '2026-10-01T12:00:00Z');
    await audit('oldHeld', held, homes.unlinked, { reservation: ids.old }, '2026-10-01T13:00:00Z');
    await audit('oldAmbiguous', ambiguous, homes.unlinked, { reservation: ids.old }, '2026-10-01T13:00:00Z');
    await audit('unlink1', unlinked, homes.unlinked, { customerId: null }, '2026-10-02T12:00:00Z');
    await audit('unlink2', unlinked, homes.unlinked, { customerId: null }, '2026-10-03T12:00:00Z');
    // A reservation recording an older generation no longer counts.
    await audit('wrongGeneration', reserved, homes.unlinked, { requestHash: 'hash-wrong', unlinked: ids.unlink1 }, '2026-10-03T13:00:00Z');
    await audit('current', reserved, homes.unlinked, { requestHash: 'hash-current', unlinked: ids.unlink2 }, '2026-10-03T14:00:00Z');
    // Unlinked with no reservation since: a new generation that still once reserved.
    await audit('clearedReservation', reserved, homes.cleared, { requestHash: 'hash-cleared' }, '2026-10-01T12:00:00Z');
    await audit('clearedUnlink', unlinked, homes.cleared, { customerId: 'cus_test' }, '2026-10-02T12:00:00Z');
    // An ambiguous match naming no reservation, after an unlink; no reservation ever.
    await audit('ambiguousUnlink', unlinked, homes.ambiguous, { customerId: 'cus_bad' }, '2026-10-01T12:00:00Z');
    await audit('ambiguousNone', ambiguous, homes.ambiguous, { reservation: null }, '2026-10-01T13:00:00Z');
    // The newest retry names an older reservation: the attempt is the reservation itself.
    await audit('staleRetry', reserved, homes.staleRetry, { requestHash: 'hash-stale' }, '2026-10-01T12:00:00Z');
    await audit('staleRetryRetry', retried, homes.staleRetry, { reservation: uuidv7() }, '2026-10-01T13:00:00Z');
    // Skipped: a household that no longer exists, and another gym's audit naming this gym's household.
    await audit('gone', reserved, uuidv7(), { requestHash: 'hash-gone' }, '2026-10-01T12:00:00Z');
    await audit('crossGym', unlinked, homes.fresh, { customerId: null }, '2026-10-05T12:00:00Z', otherGymId);
    // The other gym's own reservation is its own.
    await audit('other', reserved, homes.other, { requestHash: 'hash-other' }, '2026-10-01T12:00:00Z', otherGymId);
    const before = await maintenance.sql`select id, action, target_id, after::text, occurred_at from audit_events order by id`;

    await migrateDatabase(database.maintenanceUrl);

    // Audit rows stay as history.
    expect(await maintenance.sql`select id, action, target_id, after::text, occurred_at from audit_events order by id`).toEqual(before);
    const rows = async (gym: string) => Object.fromEntries((await database.forGym(gym, tx => tx.select().from(stripeCustomerCreations)))
      .map(({ id: _id, gymId: _gym, createdAt: _created, householdId, ...row }) => [householdId, row]));
    const none = { generationId: null, reservationId: null, requestHash: null, reservedAt: null, attemptId: null, attemptAt: null,
      releasedAttemptId: null, ambiguousAt: null, ambiguousReservationId: null, heldReservationId: null, lastReservedAt: null };
    const reservation = (name: string, hash: string, time: string) => ({ reservationId: ids[name], requestHash: hash, reservedAt: at(time),
      attemptId: ids[name], attemptAt: at(time), lastReservedAt: at(time) });
    expect(await rows(gymId)).toEqual({
      [homes.fresh]: { ...none, ...reservation('fresh', 'hash-fresh', '2026-10-01T12:00:00Z') },
      [homes.retried]: { ...none, ...reservation('retried', 'hash-retried', '2026-10-01T12:00:00Z'), attemptId: ids.retry2,
        attemptAt: at('2026-10-01T14:00:00Z'), releasedAttemptId: ids.retry2 },
      [homes.changed]: { ...none, ...reservation('changed', 'hash-changed', '2026-10-01T12:00:00Z'), attemptId: ids.changedRetry,
        attemptAt: at('2026-10-01T14:00:00Z'), heldReservationId: ids.changed },
      [homes.unlinked]: { ...none, generationId: ids.unlink2, ...reservation('current', 'hash-current', '2026-10-03T14:00:00Z') },
      [homes.cleared]: { ...none, generationId: ids.clearedUnlink, lastReservedAt: at('2026-10-01T12:00:00Z') },
      [homes.ambiguous]: { ...none, generationId: ids.ambiguousUnlink, ambiguousAt: at('2026-10-01T13:00:00Z') },
      [homes.staleRetry]: { ...none, ...reservation('staleRetry', 'hash-stale', '2026-10-01T12:00:00Z') },
    });
    expect(await rows(otherGymId)).toEqual({ [homes.other]: { ...none, ...reservation('other', 'hash-other', '2026-10-01T12:00:00Z') } });
    // Each row keeps the same gym as the household it names.
    await expect(maintenance.sql`insert into stripe_customer_creations (id, gym_id, household_id) values (${uuidv7()}, ${otherGymId}, ${homes.fresh})`)
      .rejects.toMatchObject({ code: '23503' });
  } finally { await maintenance.close(); }
});
