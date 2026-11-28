// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, inject, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Read transaction-local statistics from the disposable test database.
import { sql } from 'drizzle-orm';
import { auditEvents, classCreditEntries, uuidv7, type Transaction } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE uses the disposable database's admin connection.
import { openConnection } from '@plaingym/db/client';
import { databaseUrl, useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { addDays, zonedInstant } from '@plaingym/shared/time';
import { TestClock } from '../../../core/clock.js';
import { cronOccurrences } from '../../../infra/jobs/cron.js';
import { jobs as billingJobs } from '../jobs.js';
import { createCreditExpiryJobs, createCreditExpiryService } from './expiry.jobs.js';
import { lockMemberCredits, usableLots } from './index.js';
import { createCreditLedgerService } from './ledger.service.js';
import { expiryCandidates } from './ledger.store.js';

const db = useTestDatabase(), factory = createFactories(db), timezone = 'America/New_York';
async function fixture(expiresAt: Date) {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  const member = await factory('members', gymId);
  const sale = await factory('classPackSales', gymId, { memberId: member.id, householdId: member.householdId });
  const lot = await factory('classCreditEntries', gymId, { memberId: member.id, kind: 'grant', credits: 3,
    saleId: sale.id, reason: null, adjustmentId: null, expiresAt });
  const rows = () => db.forGym(gymId, tx => tx.select().from(classCreditEntries).where(eq(classCreditEntries.memberId, member.id)));
  return { gymId, member, lot, rows };
}

describe('daily credit expiry', () => {
  it('does not revisit used-up or already-expired lots, including credits returned after expiry', async () => {
    const clock = new TestClock('2028-03-13T04:07:00Z'), f = await fixture(new Date('2028-03-13T04:00:00Z'));
    const used = await factory('members', f.gymId);
    const opening = await factory('classCreditEntries', f.gymId, { memberId: used.id, credits: 2, expiresAt: f.lot.expiresAt });
    await factory('classCreditEntries', f.gymId, { memberId: used.id, credits: -2, lotId: opening.id });
    let transactions = 0;
    const scope: typeof db.forGym = (gymId, work) => { transactions++; return db.forGym(gymId, work); };
    const service = createCreditExpiryService({ scope, clock });
    expect(await service.expire(f.gymId)).toBe(1);
    transactions = 0;
    expect(await service.expire(f.gymId)).toBe(0);
    expect(transactions).toBe(1); // Candidates only: no member transaction or lock.
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'reverse', credits: 1,
      lotId: f.lot.id, attendanceId: uuidv7(), adjustmentId: null, reason: null });
    transactions = 0;
    expect(await service.expire(f.gymId)).toBe(0);
    expect(transactions).toBe(1);
    const read = await createCreditLedgerService({ scope: db.forGym, clock }).read(f.gymId, f.member.id, {});
    expect(read.data.balance).toBe(0);
    expect(read.data.lots).toEqual([]);
  });
  it.each([['2028-03-12', 23], ['2028-11-05', 25]] as const)('expires at local midnight across %s DST (%s-hour day)', async (date, hours) => {
    const start = zonedInstant(date, '00:00', timezone, { gap: 'shift' })!;
    const expiresAt = zonedInstant(addDays(date, 1), '00:00', timezone, { gap: 'shift' })!;
    expect((expiresAt.getTime() - start.getTime()) / 3_600_000).toBe(hours);
    const f = await fixture(expiresAt), other = await fixture(expiresAt);
    const clock = new TestClock(new Date(expiresAt.getTime() - 1));
    const service = createCreditExpiryService({ scope: db.forGym, clock });
    expect(await service.expire(f.gymId)).toBe(0);
    expect(await db.forGym(f.gymId, tx => usableLots(tx, f.member.id, clock.now()))).toHaveLength(1);
    clock.set(expiresAt);
    expect(await db.forGym(f.gymId, tx => usableLots(tx, f.member.id, clock.now()))).toHaveLength(0);
    // Midnight blocks draws even though the job does not run until 00:07.
    expect(await f.rows()).toHaveLength(1);
    const job = createCreditExpiryJobs({ scope: db.forGym })[0]!;
    const until = zonedInstant(addDays(date, 1), '00:08', timezone, { gap: 'shift' })!;
    const runs = [...cronOccurrences(job.cron!, timezone, start, until)];
    expect(runs).toEqual([zonedInstant(date, '00:07', timezone, { gap: 'shift' }),
      zonedInstant(addDays(date, 1), '00:07', timezone, { gap: 'shift' })]);
    clock.set(runs[1]!);
    const context = { gymId: f.gymId, timezone, clock, jobId: uuidv7(), attempt: 1 };
    await job.handler({}, context); await job.handler({}, context);
    expect((await f.rows()).filter(row => row.kind === 'expire')).toMatchObject([
      { lotId: f.lot.id, credits: -3, createdAt: clock.now() },
    ]);
    expect(await other.rows()).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.credits.expired')));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorKind: 'system', occurredAt: clock.now() });
    expect(billingJobs.filter(item => item.id === job.id)).toHaveLength(1);
  });

  it('expires only the remainder, serializes concurrent jobs and keeps returned expired credits unusable', async () => {
    const clock = new TestClock('2028-03-13T04:07:00Z'), f = await fixture(new Date('2028-03-13T04:00:00Z'));
    const attendanceId = uuidv7();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'use', credits: -1,
      lotId: f.lot.id, attendanceId, adjustmentId: null, reason: null });
    const service = createCreditExpiryService({ scope: db.forGym, clock });
    expect((await Promise.all([service.expire(f.gymId), service.expire(f.gymId)])).sort()).toEqual([0, 1]);
    const expired = (await f.rows()).filter(row => row.kind === 'expire');
    expect(expired).toMatchObject([{ credits: -2, lotId: f.lot.id }]);
    await db.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, f.member.id);
      await tx.insert(classCreditEntries).values({ id: uuidv7(), gymId: f.gymId, memberId: f.member.id,
        kind: 'reverse', credits: 1, lotId: f.lot.id, attendanceId, createdAt: clock.now() });
      expect(await usableLots(tx, f.member.id, clock.now())).toHaveLength(0);
    });
    expect(await service.expire(f.gymId)).toBe(0);
    expect(await db.forGym(f.gymId, tx => tx.select().from(classCreditEntries).where(and(
      eq(classCreditEntries.kind, 'expire'), eq(classCreditEntries.lotId, f.lot.id))))).toHaveLength(1);
  });
});

