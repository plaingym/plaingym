// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0057_billing_transition_effects', { applySecurity: true });

it('fills public_requests from the intake audits of members that still exist and aren\'t erased', async () => {
  const gymId = uuidv7(), otherGym = uuidv7(), householdId = uuidv7(), otherHousehold = uuidv7();
  const live = uuidv7(), later = uuidv7(), erased = uuidv7(), gone = uuidv7(), foreign = uuidv7(), plain = uuidv7(), staffMade = uuidv7();
  const requestId = uuidv7(), laterRequest = uuidv7(), foreignRequest = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    for (const [gym, home] of [[gymId, householdId], [otherGym, otherHousehold]] as const) {
      await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gym}, 'Gym', ${gym}, 'USD')`;
      await maintenance.sql`insert into households (id, gym_id, name) values (${home}, ${gym}, 'Family')`;
    }
    for (const id of [live, later, erased, plain, staffMade]) await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${id}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await maintenance.sql`update members set anonymized_at = now() where id = ${erased}`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${foreign}, ${otherGym}, ${otherHousehold}, 'Test', 'Member')`;
    const audit = (gym: string, action: string, target: string, after: unknown, at: string, id = uuidv7()) => maintenance.sql`insert into audit_events
      (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${id}, ${gym}, 'system', ${action}, 'member', ${target}, ${after === null ? null : JSON.stringify(after)}::jsonb, ${at})`;
    const liveAudit = uuidv7();
    await audit(gymId, 'public.privates.received', live, { requestId }, '2026-11-01T10:00:00Z', liveAudit);
    await audit(gymId, 'public.privates.received', later, { requestId: laterRequest.toUpperCase() }, '2026-11-02T10:00:00Z');
    await audit(gymId, 'public.privates.received', erased, { requestId }, '2026-11-03T10:00:00Z');
    // A deleted member's audit stays, with no member to name.
    await audit(gymId, 'public.privates.received', gone, { requestId }, '2026-11-04T10:00:00Z');
    await audit(otherGym, 'public.privates.received', foreign, { requestId: foreignRequest }, '2026-11-05T10:00:00Z');
    // No request ID, another action, or a value that isn't an ID.
    await audit(gymId, 'public.trial.received', plain, null, '2026-11-06T10:00:00Z');
    await audit(gymId, 'public.privates.received', plain, { other: requestId }, '2026-11-06T10:00:00Z');
    await audit(gymId, 'member.created', staffMade, { requestId }, '2026-11-07T10:00:00Z');
    await audit(gymId, 'public.privates.received', staffMade, { requestId: 'not-an-id' }, '2026-11-07T10:00:00Z');
    await migrateDatabase(database.maintenanceUrl);
    const rows = await maintenance.sql`select id, gym_id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
      action, request_id, member_id from public_requests order by public_requests.created_at`;
    expect(rows.map(row => ({ ...row }))).toEqual([
      { id: liveAudit, gym_id: gymId, created_at: '2026-11-01T10:00:00Z', action: 'public.privates.received', request_id: requestId, member_id: live },
      { id: expect.any(String), gym_id: gymId, created_at: '2026-11-02T10:00:00Z', action: 'public.privates.received', request_id: laterRequest, member_id: later },
      { id: expect.any(String), gym_id: otherGym, created_at: '2026-11-05T10:00:00Z', action: 'public.privates.received', request_id: foreignRequest, member_id: foreign },
    ]);
    // Deleting a member takes its row with it.
    await maintenance.sql`delete from members where id = ${later}`;
    expect(await maintenance.sql`select member_id from public_requests where gym_id = ${gymId}`).toEqual([{ member_id: live }]);
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});
