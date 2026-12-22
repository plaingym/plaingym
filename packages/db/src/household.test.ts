// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import { auditEvents, credentialRecords } from './schema/index.js';
import { createFactories } from './testing/factories.js';
import { useTestDatabase } from './testing/database.js';
import { HouseholdAccessError, householdQueries, type HouseholdScope } from './household.js';
const database = useTestDatabase();
const factory = createFactories(database);
const gym = uuidv7(), otherGym = uuidv7();
beforeAll(async () => { await factory('gyms', gym); await factory('gyms', otherGym); });
it('scopes every household query and restricts the adult non-payer to their own data', async () => {
  const first = await factory('households', gym), second = await factory('households', gym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const member = await factory('members', gym, { householdId: first.id });
  const child = await factory('members', gym, { householdId: first.id });
  const outsider = await factory('members', gym, { householdId: second.id });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  const ownInvoice = await factory('invoices', gym, { householdId: first.id });
  const otherInvoice = await factory('invoices', gym, { householdId: second.id });
  await factory('invoiceLineItems', gym, { householdId: first.id, invoiceId: ownInvoice.id });
  await factory('invoiceLineItems', gym, { householdId: second.id, invoiceId: otherInvoice.id });
  await factory('paymentMethods', gym, { householdId: first.id });
  await factory('paymentMethods', gym, { householdId: first.id, revokedAt: new Date('2026-01-01Z') });
  await factory('paymentMethods', gym, { householdId: second.id });
  for (const person of [member, child, outsider]) {
    await factory('classBookings', gym, { memberId: person.id });
    await factory('waiverSignatures', gym, { memberId: person.id });
    await factory('attendances', gym, { memberId: person.id });
    await factory('memberRanks', gym, { memberId: person.id });
    await factory('memberships', gym, { memberId: person.id, householdId: person.householdId });
  }
  const page = { limit: 50, offset: 0 };
  /** How many bookings, signatures, attendances, promotions and memberships of this member the scope reaches. */
  const activity = async (queries: Parameters<Parameters<typeof database.forHousehold>[1]>[0], memberId: string) => [
    (await queries.bookingPage({ memberId }, page)).total, (await queries.signaturePage([memberId], page)).total,
    await queries.attendanceCount({ memberId }), (await queries.rankHistory(memberId)).length, (await queries.membershipPage(memberId, page)).total,
  ];
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async (queries) => {
    expect((await queries.members()).map((row) => row.id).sort()).toEqual([member.id, child.id].sort());
    expect(await queries.member(outsider.id)).toEqual([]);
    // List and detail share one projection: emergency contacts for household users, never medical notes.
    const [detail] = await queries.member(child.id);
    expect(detail).toEqual((await queries.members()).find((row) => row.id === child.id));
    expect(detail).toHaveProperty('emergencyContacts');
    expect(detail).not.toHaveProperty('medicalNotes');
    expect(detail).not.toHaveProperty('checkinCodeHash');
    expect((await queries.invoice(ownInvoice.id)).map((row) => row.id)).toEqual([ownInvoice.id]);
    expect(await queries.invoice(otherInvoice.id)).toEqual([]);
    expect(await queries.invoiceLines(otherInvoice.id)).toEqual([]);
    expect(await queries.invoiceLines(ownInvoice.id)).toHaveLength(1);
    expect(await queries.paymentMethods()).toHaveLength(1);
    // Payers edit household details with compare-and-set, so the read carries the revision; PIN hash stays staff-only.
    const [profile] = await queries.household();
    expect(profile).toEqual({ id: first.id, name: first.name, email: null, phone: null, phoneE164: null,
      smsNoticesConsentAt: null, smsNoticesConsentSource: null, address: {}, billingDay: 1, revision: 1 });
    for (const person of [member, child]) expect(await activity(queries, person.id)).toEqual([1, 1, 1, 1, 1]);
    expect(await activity(queries, outsider.id)).toEqual([0, 0, 0, 0, 0]);
    expect(await queries.attendanceCount({})).toBe(2);
    expect(queries).not.toHaveProperty('execute');
    // No whole-history read is left on the API.
    for (const name of ['bookings', 'attendance', 'ranks', 'memberships', 'invoices', 'waivers']) expect(queries).not.toHaveProperty(name);
  });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: adult.id }, async (queries) => {
    expect((await queries.members()).map((row) => row.id)).toEqual([member.id]);
    expect((await queries.members())[0]).toHaveProperty('emergencyContacts');
    expect(await queries.member(child.id)).toEqual([]);
    expect(await activity(queries, member.id)).toEqual([1, 1, 1, 1, 1]);
    for (const person of [child, outsider]) expect(await activity(queries, person.id)).toEqual([0, 0, 0, 0, 0]);
    expect(await queries.attendanceCount({})).toBe(1);
    for (const query of [() => queries.invoice(ownInvoice.id), queries.paymentMethods, queries.household]) await expect(query()).rejects.toThrow('Payer');
  });
  await expect(database.forHousehold({ kind: 'user', gymId: gym, householdId: second.id, userId: payer.id }, async () => undefined)).rejects.toThrow('access denied');
  await expect(database.forHousehold({ kind: 'user', gymId: otherGym, householdId: first.id, userId: payer.id }, async () => undefined)).rejects.toThrow('access denied');
});
it('keeps every bounded read inside the grant, whatever IDs the caller names', async () => {
  const first = await factory('households', gym), second = await factory('households', gym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const member = await factory('members', gym, { householdId: first.id });
  const child = await factory('members', gym, { householdId: first.id });
  const outsider = await factory('members', gym, { householdId: second.id });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  const template = await factory('waiverTemplates', gym);
  const seeded = new Map<string, { booking: string; session: string; signature: string }>();
  for (const person of [member, child, outsider]) {
    const session = await factory('classSessions', gym);
    const booking = await factory('classBookings', gym, { memberId: person.id, sessionId: session.id });
    const signature = await factory('waiverSignatures', gym, { memberId: person.id, templateId: template.id });
    await factory('attendances', gym, { memberId: person.id });
    await factory('memberRanks', gym, { memberId: person.id, notes: 'Coach note' });
    await factory('memberships', gym, { memberId: person.id, householdId: person.householdId });
    seeded.set(person.id, { booking: booking.id, session: session.id, signature: signature.id });
  }
  await factory('invoices', gym, { householdId: first.id, status: 'draft' });
  const issued = await factory('invoices', gym, { householdId: first.id, status: 'open', number: 9001 });
  await factory('invoices', gym, { householdId: second.id, status: 'open', number: 9002 });
  const page = { limit: 50, offset: 0 }, none = { rows: [], total: 0 };
  /** Every bounded read for one member the scope must not reach. */
  async function nothing(queries: Parameters<Parameters<typeof database.forHousehold>[1]>[0], memberId: string) {
    const row = seeded.get(memberId)!;
    expect(await queries.bookingPage({ memberId }, page)).toEqual(none);
    expect(await queries.booking(row.booking, memberId)).toEqual([]);
    expect(await queries.sessionBookings([row.session], [memberId])).toEqual([]);
    expect(await queries.attendancePage({ memberId }, page)).toEqual(none);
    expect(await queries.attendanceCount({ memberId })).toBe(0);
    expect(await queries.attendedPrograms(memberId)).toEqual([]);
    expect(await queries.rankHistory(memberId)).toEqual([]);
    expect(await queries.membershipPage(memberId, page)).toEqual(none);
    expect(await queries.signaturePage([memberId], page)).toEqual(none);
    expect(await queries.signature(row.signature, [memberId])).toEqual([]);
    expect(await queries.signedTemplates([memberId], [template.id])).toEqual([]);
    expect(await queries.latestSignatures([memberId], [template.id])).toEqual([]);
  }
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async (queries) => {
    await nothing(queries, outsider.id);
    const own = seeded.get(child.id)!;
    expect((await queries.bookingPage({ memberId: child.id }, page)).rows.map((row) => row.id)).toEqual([own.booking]);
    expect(await queries.booking(own.booking, child.id)).toEqual([{ id: own.booking }]);
    // Naming one household member can't reach another's booking.
    expect(await queries.booking(own.booking, member.id)).toEqual([]);
    expect((await queries.attendancePage({}, page)).total).toBe(2);
    expect(await queries.attendanceCount({})).toBe(2);
    const [promotion] = await queries.rankHistory(child.id);
    expect(promotion).toBeDefined();
    expect(promotion).toHaveProperty('certificateNumber');
    expect(promotion).not.toHaveProperty('notes');
    expect(promotion).not.toHaveProperty('promotedBy');
    expect((await queries.membershipPage(child.id, page)).rows[0]).not.toHaveProperty('amountCents');
    // Only issued invoices of this household, in the portal's projection.
    const invoices = await queries.invoicePage({}, page);
    expect(invoices.rows.map((row) => row.id)).toEqual([issued.id]);
    expect(invoices.total).toBe(1);
    expect(invoices.rows[0]).not.toHaveProperty('checkoutSessionId');
    const [profile] = await queries.member(child.id);
    expect(profile).toHaveProperty('createdAt', child.createdAt);
  });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: adult.id }, async (queries) => {
    await nothing(queries, child.id);
    await nothing(queries, outsider.id);
    expect((await queries.bookingPage({ memberId: member.id }, page)).total).toBe(1);
    expect((await queries.attendancePage({}, page)).total).toBe(1);
    await expect(queries.invoicePage({}, page)).rejects.toMatchObject({ code: 'payer_access_required' });
  });
});
it('reports each leaderboard photo opt-in, on and off, only for the members of the grant', async () => {
  const first = await factory('households', gym), second = await factory('households', gym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const grown = await factory('members', gym, { householdId: first.id, leaderboardPhoto: true });
  const child = await factory('members', gym, { householdId: first.id });
  const outsider = await factory('members', gym, { householdId: second.id, leaderboardPhoto: true });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: grown.id });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async (queries) => {
    expect(new Map((await queries.members()).map((row) => [row.id, row.leaderboardPhoto])))
      .toEqual(new Map([[grown.id, true], [child.id, false]]));
    expect((await queries.member(grown.id)).map((row) => row.leaderboardPhoto)).toEqual([true]);
    expect((await queries.member(child.id)).map((row) => row.leaderboardPhoto)).toEqual([false]);
    expect(await queries.member(outsider.id)).toEqual([]);
  });
  // An adult's own login reads its own choice and nobody else's, in the household or outside it.
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: adult.id }, async (queries) => {
    expect((await queries.members()).map((row) => [row.id, row.leaderboardPhoto])).toEqual([[grown.id, true]]);
    expect((await queries.member(grown.id)).map((row) => row.leaderboardPhoto)).toEqual([true]);
    for (const person of [child, outsider]) expect(await queries.member(person.id)).toEqual([]);
  });
});
it('gives a login each granted member\'s own lead language, never an erased member\'s, and a signed link none', async () => {
  const first = await factory('households', gym), second = await factory('households', gym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const grown = await factory('members', gym, { householdId: first.id }), child = await factory('members', gym, { householdId: first.id });
  const erased = await factory('members', gym, { householdId: first.id, anonymizedAt: new Date('2026-01-01Z') });
  const outsider = await factory('members', gym, { householdId: second.id });
  for (const [person, language] of [[grown, 'en'], [erased, 'pt-BR'], [outsider, 'pt-BR']] as const)
    await factory('leads', gym, { memberId: person.id, language });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: grown.id });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async (queries) => {
    expect(new Map((await queries.members()).map((row) => [row.id, row.leadLanguage]))).toEqual(new Map([[grown.id, 'en'], [child.id, null], [erased.id, null]]));
    expect((await queries.member(grown.id)).map((row) => row.leadLanguage)).toEqual(['en']);
    expect(await queries.member(outsider.id)).toEqual([]);
  });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: adult.id }, async (queries) => {
    expect((await queries.members()).map((row) => [row.id, row.leadLanguage])).toEqual([[grown.id, 'en']]);
    for (const person of [child, outsider]) expect(await queries.member(person.id)).toEqual([]);
  });
  const link = await factory('signedLinks', gym, { householdId: first.id, purpose: 'onboarding', expiresAt: new Date('2030-01-01Z') });
  await database.forHousehold({ kind: 'signed_link', gymId: gym, linkId: link.id, now: new Date('2026-01-01Z') }, async (queries) => {
    for (const row of await queries.members()) expect(row).not.toHaveProperty('leadLanguage');
  });
});
it('refuses with a typed code at the grant and at each query', async () => {
  const home = await factory('households', gym), payer = await factory('authUser', gym), member = await factory('members', gym, { householdId: home.id });
  const denied = database.forHousehold({ kind: 'user', gymId: gym, householdId: home.id, userId: payer.id }, async () => undefined);
  await expect(denied).rejects.toBeInstanceOf(HouseholdAccessError);
  await expect(denied).rejects.toMatchObject({ code: 'household_access_denied' });
  // The boundary's own checks refuse with the same code, so every mapper answers them as it answers a denial (404).
  for (const scope of [{ kind: 'signed_link', gymId: gym, linkId: uuidv7(), now: new Date(Number.NaN) },
    { kind: 'signed_link', gymId: gym, linkId: uuidv7(), now: '2026-01-01T00:00:00Z' }, { kind: 'staff', gymId: gym }]) {
    const refused = database.forHousehold(scope as unknown as HouseholdScope, async () => undefined);
    await expect(refused).rejects.toBeInstanceOf(HouseholdAccessError);
    await expect(refused).rejects.toMatchObject({ code: 'household_access_denied' });
  }
  const link = await factory('signedLinks', gym, { householdId: home.id, purpose: 'update_card', expiresAt: new Date('2030-01-01Z') });
  await database.forHousehold({ kind: 'signed_link', gymId: gym, linkId: link.id, now: new Date('2026-01-01Z') }, async (queries) => {
    const page = { limit: 10, offset: 0 };
    for (const read of [() => queries.bookingPage({ memberId: member.id }, page), () => queries.booking(link.id, member.id), () => queries.sessionBookings([link.id], [member.id]),
      () => queries.attendancePage({}, page), () => queries.attendanceCount({}), () => queries.rankHistory(member.id), () => queries.membershipPage(member.id, page),
      () => queries.signaturePage([member.id], page), () => queries.signature(link.id, [member.id]), () => queries.signedTemplates([member.id], [link.id]),
      () => queries.latestSignatures([member.id], [link.id]), () => queries.attendedPrograms(member.id)])
      await expect(read()).rejects.toMatchObject({ code: 'household_access_denied' });
    await expect(queries.invoicePage({}, page)).rejects.toMatchObject({ code: 'payer_access_required' });
  });
});
it('reads the newest signature of each member and template pair in one read, ties broken by the larger ID', async () => {
  const home = await factory('households', gym), payer = await factory('authUser', gym);
  await factory('householdUsers', gym, { householdId: home.id, userId: payer.id, scope: 'payer' });
  const m = await factory('members', gym, { householdId: home.id }), n = await factory('members', gym, { householdId: home.id });
  const a = await factory('waiverTemplates', gym), b = await factory('waiverTemplates', gym), c = await factory('waiverTemplates', gym);
  const at = (seconds: number) => new Date(Date.parse('2026-03-01T12:00:00Z') + seconds * 1000);
  await factory('waiverSignatures', gym, { memberId: m.id, templateId: a.id, signedAt: at(0) });
  await factory('waiverSignatures', gym, { memberId: m.id, templateId: a.id, signedAt: at(1) });
  const mA = await factory('waiverSignatures', gym, { memberId: m.id, templateId: a.id, signedAt: at(2) });
  const mB = await factory('waiverSignatures', gym, { memberId: m.id, templateId: b.id, signedAt: at(0) });
  const nA = await factory('waiverSignatures', gym, { memberId: n.id, templateId: a.id, signedAt: at(0) });
  // Two signatures of one pair at the same instant: the larger ID wins, whichever was inserted first.
  const [low, high] = [uuidv7(), uuidv7()].sort();
  await factory('waiverSignatures', gym, { id: high!, memberId: n.id, templateId: c.id, signedAt: at(5) });
  await factory('waiverSignatures', gym, { id: low!, memberId: n.id, templateId: c.id, signedAt: at(5) });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: home.id, userId: payer.id }, async (queries) => {
    const rows = await queries.latestSignatures([m.id, n.id], [a.id, b.id]);
    expect(rows.map((row) => row.id).sort()).toEqual([mA.id, mB.id, nA.id].sort());
    const keys = ['id', 'memberId', 'templateId', 'snapshot', 'snapshotHash', 'signatureImageKey', 'signatureImageHash', 'signedAt'].sort();
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(keys);
    expect((await queries.latestSignatures([n.id], [c.id])).map((row) => row.id)).toEqual([high]);
    expect(await queries.latestSignatures([m.id], [])).toEqual([]);
    expect(await queries.latestSignatures([], [a.id])).toEqual([]);
  });
});
it('reads one granted member\'s visit times in a range, selecting no other column', async () => {
  const first = await factory('households', gym), second = await factory('households', gym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym), foreignPayer = await factory('authUser', otherGym);
  const member = await factory('members', gym, { householdId: first.id });
  const child = await factory('members', gym, { householdId: first.id });
  const outsider = await factory('members', gym, { householdId: second.id });
  const foreignHome = await factory('households', otherGym), foreign = await factory('members', otherGym, { householdId: foreignHome.id });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  await factory('householdUsers', otherGym, { householdId: foreignHome.id, userId: foreignPayer.id, scope: 'payer' });
  const range = { since: new Date('2026-01-01T00:00:00Z'), until: new Date('2026-02-01T00:00:00Z') };
  const inside = new Date('2026-01-10T18:00:00Z');
  for (const occurredAt of [new Date(range.since.getTime() - 1), range.since, inside, range.until])
    await factory('attendances', gym, { memberId: child.id, occurredAt });
  for (const person of [member, outsider]) await factory('attendances', gym, { memberId: person.id, occurredAt: inside });
  await factory('attendances', otherGym, { memberId: foreign.id, occurredAt: inside });
  const scope = { kind: 'user' as const, gymId: gym, householdId: first.id, userId: payer.id };
  const read = async (by: HouseholdScope, memberId: string) =>
    (await database.forHousehold(by, queries => queries.visitTimes(memberId, range))).sort((a, b) => a.getTime() - b.getTime());
  expect(await read(scope, child.id)).toEqual([range.since, inside]);
  expect(await read(scope, member.id)).toEqual([inside]);
  for (const id of [outsider.id, foreign.id, uuidv7()]) expect(await read(scope, id)).toEqual([]);
  // The adult member login reads only its own, and the other gym's household none of this gym's.
  expect(await read({ ...scope, userId: adult.id }, child.id)).toEqual([]);
  expect(await read({ kind: 'user', gymId: otherGym, householdId: foreignHome.id, userId: foreignPayer.id }, child.id)).toEqual([]);
  await expect(read({ ...scope, householdId: second.id }, outsider.id)).rejects.toBeInstanceOf(HouseholdAccessError);
  const link = await factory('signedLinks', gym, { householdId: first.id, purpose: 'onboarding', expiresAt: new Date('2030-01-01Z') });
  await expect(read({ kind: 'signed_link', gymId: gym, linkId: link.id, now: new Date('2026-01-01Z') }, child.id)).rejects.toThrow('access denied');
  // The columns the read selects, seen on the transaction it runs in.
  const selected: string[][] = [];
  await database.forGym(gym, async tx => {
    const recorded = new Proxy(tx, { get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (String(key).startsWith('select')) selected.push(Object.keys((args.at(-1) ?? { everyColumn: true }) as object));
        return (value as (...inner: unknown[]) => unknown).apply(target, args);
      };
    } });
    const queries = await householdQueries(recorded, scope);
    selected.length = 0;
    expect(await queries.visitTimes(child.id, range)).toHaveLength(2);
  });
  expect(selected).toEqual([['occurredAt']]);
});
it('limits successful refund totals to the granted gym, household and invoice, including single-invoice links', async () => {
  const first = await factory('households', gym), second = await factory('households', gym), foreign = await factory('households', otherGym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const member = await factory('members', gym, { householdId: first.id });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  const bills = [];
  for (const home of [first, first, second, foreign]) {
    const bill = await factory('invoices', home.gymId, { householdId: home.id });
    const payment = await factory('payments', home.gymId, { invoiceId: bill.id });
    for (const status of ['succeeded', 'pending', 'failed', 'canceled'])
      await factory('refunds', home.gymId, { paymentId: payment.id, status, amountCents: 250 });
    bills.push(bill);
  }
  const own = bills[0]!, sibling = bills[1]!, other = bills[2]!, crossGym = bills[3]!;
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async queries => {
    expect(await queries.invoiceRefundedAmount(own.id)).toBe(250);
    expect(await queries.invoiceRefundedAmount(sibling.id)).toBe(250);
    for (const id of [other.id, crossGym.id, uuidv7()]) expect(await queries.invoiceRefundedAmount(id)).toBe(0);
  });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: adult.id }, async queries => {
    await expect(queries.invoiceRefundedAmount(own.id)).rejects.toMatchObject({ code: 'payer_access_required' });
  });
  const link = await factory('signedLinks', gym, { householdId: first.id, invoiceId: own.id, purpose: 'pay_invoice', expiresAt: new Date('2030-01-01Z') });
  await database.forHousehold({ kind: 'signed_link', gymId: gym, linkId: link.id, now: new Date('2026-01-01Z') }, async queries => {
    expect(await queries.invoiceRefundedAmount(own.id)).toBe(250);
    for (const id of [sibling.id, other.id, crossGym.id]) expect(await queries.invoiceRefundedAmount(id)).toBe(0);
  });
  const empty = await factory('invoices', gym, { householdId: first.id });
  await database.forHousehold({ kind: 'user', gymId: gym, householdId: first.id, userId: payer.id }, async queries => {
    expect(await queries.invoiceRefundedAmount(empty.id)).toBe(0);
  });
});
it('reads and submits credentials only for the grant\'s members, never a restricted type or another gym\'s', async () => {
  const first = await factory('households', gym), second = await factory('households', gym), foreign = await factory('households', otherGym);
  const payer = await factory('authUser', gym), adult = await factory('authUser', gym);
  const member = await factory('members', gym, { householdId: first.id });
  const child = await factory('members', gym, { householdId: first.id });
  const outsider = await factory('members', gym, { householdId: second.id });
  const stranger = await factory('members', otherGym, { householdId: foreign.id });
  await factory('householdUsers', gym, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gym, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  const open = await factory('credentialTypes', gym, { name: 'Membership card', allowsSelfSubmission: true, allowsProof: true, hasNumber: true });
  const hidden = await factory('credentialTypes', gym, { name: 'Background check', restricted: true });
  const elsewhere = await factory('credentialTypes', otherGym, { name: 'Membership card', allowsSelfSubmission: true });
  for (const person of [member, child, outsider]) {
    await factory('credentialRecords', gym, { typeId: open.id, memberId: person.id, number: 'N-1', provider: 'Body', reference: 'R-1', proofKey: `${gym}/credentials/x/${person.id}` });
    await factory('credentialRecords', gym, { typeId: hidden.id, memberId: person.id });
  }
  await factory('credentialRecords', otherGym, { typeId: elsewhere.id, memberId: stranger.id });
  const user = (userId: string) => ({ kind: 'user' as const, gymId: gym, householdId: first.id, userId });
  await database.forHousehold(user(payer.id), async (queries) => {
    const { types, records } = await queries.credentials('2026-03-01');
    expect(types.map((type) => type.id)).toEqual([open.id]);
    expect(records.map((row) => row.memberId).sort()).toEqual([member.id, child.id].sort());
    // Only whether a file is kept leaves the boundary, never its key, the provider, the reference or who checked it.
    expect(Object.keys(records[0]!).sort()).toEqual(['createdAt', 'expiresOn', 'hasProof', 'id', 'issuedOn', 'memberId', 'number',
      'rejectionReason', 'status', 'typeId', 'verifiedAt']);
    expect(records[0]!.hasProof).toBe(true);
  });
  await database.forHousehold(user(adult.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).records.map((row) => row.memberId)).toEqual([member.id]);
  });
  const submission = (memberId: string, typeId = open.id) => ({ id: uuidv7(), memberId, typeId, number: 'N-2', issuedOn: '2026-01-01',
    expiresOn: '2027-01-01', proofKey: null, now: new Date('2026-03-01Z'), today: '2026-03-01' });
  const seen: boolean[] = [];
  await database.forHousehold(user(payer.id), async (queries) => {
    const row = await queries.submitCredential(submission(child.id), (type, waiting) => { expect(type.id).toBe(open.id); seen.push(waiting); });
    expect(row).toMatchObject({ memberId: child.id, status: 'pending', hasProof: false, number: 'N-2' });
    await queries.submitCredential(submission(child.id), (_type, waiting) => { seen.push(waiting); });
    for (const target of [outsider.id, stranger.id]) await expect(queries.submitCredential(submission(target), () => undefined)).rejects.toThrow('access denied');
    for (const typeId of [hidden.id, elsewhere.id]) await expect(queries.submitCredential(submission(child.id, typeId), () => undefined)).rejects.toThrow('access denied');
  });
  expect(seen).toEqual([false, true]);
  await database.forHousehold(user(adult.id), async (queries) => {
    await expect(queries.submitCredential(submission(child.id), () => undefined)).rejects.toThrow('access denied');
    // The check refuses inside the transaction, so nothing is written.
    await expect(queries.submitCredential(submission(member.id), () => { throw new Error('refused'); })).rejects.toThrow('refused');
  });
  const stored = await database.forGym(gym, (tx) => tx.select().from(credentialRecords).where(eq(credentialRecords.status, 'pending')));
  expect(stored.map((row) => [row.memberId, row.submittedBy])).toEqual([[child.id, payer.id], [child.id, payer.id]]);
  const audits = await database.forGym(gym, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'credential.record.submitted')));
  expect(audits).toHaveLength(2);
  expect(JSON.stringify(audits.map((row) => row.after))).not.toContain('N-2');
  const link = await factory('signedLinks', gym, { householdId: first.id, memberId: child.id, purpose: 'sign_waiver', expiresAt: new Date('2030-01-01Z') });
  await database.forHousehold({ kind: 'signed_link', gymId: gym, linkId: link.id, now: new Date('2026-01-01Z') }, async (queries) => {
    await expect(queries.submitCredential(submission(child.id), () => undefined)).rejects.toThrow('access denied');
  });
});
it('counts a submission waiting on a staff profile linked to the member, only for the grant\'s members and the gym\'s own', async () => {
  const here = uuidv7(), there = uuidv7();
  await factory('gyms', here); await factory('gyms', there);
  const first = await factory('households', here), second = await factory('households', here), foreign = await factory('households', there);
  const payer = await factory('authUser', here), adult = await factory('authUser', here), otherPayer = await factory('authUser', here);
  const member = await factory('members', here, { householdId: first.id }), child = await factory('members', here, { householdId: first.id });
  const outsider = await factory('members', here, { householdId: second.id }), stranger = await factory('members', there, { householdId: foreign.id });
  await factory('householdUsers', here, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', here, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  await factory('householdUsers', here, { householdId: second.id, userId: otherPayer.id, scope: 'payer' });
  const type = await factory('credentialTypes', here, { name: 'Coaching licence', holders: 'both', allowsSelfSubmission: true });
  const foreignType = await factory('credentialTypes', there, { name: 'Coaching licence', holders: 'both', allowsSelfSubmission: true });
  // The member's linked staff profile and the outsider's each hold a waiting submission; so does the other gym's member's.
  const profileOf = async (gymId: string, memberId: string) => factory('staffProfiles', gymId, { userId: (await factory('authUser', gymId)).id, memberId });
  for (const [gymId, typeId, memberId] of [[here, type.id, member.id], [here, type.id, outsider.id], [there, foreignType.id, stranger.id]] as const) {
    const profile = await profileOf(gymId, memberId);
    await factory('credentialRecords', gymId, { typeId, staffProfileId: profile.id, status: 'pending' });
  }
  const user = (userId: string, householdId = first.id) => ({ kind: 'user' as const, gymId: here, householdId, userId });
  const submission = (memberId: string) => ({ id: uuidv7(), memberId, typeId: type.id, number: null, issuedOn: null, expiresOn: null,
    proofKey: null, now: new Date('2026-03-01Z'), today: '2026-03-01' });
  await database.forHousehold(user(payer.id), async (queries) => {
    expect(await queries.credentialWaiting(member.id, type.id)).toBe(true);
    expect(await queries.credentialWaiting(child.id, type.id)).toBe(false);
    // Another household's member, and another gym's, are outside the grant: nothing is said about them.
    expect(await queries.credentialWaiting(outsider.id, type.id)).toBe(false);
    expect(await queries.credentialWaiting(stranger.id, foreignType.id)).toBe(false);
    const seen: boolean[] = [];
    await expect(queries.submitCredential(submission(member.id), (_type, waiting) => { seen.push(waiting); if (waiting) throw new Error('waiting'); }))
      .rejects.toThrow('waiting');
    expect(seen).toEqual([true]);
  });
  await database.forHousehold(user(adult.id), async (queries) => {
    expect(await queries.credentialWaiting(member.id, type.id)).toBe(true);
    expect(await queries.credentialWaiting(child.id, type.id)).toBe(false);
  });
  await database.forHousehold(user(otherPayer.id, second.id), async (queries) => {
    expect(await queries.credentialWaiting(outsider.id, type.id)).toBe(true);
    expect(await queries.credentialWaiting(member.id, type.id)).toBe(false);
  });
  // A revoked record on the profile no longer waits.
  await database.forGym(here, (tx) => tx.update(credentialRecords).set({ status: 'revoked' }).where(eq(credentialRecords.typeId, type.id)));
  await database.forHousehold(user(payer.id), async (queries) => {
    expect(await queries.credentialWaiting(member.id, type.id)).toBe(false);
    expect((await queries.credentials('2026-03-01')).linkedWaiting).toEqual([]);
  });
});
it('lists waiting linked-profile pairs in credentials() only for the grant\'s members, non-restricted types and the gym\'s own', async () => {
  const here = uuidv7(), there = uuidv7();
  await factory('gyms', here); await factory('gyms', there);
  const first = await factory('households', here), second = await factory('households', here), foreign = await factory('households', there);
  const payer = await factory('authUser', here), adult = await factory('authUser', here), otherPayer = await factory('authUser', here);
  const foreignPayer = await factory('authUser', there);
  const member = await factory('members', here, { householdId: first.id }), secondMember = await factory('members', here, { householdId: first.id });
  const outsider = await factory('members', here, { householdId: second.id }), stranger = await factory('members', there, { householdId: foreign.id });
  await factory('householdUsers', here, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', here, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  await factory('householdUsers', here, { householdId: second.id, userId: otherPayer.id, scope: 'payer' });
  await factory('householdUsers', there, { householdId: foreign.id, userId: foreignPayer.id, scope: 'payer' });
  const open = await factory('credentialTypes', here, { name: 'Coaching licence', holders: 'both', allowsSelfSubmission: true });
  const hidden = await factory('credentialTypes', here, { name: 'Background check', holders: 'both', restricted: true });
  const foreignType = await factory('credentialTypes', there, { name: 'Coaching licence', holders: 'both', allowsSelfSubmission: true });
  const profileOf = async (gymId: string, memberId: string | null) =>
    factory('staffProfiles', gymId, { userId: (await factory('authUser', gymId)).id, memberId });
  // Two profiles linked to `member` both wait on `open` (deduplicated to one pair), plus a restricted pending and a current record.
  const memberProfileA = await profileOf(here, member.id), memberProfileB = await profileOf(here, member.id);
  const secondProfile = await profileOf(here, secondMember.id), unlinked = await profileOf(here, null);
  const outsiderProfile = await profileOf(here, outsider.id), strangerProfile = await profileOf(there, stranger.id);
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: memberProfileA.id, status: 'pending', number: 'STF-1',
    expiresOn: '2028-01-01', proofKey: `${here}/credentials/staff/a` });
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: memberProfileB.id, status: 'pending' });
  await factory('credentialRecords', here, { typeId: hidden.id, staffProfileId: memberProfileA.id, status: 'pending' });
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: secondProfile.id, status: 'pending' });
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: secondProfile.id, status: 'current' });
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: unlinked.id, status: 'pending' });
  await factory('credentialRecords', here, { typeId: open.id, staffProfileId: outsiderProfile.id, status: 'pending' });
  await factory('credentialRecords', there, { typeId: foreignType.id, staffProfileId: strangerProfile.id, status: 'pending' });
  const user = (gymId: string, householdId: string, userId: string) => ({ kind: 'user' as const, gymId, householdId, userId });
  await database.forHousehold(user(here, first.id, payer.id), async (queries) => {
    const { linkedWaiting } = await queries.credentials('2026-03-01');
    expect(linkedWaiting).toEqual([{ memberId: member.id, typeId: open.id }, { memberId: secondMember.id, typeId: open.id }]
      .sort((a, b) => (a.memberId < b.memberId ? -1 : 1)));
    // Only the member and type IDs leave the household boundary: never profile IDs, record fields, dates or files.
    for (const row of linkedWaiting) expect(Object.keys(row).sort()).toEqual(['memberId', 'typeId']);
  });
  // An adult member sees only their own linked waiting pair, never another member in the same household.
  await database.forHousehold(user(here, first.id, adult.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedWaiting).toEqual([{ memberId: member.id, typeId: open.id }]);
  });
  // Another household sees only its own; another gym sees only its own.
  await database.forHousehold(user(here, second.id, otherPayer.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedWaiting).toEqual([{ memberId: outsider.id, typeId: open.id }]);
  });
  await database.forHousehold(user(there, foreign.id, foreignPayer.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedWaiting).toEqual([{ memberId: stranger.id, typeId: foreignType.id }]);
  });
});
it('says only yes for a type a linked staff profile holds today, never a record, and never across households or gyms', async () => {
  const here = uuidv7(), there = uuidv7();
  await factory('gyms', here); await factory('gyms', there);
  const first = await factory('households', here), second = await factory('households', here), foreign = await factory('households', there);
  const payer = await factory('authUser', here), adult = await factory('authUser', here), otherPayer = await factory('authUser', here);
  const foreignPayer = await factory('authUser', there);
  const member = await factory('members', here, { householdId: first.id }), sibling = await factory('members', here, { householdId: first.id });
  const outsider = await factory('members', here, { householdId: second.id }), stranger = await factory('members', there, { householdId: foreign.id });
  await factory('householdUsers', here, { householdId: first.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', here, { householdId: first.id, userId: adult.id, scope: 'member', memberId: member.id });
  await factory('householdUsers', here, { householdId: second.id, userId: otherPayer.id, scope: 'payer' });
  await factory('householdUsers', there, { householdId: foreign.id, userId: foreignPayer.id, scope: 'payer' });
  const held = await factory('credentialTypes', here, { name: 'Licence', holders: 'both', allowsSelfSubmission: true });
  const lapsed = await factory('credentialTypes', here, { name: 'First aid', holders: 'both', allowsSelfSubmission: true });
  const open = await factory('credentialTypes', here, { name: 'Insurance', holders: 'both', allowsSelfSubmission: true });
  const evergreen = await factory('credentialTypes', here, { name: 'Safeguarding', holders: 'both', expires: false });
  const hidden = await factory('credentialTypes', here, { name: 'Background check', holders: 'both', restricted: true });
  // The expiring window is the longest reminder day, else 30 days: a record of 'soon' is inside it, one of 'narrow' (7 days) is not,
  // and 'mixed' holds one record inside it and one outside.
  const soon = await factory('credentialTypes', here, { name: 'CPR', holders: 'both' });
  const mixed = await factory('credentialTypes', here, { name: 'Manual handling', holders: 'both' });
  const narrow = await factory('credentialTypes', here, { name: 'Fire marshal', holders: 'both', reminderDays: [7] });
  const foreignType = await factory('credentialTypes', there, { name: 'Licence', holders: 'both', allowsSelfSubmission: true });
  const profileOf = async (gymId: string, memberId: string | null) =>
    factory('staffProfiles', gymId, { userId: (await factory('authUser', gymId)).id, memberId });
  const memberProfile = await profileOf(here, member.id), unlinked = await profileOf(here, null);
  const outsiderProfile = await profileOf(here, outsider.id), strangerProfile = await profileOf(there, stranger.id);
  const record = (gymId: string, profileId: string, typeId: string, fields: Record<string, unknown>) =>
    factory('credentialRecords', gymId, { typeId, staffProfileId: profileId, status: 'current', ...fields });
  await record(here, memberProfile.id, held.id, { expiresOn: '2027-01-01', number: 'STF-9', proofKey: `${here}/credentials/staff/h` });
  await record(here, memberProfile.id, lapsed.id, { expiresOn: '2026-01-01' });
  await record(here, memberProfile.id, open.id, { status: 'pending' });
  await record(here, memberProfile.id, evergreen.id, { expiresOn: '2020-01-01' });
  await record(here, memberProfile.id, hidden.id, { expiresOn: '2027-01-01' });
  await record(here, memberProfile.id, soon.id, { expiresOn: '2026-03-10' });
  await record(here, memberProfile.id, mixed.id, { expiresOn: '2026-03-10' });
  await record(here, memberProfile.id, mixed.id, { expiresOn: '2027-01-01' });
  await record(here, memberProfile.id, narrow.id, { expiresOn: '2026-03-20' });
  await record(here, unlinked.id, open.id, { expiresOn: '2027-01-01' });
  await record(here, outsiderProfile.id, held.id, { expiresOn: '2027-01-01' });
  await record(there, strangerProfile.id, foreignType.id, { expiresOn: '2027-01-01' });
  const user = (gymId: string, householdId: string, userId: string) => ({ kind: 'user' as const, gymId, householdId, userId });
  await database.forHousehold(user(here, first.id, payer.id), async (queries) => {
    // Held and approved, or one that doesn't expire: a yes, and whether every such record is expiring. Lapsed, waiting,
    // restricted and unlinked ones: no. Only IDs and that second yes or no leave.
    const { linkedHeld } = await queries.credentials('2026-03-01');
    const pair = (typeId: string, expiring: boolean) => ({ memberId: member.id, typeId, expiring });
    expect(linkedHeld).toEqual([pair(held.id, false), pair(evergreen.id, false), pair(soon.id, true), pair(mixed.id, false), pair(narrow.id, false)]
      .sort((a, b) => (a.typeId < b.typeId ? -1 : 1)));
    for (const row of linkedHeld) expect(Object.keys(row).sort()).toEqual(['expiring', 'memberId', 'typeId']);
    expect(await queries.credentialHeldOnProfile(member.id, held.id, '2026-03-01')).toBe('current');
    expect(await queries.credentialHeldOnProfile(member.id, soon.id, '2026-03-01')).toBe('expiring');
    expect(await queries.credentialHeldOnProfile(member.id, mixed.id, '2026-03-01')).toBe('current');
    expect(await queries.credentialHeldOnProfile(member.id, narrow.id, '2026-03-01')).toBe('current');
    expect(await queries.credentialHeldOnProfile(member.id, narrow.id, '2026-03-15')).toBe('expiring');
    expect(await queries.credentialHeldOnProfile(member.id, soon.id, '2026-03-11')).toBeNull();
    expect(await queries.credentialHeldOnProfile(member.id, held.id, '2027-01-02')).toBeNull();
    for (const typeId of [lapsed.id, open.id, hidden.id, foreignType.id]) expect(await queries.credentialHeldOnProfile(member.id, typeId, '2026-03-01')).toBeNull();
    for (const target of [sibling.id, outsider.id, stranger.id]) expect(await queries.credentialHeldOnProfile(target, held.id, '2026-03-01')).toBeNull();
    expect((await queries.credentialTypes()).map((type) => type.id).sort()).toEqual([held.id, lapsed.id, open.id, evergreen.id, soon.id, mixed.id, narrow.id].sort());
    // The submission's check learns the same yes inside the inserting transaction.
    const seen: boolean[] = [];
    const input = { id: uuidv7(), memberId: member.id, typeId: held.id, number: null, issuedOn: null, expiresOn: null, proofKey: null,
      now: new Date('2026-03-01Z'), today: '2026-03-01' };
    await expect(queries.submitCredential(input, (_type, _waiting, heldElsewhere) => { seen.push(heldElsewhere); throw new Error('held'); })).rejects.toThrow('held');
    // An expiring hold doesn't block a renewal, so the check hears no.
    await expect(queries.submitCredential({ ...input, typeId: soon.id }, (_type, _waiting, heldElsewhere) => { seen.push(heldElsewhere); throw new Error('held'); })).rejects.toThrow('held');
    expect(seen).toEqual([true, false]);
  });
  // An adult member sees only their own pairs; another household and another gym see only theirs.
  await database.forHousehold(user(here, first.id, adult.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedHeld.map((row) => row.memberId)).toEqual(Array(5).fill(member.id));
  });
  await database.forHousehold(user(here, second.id, otherPayer.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedHeld).toEqual([{ memberId: outsider.id, typeId: held.id, expiring: false }]);
    expect(await queries.credentialHeldOnProfile(member.id, held.id, '2026-03-01')).toBeNull();
  });
  await database.forHousehold(user(there, foreign.id, foreignPayer.id), async (queries) => {
    expect((await queries.credentials('2026-03-01')).linkedHeld).toEqual([{ memberId: stranger.id, typeId: foreignType.id, expiring: false }]);
    expect(await queries.credentialHeldOnProfile(member.id, held.id, '2026-03-01')).toBeNull();
  });
});
it('says whether the gym keeps credentials for members from its types alone, never another gym\'s', async () => {
  const here = uuidv7(), there = uuidv7();
  await factory('gyms', here); await factory('gyms', there);
  const household = await factory('households', here), payer = await factory('authUser', here);
  await factory('members', here, { householdId: household.id });
  await factory('householdUsers', here, { householdId: household.id, userId: payer.id, scope: 'payer' });
  const scope = { kind: 'user' as const, gymId: here, householdId: household.id, userId: payer.id };
  const kept = () => database.forHousehold(scope, (queries) => queries.keepsMemberCredentials());
  await factory('credentialTypes', there, { holders: 'members' });
  expect(await kept()).toBe(false);
  for (const values of [{ holders: 'staff' }, { holders: 'members', restricted: true }, { holders: 'both', archivedAt: new Date('2026-01-01Z') }]) {
    await factory('credentialTypes', here, values);
    expect(await kept()).toBe(false);
  }
  await factory('credentialTypes', here, { holders: 'both' });
  expect(await kept()).toBe(true);
});
