// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, invoiceLineItems, invoices, members, privateLessonPackSales, privateLessonPacks, privateLessonTypes, taxRates,
  uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { packsFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackSalesService } from './packs.sales.js';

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
  });
});