type Entry = typeof classCreditEntries.$inferInsert;
const cutoff = new Date('2028-03-13T04:07:00Z'), expired = new Date('2028-03-13T04:00:00Z');
const live = new Date('2028-06-01T04:00:00Z');

async function ledgerTuplesRead(tx: Transaction) {
  // eslint-disable-next-line database/system-tables -- Read PostgreSQL's statistics view through the measured transaction.
  const [stats] = await tx.execute<{ tuples: number }>(sql`
    select (seq_tup_read + coalesce(idx_tup_fetch, 0))::int as tuples
    from pg_stat_xact_user_tables where schemaname = 'public' and relname = 'class_credit_entries'
  `);
  return stats!.tuples;
}

/** One page of the gym's expiry candidates, and the `class_credit_entries` tuples it read. */
function candidates(gymId: string, cursor?: string) {
  return db.forGym(gymId, async tx => {
    const before = await ledgerTuplesRead(tx);
    const rows = await expiryCandidates(tx, cutoff, cursor);
    return { members: rows.map(row => row.memberId), tuples: (await ledgerTuplesRead(tx)) - before };
  });
}

/** The same page before and after `ANALYZE class_credit_entries`. */
async function candidatesWithAndWithoutAnalyze(gymId: string) {
  const unanalyzed = await candidates(gymId);
  const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, db.name), 1);
  try { await admin.sql`analyze class_credit_entries`; } finally { await admin.close(); }
  return [unanalyzed, await candidates(gymId)];
}

const opening = (gymId: string, memberId: string, credits: number, expiresAt: Date): Entry =>
  ({ id: uuidv7(), gymId, memberId, kind: 'adjust', credits, adjustmentId: uuidv7(), reason: 'Opening', expiresAt });
