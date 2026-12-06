// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures age a gym's marks by the database's own time.
import { asc, eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, members, publicRequests, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A second connection holds an erasure's transaction open on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { createMembersService } from '../../areas/members/members.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { publicPrivatesReceived } from './privates.js';
import { publicRequestsCatchup } from './requests.catchup.js';
import { createPublicPagesService } from './service.js';

const db = useTestDatabase(), factory = createFactories(db), timezone = 'America/New_York';

async function fixture() {
  const gymId = uuidv7(), otherGym = uuidv7(), clock = new TestClock('2026-12-01T12:00:00Z'), spent = { participants: 0 };
  for (const id of [gymId, otherGym]) await factory('gyms', id, { timezone });
  const pages = createPublicPagesService({ scope: db.forGym, clock, notifyStaff: async () => {},
    reserveIntake: async ({ participants }) => { spent.participants += participants; return async () => { spent.participants -= participants; }; },
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor: async id => new FakeUploads(id, clock) }) });
  const make = (requestId: string, gym = gymId) => pages.prospect(gym, { contact: { name: 'Alex Visitor', email: 'alex@example.invalid' },
    member: { firstName: 'Alex', lastName: 'Visitor', dateOfBirth: '1990-01-02' } }, timezone,
  { action: publicPrivatesReceived, source: 'private_lesson', requestId });
  const requests = (gym = gymId) => db.forGym(gym, tx => tx.select().from(publicRequests).orderBy(asc(publicRequests.id)));
  /** An intake as the earlier release left it: its member and audit row, and no request record. */
  const earlier = async (requestId: string, gym = gymId) => {
    const id = await make(requestId, gym);
    await db.forGym(gym, tx => tx.delete(publicRequests).where(eq(publicRequests.memberId, id)));
    return id;
  };
  const run = async () => {
    await db.forGym(gymId, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 day'` }));
    await createAuditCatchup({ steps: () => [publicRequestsCatchup], scope: db.forGym }).run(gymId);
  };
  return { gymId, otherGym, clock, spent, make, earlier, requests, run };
}

it('finds the member of a request known only from its intake audit, spends nothing, and leaves another gym alone', async () => {
  const f = await fixture(), requestId = uuidv7(), first = await f.earlier(requestId.toUpperCase());
  await f.earlier(requestId, f.otherGym);
  const spent = f.spent.participants;
  await f.run();
  expect(await f.make(requestId)).toBe(first);
  expect(f.spent.participants).toBe(spent);
  expect(await db.forGym(f.gymId, tx => tx.select({ id: members.id }).from(members))).toEqual([{ id: first }]);
  const [intake] = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, publicPrivatesReceived)));
  const rows = await f.requests();
  expect(rows).toEqual([{ id: intake!.id, gymId: f.gymId, createdAt: intake!.occurredAt, action: publicPrivatesReceived, requestId, memberId: first }]);
  await f.run();
  expect(await f.requests()).toEqual(rows);
  expect(await f.requests(f.otherGym)).toEqual([]);
});

it('keeps the record this release wrote, and passes over audit rows without a request ID or a member', async () => {
  const f = await fixture(), memberId = await f.make(uuidv7()), before = await f.requests();
  const person = await factory('members', f.gymId);
  const audit = (targetId: string, after?: object, targetType = 'member') => db.forGym(f.gymId, tx => tx.insert(auditEvents).values({ gymId: f.gymId,
    actorKind: 'system', action: publicPrivatesReceived, targetType, targetId, after, occurredAt: new Date('2026-11-01T12:00:00Z') }));
  await audit(memberId, { requestId: uuidv7() });
  await audit(person.id);
  await audit(person.id, { requestId: 'not-an-id' });
  await audit(person.id, { requestId: uuidv7() }, 'household');
  await audit(uuidv7(), { requestId: uuidv7() });
  await f.run();
  expect(await f.requests()).toEqual(before);
});

it('gives an erased member no record, also when the erasure commits while the catch-up waits for it', async () => {
  const f = await fixture(), requestId = uuidv7(), erased = await f.earlier(uuidv7()), racing = await f.earlier(requestId);
  await createMembersService({ scope: db.forGym, clock: f.clock, pinSecret: async () => new Uint8Array(32).fill(7) })
    .eraseMember({ gymId: f.gymId, actor: { kind: 'system' } }, erased, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone });
  const erasing = openConnection(db.maintenanceUrl, 2);
  try {
    let caughtUp!: Promise<void>;
    await erasing.sql.begin(async tx => {
      await tx`select id from members where id = ${racing} for update`;
      await tx`update members set anonymized_at = now() where id = ${racing}`;
      const [own] = await tx<{ xid: string }[]>`select pg_current_xact_id()::xid::text as xid`;
      caughtUp = f.run();
      // Handled below; this only keeps an early failure from being reported as unhandled.
      caughtUp.catch(() => undefined);
      await expect.poll(async () => (await erasing.sql`select 1 from pg_locks where not granted and transactionid::text = ${own!.xid}`).length,
        { timeout: 10_000 }).toBe(1);
    });
    await caughtUp;
  } finally { await erasing.close(); }
  expect(await f.requests()).toEqual([]);
  expect(await f.make(requestId)).not.toBe(racing);
});
