// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- PostgreSQL lock probes make the continued-sale race deterministic.
import { eq, inArray, sql } from 'drizzle-orm';
import { auditEvents, invoiceLineItems, invoices, members, privateLessonPackSales, privateLessonPacks, privateLessonTypes, taxRates,
  uuidv7 } from '@plaingym/db';
// Test-only app-role pool, so the racing sales don't queue behind the lock holder for the test pool's two connections.
// eslint-disable-next-line no-restricted-imports, database/system-tables
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { packsFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackSalesService, unpaidPortalSales } from './packs.sales.js';

const database = useTestDatabase();
const rows = (gymId: string) => database.forGym(gymId, async tx => ({ invoices: await tx.select().from(invoices),
  sales: await tx.select().from(privateLessonPackSales), lines: await tx.select().from(invoiceLineItems), audits: await tx.select().from(auditEvents) }));

describe('private lesson pack sale', () => {
  it('issues an open one-off invoice with the pack\'s taxes and keeps the sale\'s terms, granting nothing yet', async () => {
    const f = await packsFixture(database, { taxMillionths: 50_000, expiryDays: 60 });
    const invoice = await f.sell({ dueOn: '2027-03-08' });
    expect(invoice).toMatchObject({ householdId: f.home.id, kind: 'one_off', status: 'open', amountCents: 36750, currency: 'USD', dueOn: '2027-03-08' });
    const stored = await rows(f.gymId);
    expect(stored.sales).toMatchObject([{ invoiceId: invoice.id, householdId: f.home.id, memberId: f.member.id, packId: f.pack.id,
      lessonTypeId: f.type.id, lessons: 5, expiryDays: 60, requestId: null }]);
    expect(stored.lines).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'charge', description: f.pack.name, amountCents: 35000 }),
      expect.objectContaining({ kind: 'tax', amountCents: 1750, taxRateId: f.tax!.id })]));
    expect(stored.audits.map(row => row.action).sort()).toEqual(['billing.invoice.issued', 'privates.pack.sold']);
    for (const row of stored.audits) expect(row).toMatchObject({ actorUserId: f.user.id, occurredAt: f.clock.now() });
    expect(await f.ledger()).toEqual([]);
    // Editing the pack later changes no sale already made.
    await database.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ lessons: 10, expiryDays: null }).where(eq(privateLessonPacks.id, f.pack.id)));
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', credits: 5, lessonTypeId: f.type.id }]);
  });

  it('refuses an archived pack or lesson type, an erased member and a foreign currency without issuing anything', async () => {
    const f = await packsFixture(database);
    await database.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ active: false }).where(eq(privateLessonPacks.id, f.pack.id)));
    await expect(f.sell()).rejects.toMatchObject({ code: 'conflict', details: { reason: ['pack_inactive'] } });
    await database.forGym(f.gymId, async tx => {
      await tx.update(privateLessonPacks).set({ active: true }).where(eq(privateLessonPacks.id, f.pack.id));
      await tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, f.type.id));
    });
    await expect(f.sell()).rejects.toMatchObject({ code: 'conflict', details: { reason: ['lesson_type_inactive'] } });
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: true }).where(eq(privateLessonTypes.id, f.type.id)));
    const accessor = createGymSettingsAccessor({ scope: database.forGym });
    const foreign = createPrivatePackSalesService({ ...f.base, settings: { ...accessor, get: async gymId => ({ ...await accessor.get(gymId), currency: 'CAD' }) } });
    await expect(foreign.sell(f.context, f.pack.id, { memberId: f.member.id, dueOn: '2027-03-01' }))
      .rejects.toMatchObject({ details: { reason: ['currency_mismatch'] } });
    const tax = await f.factory('taxRates', f.gymId);
    await f.factory('privateLessonPackTaxRates', f.gymId, { packId: f.pack.id, taxRateId: tax.id });
    await database.forGym(f.gymId, tx => tx.update(taxRates).set({ active: false }).where(eq(taxRates.id, tax.id)));
    await expect(f.sell()).rejects.toMatchObject({ details: { reason: ['tax_rate_inactive'] } });
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await expect(f.sell()).rejects.toMatchObject({ code: 'not_found' });
    const stored = await rows(f.gymId);
    expect([stored.invoices, stored.sales]).toEqual([[], []]);
  });

  it('settles a zero-total pack at once and grants its lessons once', async () => {
    const f = await packsFixture(database, { amountCents: 0 });
    const invoice = await f.sell();
    expect(invoice).toMatchObject({ amountCents: 0, status: 'paid', paidAt: f.clock.now().toISOString() });
    await f.run('activate_memberships');
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', credits: 5 }]);
    expect(await f.audits('privates.credits.granted')).toHaveLength(1);
  });

  it('finds the first sale of a repeated request, also two sent at once, and refuses its ID for another sale', async () => {
    const f = await packsFixture(database), requestId = uuidv7(), input = { memberId: f.member.id, dueOn: '2027-03-01' };
    const [first, second] = await Promise.all([f.sales.sell(f.context, f.pack.id, input, { requestId }),
      f.sales.sell(f.context, f.pack.id, input, { requestId })]);
    expect(second.id).toBe(first.id);
    expect((await f.sales.sell(f.context, f.pack.id, input, { requestId })).id).toBe(first.id);
    const other = await f.factory('members', f.gymId, { householdId: f.home.id });
    await expect(f.sales.sell(f.context, f.pack.id, { ...input, memberId: other.id }, { requestId }))
      .rejects.toMatchObject({ details: { reason: ['request_id_reused'] } });
    const stored = await rows(f.gymId);
    expect(stored.sales).toMatchObject([{ requestId, invoiceId: first.id }]);
    expect(stored.invoices).toHaveLength(1);
    // A staff sale with a request ID continues nothing, so it records no continuing request.
    expect(stored.audits.filter(row => row.action === 'privates.pack.continued')).toEqual([]);
  });

  it('finds the household\'s unpaid portal sale with its ID, and records a continuing request on it once', async () => {
    const f = await packsFixture(database), input = { memberId: f.member.id, dueOn: '2027-03-01' };
    const portal = { householdId: f.home.id, continueUnpaid: true };
    const first = await f.sales.sell(f.context, f.pack.id, input, { ...portal, requestId: uuidv7() });
    const [sale] = (await rows(f.gymId)).sales;
    const unpaid = await database.forGym(f.gymId, tx => unpaidPortalSales(tx, { householdId: f.home.id, memberId: f.member.id, packIds: [f.pack.id] }));
    expect(unpaid.get(f.pack.id)).toMatchObject({ saleId: sale!.id, invoice: { id: first.id }, pendingAttempt: false });
    const requestId = uuidv7();
    for (let n = 0; n < 2; n++) expect((await f.sales.sell(f.context, f.pack.id, input, { ...portal, requestId })).id).toBe(first.id);
    expect((await rows(f.gymId)).audits.filter(row => row.action === 'privates.pack.continued'))
      .toMatchObject([{ targetId: sale!.id, after: { requestId, invoiceId: first.id } }]);
  });

  it('decides a household\'s continued sale with the member locked, so two at once leave one unpaid sale', async () => {
    /** Two household sales of the pack to the member, started while a test transaction holds the member `FOR UPDATE`. */
    async function race(f: Awaited<ReturnType<typeof packsFixture>>, continueUnpaid: boolean | undefined) {
      const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const holder = database.forGym(f.gymId, async tx => {
        await tx.select().from(members).where(eq(members.id, f.member.id)).for('update');
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      // The test pool has two connections, one holding the lock: the sales get a pool of their own.
      const connection = openConnection(database.appUrl, 4), sales = createPrivatePackSalesService({ ...f.base, scope: scopedDatabase(connection.db).forGym });
      const input = { memberId: f.member.id, dueOn: '2027-03-01' };
      const sell = () => sales.sell(f.context, f.pack.id, input,
        { requestId: uuidv7(), householdId: f.home.id, ...(continueUnpaid === undefined ? {} : { continueUnpaid }) });
      const sells = Promise.all([sell(), sell()]);
      try {
        await expect.poll(async () => {
          // The second sale queues behind the first, so count every session of this database waiting on a lock.
          // eslint-disable-next-line database/system-tables -- The gym connections are busy; inspect their waits from the system pool.
          const blocked = await database.system.db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
          return blocked[0]!.count;
        }, { timeout: 10_000, interval: 10 }).toBe(2);
      } finally {
        release.resolve();
        await holder;
        await sells.catch(() => undefined).finally(() => connection.close());
      }
      return sells;
    }
    const f = await packsFixture(database);
    const [first, second] = await race(f, true);
    expect(second.id).toBe(first.id);
    expect((await rows(f.gymId)).sales).toMatchObject([{ invoiceId: first.id }]);
    // Without the option each sale is its own.
    const g = await packsFixture(database), separate = await race(g, undefined);
    expect(separate[1].id).not.toBe(separate[0].id);
    expect((await rows(g.gymId)).sales).toHaveLength(2);
  });

  it('rechecks a continuing request ID under the member lock, so a send waiting there never records it twice', async () => {
    const f = await packsFixture(database), input = { memberId: f.member.id, dueOn: '2027-03-01' };
    const portal = { householdId: f.home.id, continueUnpaid: true };
    const first = await f.sales.sell(f.context, f.pack.id, input, { ...portal, requestId: uuidv7() });
    const other = await f.factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, amountCents: 60000, lessons: 10 });
    const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const holder = database.forGym(f.gymId, async tx => {
      await tx.select().from(members).where(eq(members.id, f.member.id)).for('update');
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const connection = openConnection(database.appUrl, 4), sales = createPrivatePackSalesService({ ...f.base, scope: scopedDatabase(connection.db).forGym });
    // One request ID sent at once to continue the pack's unpaid sale and to buy another pack: both pass the first lookup.
    const requestId = uuidv7();
    const sells = Promise.allSettled([f.pack.id, other.id].map(packId => sales.sell(f.context, packId, input, { ...portal, requestId })));
    try {
      await expect.poll(async () => {
        // eslint-disable-next-line database/system-tables -- The gym connections are busy; inspect their waits from the system pool.
        const blocked = await database.system.db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`);
        return blocked[0]!.count;
      }, { timeout: 10_000, interval: 10 }).toBe(2);
    } finally {
      release.resolve();
      await holder;
    }
    const settled = await sells.finally(() => connection.close());
    // Whichever went first keeps the request ID; the other finds it and is refused, recording nothing.
    expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason))
      .toMatchObject([{ details: { reason: ['request_id_reused'] } }]);
    const stored = await rows(f.gymId);
    const records = stored.sales.filter(row => row.requestId === requestId).length
      + stored.audits.filter(row => row.action === 'privates.pack.continued' && (row.after as { requestId: string }).requestId === requestId).length;
    expect(records).toBe(1);
    expect(stored.invoices.filter(row => row.id === first.id)).toHaveLength(1);
  });

  it.each(['an unpaid sale', 'no sale'])('records one request ID sent at once for two members of a household whose second member has %s',
    async secondHas => {
      const f = await packsFixture(database);
      const second = await f.factory('members', f.gymId, { householdId: f.home.id });
      const portal = { householdId: f.home.id, continueUnpaid: true };
      await f.sales.sell(f.context, f.pack.id, { memberId: f.member.id, dueOn: '2027-03-01' }, { ...portal, requestId: uuidv7() });
      if (secondHas === 'an unpaid sale') {
        await f.sales.sell(f.context, f.pack.id, { memberId: second.id, dueOn: '2027-03-01' }, { ...portal, requestId: uuidv7() });
      }
      const invoicesBefore = (await rows(f.gymId)).invoices.length;
      const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const holder = database.forGym(f.gymId, async tx => {
        await tx.select().from(members).where(inArray(members.id, [f.member.id, second.id])).for('update');
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const connection = openConnection(database.appUrl, 4), sales = createPrivatePackSalesService({ ...f.base, scope: scopedDatabase(connection.db).forGym });
      // One request ID sent at once for each member: each would wait on its own member row, so only the request's lock orders them.
      const requestId = uuidv7(), memberIds = [f.member.id, second.id];
      const sells = Promise.allSettled(memberIds.map(memberId => sales.sell(f.context, f.pack.id, { memberId, dueOn: '2027-03-01' },
        { ...portal, requestId })));
      try {
        await expect.poll(async () => {
          // eslint-disable-next-line database/system-tables -- The gym connections are busy; inspect their waits from the system pool.
          const blocked = await database.system.db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
          return blocked[0]!.count;
        }, { timeout: 10_000, interval: 10 }).toBe(2);
      } finally {
        release.resolve();
        await holder;
      }
      const settled = await sells.finally(() => connection.close());
      // Whichever went first keeps the request ID; the other finds it on the first's sale and is refused, recording nothing.
      const won = settled.findIndex(result => result.status === 'fulfilled');
      expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter(result => result.status === 'rejected').map(result => (result as PromiseRejectedResult).reason))
        .toMatchObject([{ details: { reason: ['request_id_reused'] } }]);
      const records = async () => {
        const stored = await rows(f.gymId);
        return { invoices: stored.invoices.length, ids: stored.sales.filter(row => row.requestId === requestId).length
          + stored.audits.filter(row => row.action === 'privates.pack.continued' && (row.after as { requestId: string }).requestId === requestId).length };
      };
      const after = await records();
      expect(after.ids).toBe(1);
      if (secondHas === 'an unpaid sale') expect(after.invoices).toBe(invoicesBefore);
      // Otherwise the first member continues its unpaid sale, and only the second member's sale issues an invoice.
      else expect(after.invoices).toBe(invoicesBefore + (won === 1 ? 1 : 0));
      // A retry of the send that went through answers its invoice and records nothing more.
      const invoice = (settled[won] as PromiseFulfilledResult<Awaited<ReturnType<typeof sales.sell>>>).value;
      const retry = await f.sales.sell(f.context, f.pack.id, { memberId: memberIds[won]!, dueOn: '2027-03-01' }, { ...portal, requestId });
      expect(retry.id).toBe(invoice.id);
      expect(await records()).toEqual(after);
    });
});