const use = (lot: Entry, attendanceId = uuidv7()): Entry =>
  ({ id: uuidv7(), gymId: lot.gymId, memberId: lot.memberId, kind: 'use', credits: -1, lotId: lot.id, attendanceId });
const withUses = (lot: Entry, uses: number) => [lot, ...Array.from({ length: uses }, () => use(lot))];

async function insert(gymId: string, entries: Entry[]) {
  for (let i = 0; i < entries.length; i += 1000) {
    await db.forGym(gymId, tx => tx.insert(classCreditEntries).values(entries.slice(i, i + 1000)));
  }
}

async function ledgerGym(members: number) {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  const ids: string[] = [];
  for (let i = 0; i < members; i++) ids.push((await factory('members', gymId)).id);
  return { gymId, ids };
}

describe('daily credit expiry candidates over a long ledger', () => {
  // First, so its page without ANALYZE runs before this file's first ANALYZE. The later
  // tests' pages without ANALYZE plan with the statistics an earlier test's ANALYZE left.
  it('reads only the expired opening\'s own lot beside a live ledger', async () => {
    const { gymId, ids: [member, ...others] } = await ledgerGym(21);
    const entries = [...withUses(opening(gymId, member!, 10, expired), 3),
      ...others.flatMap(memberId => Array.from({ length: 10 }, () => withUses(opening(gymId, memberId, 10, live), 9)).flat())];
    expect(entries).toHaveLength(2_004);
    await insert(gymId, entries);
    for (const page of await candidatesWithAndWithoutAnalyze(gymId)) {
      expect(page.members).toEqual([member]);
      expect(page.tuples).toBeLessThanOrEqual(500);
    }
  }, 120_000);

  it('reads each used-up lot through its own movements', async () => {
    const { gymId, ids } = await ledgerGym(50);
    const entries = ids.flatMap(memberId => Array.from({ length: 20 }, () => withUses(opening(gymId, memberId, 10, expired), 10)).flat());
    expect(entries).toHaveLength(11_000);
    await insert(gymId, entries);
    for (const page of await candidatesWithAndWithoutAnalyze(gymId)) {
      expect(page.members).toEqual([]);
      expect(page.tuples).toBeLessThanOrEqual(12_000);
    }
  }, 120_000);

  it('returns a full page of expired members in member order', async () => {
    const { gymId, ids } = await ledgerGym(100);
    await insert(gymId, ids.flatMap(memberId => withUses(opening(gymId, memberId, 20, expired), 10)));
    const ordered = [...ids].sort();
    for (const page of await candidatesWithAndWithoutAnalyze(gymId)) {
      expect(page.members).toEqual(ordered);
      expect(page.tuples).toBeLessThanOrEqual(3_300);
    }
    expect((await candidates(gymId, ordered[49])).members).toEqual(ordered.slice(50));
  }, 120_000);

  it('returns an opening with credits left and no expire entry, in its own gym only', async () => {
    const { gymId, ids } = await ledgerGym(5);
    const [usedUp, expiredOnce, returned, unmoved, notDue] = ids as [string, string, string, string, string];
    const other = await ledgerGym(1);
    const spent = opening(gymId, usedUp, 2, expired), closed = opening(gymId, expiredOnce, 2, expired);
    const back = opening(gymId, returned, 2, expired), attendanceId = uuidv7();
    await insert(gymId, [spent, use(spent), use(spent), closed,
      { id: uuidv7(), gymId, memberId: expiredOnce, kind: 'expire', credits: -2, lotId: closed.id },
      back, use(back), use(back, attendanceId),
      { id: uuidv7(), gymId, memberId: returned, kind: 'reverse', credits: 1, lotId: back.id, attendanceId },
      opening(gymId, unmoved, 2, expired), opening(gymId, notDue, 2, live)]);
    await insert(other.gymId, [opening(other.gymId, other.ids[0]!, 2, expired)]);
    expect((await candidates(gymId)).members).toEqual([returned, unmoved].sort());
    expect((await candidates(other.gymId)).members).toEqual(other.ids);
  });
});
