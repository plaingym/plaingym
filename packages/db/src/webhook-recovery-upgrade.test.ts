// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { auditEvents, stripeEventRecovery } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0059_billing_state', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
const retried = 'billing.webhook.dispatch_retried', exhausted = 'billing.webhook.dispatch_recovery_exhausted';

it('copies each stored event’s dispatch recovery from its reset and exhaustion audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), maintenance = openConnection(database.maintenanceUrl, 1);
  const events = { neverExhausted: uuidv7(), openExhaustion: uuidv7(), resetAfter: uuidv7(), tiedReset: uuidv7(),
    unreadableTime: uuidv7(), impossibleDate: uuidv7(), untouched: uuidv7() };
  const audit = (gym: string, action: string, targetId: string, minute: number, after: object = {}) => maintenance.sql`
    insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
    values (${uuidv7()}, ${gym}, 'system', ${action}, 'stripe_event', ${targetId}, ${JSON.stringify(after)}::jsonb,
      ${at(minute).toISOString()}::timestamptz)`;
  // What the sweep read from the audit rows before the upgrade: closed, resets since the latest exhaustion, the latest
  // of those resets' own time, and the latest dispatch stamp.
  const before = (eventId: string) => maintenance.sql<{ closed: boolean; resets: number; lastReset: Date | null; stamp: Date }[]>`
    select
      exists (select 1 from audit_events e where e.gym_id = ${gymId} and e.action = ${exhausted} and e.target_id = ${eventId})
        and not exists (select 1 from audit_events r where r.gym_id = ${gymId} and r.action = ${retried} and r.target_id = ${eventId}
          and r.occurred_at >= (select max(e.occurred_at) from audit_events e where e.gym_id = ${gymId} and e.action = ${exhausted}
            and e.target_id = ${eventId})) as closed,
      (select count(*)::integer from audit_events r where r.gym_id = ${gymId} and r.action = ${retried} and r.target_id = ${eventId}
        and r.occurred_at >= coalesce((select max(e.occurred_at) from audit_events e where e.gym_id = ${gymId}
          and e.action = ${exhausted} and e.target_id = ${eventId}), '-infinity'::timestamptz)) as resets,
      (select coalesce((r.after->>'at')::timestamptz, r.occurred_at) from audit_events r where r.gym_id = ${gymId}
        and r.action = ${retried} and r.target_id = ${eventId}
        and r.occurred_at >= coalesce((select max(e.occurred_at) from audit_events e where e.gym_id = ${gymId}
          and e.action = ${exhausted} and e.target_id = ${eventId}), '-infinity'::timestamptz)
        order by r.occurred_at desc, r.id desc limit 1) as "lastReset",
      (select max(d.occurred_at) from audit_events d where d.gym_id = ${gymId} and d.action in (${retried}, ${exhausted})
        and d.target_id = ${eventId}) as stamp`.then(([row]) => row!);
  const answers: Record<string, Awaited<ReturnType<typeof before>>> = {};
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    for (const id of Object.values(events)) await maintenance.sql`
      insert into stripe_events (id, event_id, gym_id, type, payload, received_at, error)
      values (${id}, ${'evt_' + id}, ${gymId}, 'payment_intent.succeeded', '{}'::jsonb, ${at(0).toISOString()}, 'handler_failed')`;
    // Never exhausted: two resets, the later stamped after its own clock read.
    await audit(gymId, retried, events.neverExhausted, 1, { jobId: uuidv7(), at: at(1).toISOString() });
    await audit(gymId, retried, events.neverExhausted, 3, { jobId: uuidv7(), at: at(2).toISOString() });
    // Another gym's audit row naming the event changes nothing.
    await audit(otherGymId, exhausted, events.neverExhausted, 4);
    // Five resets, then an open exhaustion.
    for (const minute of [1, 2, 3, 4, 5]) await audit(gymId, retried, events.openExhaustion, minute, { at: at(minute).toISOString() });
    await audit(gymId, exhausted, events.openExhaustion, 10, { resets: 5 });
    // Exhausted, then one redelivery reset from a clock behind the exhaustion: its stamp follows the exhaustion.
    for (const minute of [1, 2, 3, 4, 5]) await audit(gymId, retried, events.resetAfter, minute, { at: at(minute).toISOString() });
    await audit(gymId, exhausted, events.resetAfter, 10, { resets: 5 });
    await audit(gymId, retried, events.resetAfter, 11, { at: at(8).toISOString() });
    // Written before stamps strictly increased: an earlier reset stays closed, one tying the exhaustion reopens it.
    await audit(gymId, retried, events.tiedReset, 9);
    await audit(gymId, exhausted, events.tiedReset, 10);
    await audit(gymId, retried, events.tiedReset, 10);
    // A reset whose own time can't be read counts by its stamp.
    await audit(gymId, retried, events.unreadableTime, 6, { at: 'not a time' });
    // So does one shaped like a UTC ISO time on a date that doesn't exist.
    await audit(gymId, retried, events.impossibleDate, 7, { at: '2026-02-30T00:00:00Z' });
    // Audit rows naming no stored event are not copied.
    await audit(gymId, retried, uuidv7(), 1);
    for (const [name, id] of Object.entries(events))
      if (name !== 'unreadableTime' && name !== 'impossibleDate') answers[name] = await before(id);
  } finally { await maintenance.close(); }
  const auditCount = await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length);

  await migrateDatabase(database.maintenanceUrl);

  const rows = await database.forGym(gymId, tx => tx.select().from(stripeEventRecovery).orderBy(asc(stripeEventRecovery.eventId)));
  const byEvent = new Map(rows.map(row => [row.eventId, row]));
  const row = (eventId: string) => byEvent.get(eventId);
  expect(rows.map(copied => copied.id)).toEqual(rows.map(copied => copied.eventId));
  expect(rows.every(copied => copied.gymId === gymId)).toBe(true);
  expect(row(events.neverExhausted)).toMatchObject({ resets: 2, lastResetAt: at(2), lastResetStamp: at(3), exhaustedAt: null,
    lastDispatchStamp: at(3) });
  expect(row(events.openExhaustion)).toMatchObject({ resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: at(10),
    lastDispatchStamp: at(10) });
  expect(row(events.resetAfter)).toMatchObject({ resets: 1, lastResetAt: at(8), lastResetStamp: at(11), exhaustedAt: at(10),
    lastDispatchStamp: at(11) });
  expect(row(events.tiedReset)).toMatchObject({ resets: 1, lastResetAt: at(10), lastResetStamp: at(10), exhaustedAt: at(10),
    lastDispatchStamp: at(10) });
  expect(row(events.unreadableTime)).toMatchObject({ resets: 1, lastResetAt: at(6), lastResetStamp: at(6), exhaustedAt: null,
    lastDispatchStamp: at(6) });
  expect(row(events.impossibleDate)).toMatchObject({ resets: 1, lastResetAt: at(7), lastResetStamp: at(7), exhaustedAt: null,
    lastDispatchStamp: at(7) });
  expect(row(events.untouched)).toBeUndefined();
  expect(rows).toHaveLength(6);
  // Recovery reads the same answers from each row as it read from the audit rows: closed means exhausted with no reset since.
  for (const [name, answer] of Object.entries(answers)) {
    const copied = row(events[name as keyof typeof events]);
    expect({ name, closed: copied ? copied.exhaustedAt !== null && copied.resets === 0 : false, resets: copied?.resets ?? 0,
      lastReset: copied?.lastResetAt ?? null, stamp: copied?.lastDispatchStamp ?? null })
      .toEqual({ name, ...answer, lastReset: answer.lastReset && new Date(answer.lastReset), stamp: answer.stamp && new Date(answer.stamp) });
  }
  expect(answers.openExhaustion!.closed).toBe(true);
  expect(answers.resetAfter!.closed).toBe(false);
  expect(await database.forGym(otherGymId, tx => tx.select().from(stripeEventRecovery))).toEqual([]);
  // The audit rows stay as they were.
  expect(await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length)).toBe(auditCount);
});
