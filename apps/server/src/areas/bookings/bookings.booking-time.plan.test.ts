// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- EXPLAIN inspects the production query on the disposable database.
import { sql } from 'drizzle-orm';
import { classBookings, classSessions, members, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE needs the table owner on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { latestBookingTimeQuery } from './bookings.js';

const db = useTestDatabase(), factory = createFactories(db);

interface PlanNode {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Shared Hit Blocks': number; 'Shared Read Blocks': number; Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

const MEMBERS = 1_000, SESSIONS = 5_000, PER_SESSION = 20;

/**
 * A gym with 1,000 members and 100,000 bookings: 5,000 past sessions of 20 bookings each, one in ten cancelled. The
 * lookup runs for one of those sessions and for a new session nobody has booked yet, the case of every first booking.
 */
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const user = await factory('authUser', gymId), household = await factory('households', gymId);
  const memberIds = Array.from({ length: MEMBERS }, () => uuidv7());
  await db.forGym(gymId, tx => tx.insert(members).values(memberIds.map((id, n) =>
    ({ id, gymId, householdId: household.id, firstName: `First ${n}`, lastName: `Last ${n}`, status: 'active' }))));
  const first = Date.parse('2024-01-01T12:00:00Z'), hour = 3_600_000;
  const sessionIds = Array.from({ length: SESSIONS }, () => uuidv7());
  for (let start = 0; start < SESSIONS; start += 1_000) {
    await db.forGym(gymId, tx => tx.insert(classSessions).values(sessionIds.slice(start, start + 1_000).map((id, i) => {
      const startsAt = new Date(first + (start + i) * 3 * hour);
      return { id, gymId, name: 'Class', startsAt, endsAt: new Date(startsAt.getTime() + hour) };
    })));
  }
  const bookings = sessionIds.flatMap((sessionId, s) => Array.from({ length: PER_SESSION }, (_, i) => {
    const n = s * PER_SESSION + i;
    return { id: uuidv7(), gymId, sessionId, memberId: memberIds[(s * 7 + i) % MEMBERS]!, bookedBy: user.id, bookedByKind: 'staff',
      status: n % 10 === 0 ? 'cancelled' : 'booked', cancelledAt: n % 10 === 0 ? new Date(first + s * 3 * hour) : null,
      createdAt: new Date(first + s * 3 * hour - (PER_SESSION - i) * 60_000) };
  }));
  for (let start = 0; start < bookings.length; start += 2_000) {
    await db.forGym(gymId, tx => tx.insert(classBookings).values(bookings.slice(start, start + 2_000)));
  }
  const fresh = await factory('classSessions', gymId);
  const maintenance = openConnection(db.maintenanceUrl, 1);
  try { await maintenance.sql`vacuum analyze class_bookings`; } finally { await maintenance.close(); }
  // The second of two runs, so pages touched for the first time after the inserts don't count.
  const explain = async (sessionId: string) => {
    const run = () => db.forGym(gymId, tx =>
      // eslint-disable-next-line database/system-tables -- Explain the gym-scoped production query under forced RLS.
      tx.execute(sql`explain (analyze, buffers, format json) ${latestBookingTimeQuery(tx, sessionId).getSQL()}`));
    await run();
    const [row] = await run();
    const raw = row?.['QUERY PLAN'];
    const [{ Plan: plan }] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as [{ Plan: PlanNode }];
    return { buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
      nodes: nodes(plan).map(node => [node['Node Type'], node['Index Name'] ?? node['Relation Name']].filter(Boolean).join(' ')) };
  };
  const latest = (sessionId: string) => db.forGym(gymId, tx => latestBookingTimeQuery(tx, sessionId));
  return { booked: sessionIds[SESSIONS / 2]!, fresh: fresh.id, bookings, explain, latest };
}

it('reads the latest booking time of a session from its session index, not the gym\'s booking history', async () => {
  const f = await fixture();
  for (const sessionId of [f.booked, f.fresh]) {
    // Without the index the planner walked the gym's whole range of the member index (about 1,000 buffers) and sorted.
    const plan = await f.explain(sessionId);
    expect(plan.nodes).toEqual(['Limit', 'Index Only Scan class_bookings_session_created_idx']);
    expect(plan.buffers).toBeLessThanOrEqual(10);
  }
  const expected = f.bookings.filter(row => row.sessionId === f.booked).map(row => row.createdAt.getTime());
  expect((await f.latest(f.booked))[0]!.createdAt.getTime()).toBe(Math.max(...expected));
  expect(await f.latest(f.fresh)).toEqual([]);
}, 300_000);
