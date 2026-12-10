// SPDX-License-Identifier: AGPL-3.0-only
import { eq, getTableColumns } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openConnection, type Connection } from './client.js';
import { uuidv7 } from './id.js';
import {
  privateBookings, privateCreditEntries, privateInstructors, privateLessonPackSales, privateLessonTypes,
} from './schema/index.js';
import { applySecurity } from './security/apply.js';
import { assertCatalog } from './security/catalog.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

const db = useTestDatabase(), factory = createFactories(db), gymA = uuidv7(), gymB = uuidv7();
const rejected = (code: string) => ({ cause: { code } });
let maintenance: Connection;
beforeAll(async () => { maintenance = openConnection(db.maintenanceUrl, 1); await factory('gyms', gymA); await factory('gyms', gymB); });
afterAll(async () => { await maintenance.close(); });

describe('private lesson storage', () => {
  it('declares forced RLS on every new table and keeps the private ledger append-only, but for blanking a reason', async () => {
    await applySecurity(maintenance.sql);
    expect(await assertCatalog(db.app.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
    const lot = await factory('privateCreditEntries', gymA);
    const entry = await factory('privateCreditEntries', gymA, { memberId: lot.memberId, lessonTypeId: lot.lessonTypeId, lotId: lot.id, saleId: null,
      kind: 'remove', credits: -1, reason: 'Entered twice' });
    expect(await db.forGym(gymB, tx => tx.update(privateCreditEntries).set({ reason: '' }).where(eq(privateCreditEntries.id, entry.id)).returning())).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.update(privateCreditEntries).set({ reason: '' }).where(eq(privateCreditEntries.id, entry.id)).returning()))
      .toEqual([{ ...entry, reason: '' }]);
    for (const key of Object.keys(getTableColumns(privateCreditEntries)) as (keyof typeof entry)[]) {
      if (key === 'reason') continue;
      await expect(db.forGym(gymA, tx => tx.update(privateCreditEntries).set({ [key]: entry[key] })
        .where(eq(privateCreditEntries.id, entry.id)))).rejects.toMatchObject(rejected('42501'));
    }
    await expect(db.forGym(gymA, tx => tx.delete(privateCreditEntries).where(eq(privateCreditEntries.id, entry.id))))
      .rejects.toMatchObject(rejected('42501'));
  });

  it('defaults every private lesson setting and refuses values outside their ranges', async () => {
    const [gym] = await maintenance.sql`select private_lessons_enabled, private_booking_audience, private_payment_mode,
      private_waivers_required, private_late_cancel_keeps, private_booking_window_days, private_min_notice_hours,
      private_cancel_cutoff_hours, private_start_step_minutes from gyms where id = ${gymA}`;
    expect(gym).toEqual({ private_lessons_enabled: false, private_booking_audience: 'anyone', private_payment_mode: 'online',
      private_waivers_required: true, private_late_cancel_keeps: true, private_booking_window_days: 30,
      private_min_notice_hours: 12, private_cancel_cutoff_hours: 24, private_start_step_minutes: 30 });
    for (const change of ['private_booking_audience = \'staff\'', 'private_payment_mode = \'cash\'', 'private_booking_window_days = 0',
      'private_booking_window_days = 366', 'private_min_notice_hours = 169', 'private_cancel_cutoff_hours = -1', 'private_start_step_minutes = 20'])
      await expect(maintenance.sql.unsafe(`update gyms set ${change} where id = '${gymA}'`)).rejects.toMatchObject({ code: '23514' });
  });

  it('isolates every relationship by gym', async () => {
    const instructor = await factory('privateInstructors', gymB);
    await expect(factory('privateInstructorRates', gymA, { instructorId: instructor.id })).rejects.toMatchObject(rejected('23503'));
    await expect(factory('privateBookings', gymA, { instructorId: instructor.id })).rejects.toMatchObject(rejected('23503'));
    const type = await factory('privateLessonTypes', gymB);
    await expect(factory('privateLessonPacks', gymA, { lessonTypeId: type.id })).rejects.toMatchObject(rejected('23503'));
    const row = await factory('privateBookings', gymB);
    expect(await db.forGym(gymA, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, row.id)))).toEqual([]);
    expect(await db.app.db.select().from(privateInstructors).where(eq(privateInstructors.id, instructor.id))).toEqual([]);
  });

  it('checks lesson types, rates, windows and time off', async () => {
    for (const values of [{ durationMinutes: 50 }, { durationMinutes: 255 }, { name: '' }, { name: 'x'.repeat(101) }, { description: 'x'.repeat(2001) }])
      await expect(factory('privateLessonTypes', gymA, values)).rejects.toMatchObject(rejected('23514'));
    await expect(factory('privateInstructorRates', gymA, { amountCents: -1 })).rejects.toMatchObject(rejected('23514'));
    for (const values of [{ weekday: 7 }, { startMinute: 600, endMinute: 600 }, { startMinute: 1440, endMinute: 1440 }, { endMinute: 1441 }])
      await expect(factory('privateAvailabilityWindows', gymA, values)).rejects.toMatchObject(rejected('23514'));
    expect(await factory('privateAvailabilityWindows', gymA, { startMinute: 1380, endMinute: 1440 })).toMatchObject({ endMinute: 1440 });
    await expect(factory('privateTimeOff', gymA, { startsAt: new Date('2026-01-15T14:00:00Z'), endsAt: new Date('2026-01-15T14:00:00Z') }))
      .rejects.toMatchObject(rejected('23514'));
    const instructor = await factory('privateInstructors', gymA);
    await expect(factory('privateInstructors', gymA, { staffProfileId: instructor.staffProfileId })).rejects.toMatchObject(rejected('23505'));
  });

  it('keeps a booking\'s status, payment, hold, invoice and cancellation consistent', async () => {
    const at = { startsAt: new Date('2026-02-01T10:00:00Z'), endsAt: new Date('2026-02-01T11:00:00Z') };
    const invoice = await factory('invoices', gymA);
    for (const values of [
      { ...at, endsAt: at.startsAt },
      { ...at, status: 'held' },
      { ...at, status: 'held', payment: 'invoice', invoiceId: invoice.id, householdId: invoice.householdId, holdExpiresAt: at.startsAt },
      { ...at, holdExpiresAt: at.startsAt },
      { ...at, payment: 'invoice' },
      { ...at, payment: 'credit', invoiceId: invoice.id, householdId: invoice.householdId },
      { ...at, status: 'cancelled' },
      { ...at, cancelledAt: at.startsAt },
      { ...at, ruleCutoffHours: 169 },
      { ...at, rulePaymentMode: 'cash' },
      { ...at, cancelledByKind: 'member', status: 'cancelled', cancelledAt: at.startsAt },
    ]) await expect(factory('privateBookings', gymA, values)).rejects.toMatchObject(rejected('23514'));
    const held = await factory('privateBookings', gymA, { ...at, status: 'held', payment: 'checkout', invoiceId: invoice.id,
      householdId: invoice.householdId, holdExpiresAt: new Date('2026-01-31T10:00:00Z') });
    expect(held).toMatchObject({ status: 'held', payment: 'checkout' });
    // One booking per invoice, one booking per request, and the invoice must belong to the booking's payer.
    await expect(factory('privateBookings', gymA, { ...at, payment: 'invoice', invoiceId: invoice.id, householdId: invoice.householdId }))
      .rejects.toMatchObject(rejected('23505'));
    await expect(factory('privateBookings', gymA, { requestId: held.requestId })).rejects.toMatchObject(rejected('23505'));
    const other = await factory('invoices', gymA);
    await expect(factory('privateBookings', gymA, { payment: 'invoice', invoiceId: other.id })).rejects.toMatchObject(rejected('23503'));
  });

  it('keeps one grant per sale, one use and return per booking, and movements on the member\'s own lots', async () => {
    const sale = await factory('privateLessonPackSales', gymA);
    const grant = await factory('privateCreditEntries', gymA, { memberId: sale.memberId, saleId: sale.id, lessonTypeId: sale.lessonTypeId, credits: 5 });
    await expect(factory('privateCreditEntries', gymA, { memberId: sale.memberId, saleId: sale.id, lessonTypeId: sale.lessonTypeId }))
      .rejects.toMatchObject(rejected('23505'));
    const booking = await factory('privateBookings', gymA, { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId });
    const move = { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: grant.id, bookingId: booking.id };
    await factory('privateCreditEntries', gymA, { ...move, kind: 'use', credits: -1 });
    await expect(factory('privateCreditEntries', gymA, { ...move, kind: 'use', credits: -1 })).rejects.toMatchObject(rejected('23505'));
    await factory('privateCreditEntries', gymA, { ...move, kind: 'return', credits: 1 });
    await expect(factory('privateCreditEntries', gymA, { ...move, kind: 'return', credits: 1 })).rejects.toMatchObject(rejected('23505'));
    // A failed refund's reinstatement puts credits back on the sale's lot, and a later full refund reverses them again:
    // the app pairs them under the invoice lock, so neither is unique per sale.
    const reverse = { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: grant.id, saleId: sale.id, kind: 'reverse' };
    const reinstate = { ...reverse, kind: 'reinstate' };
    await factory('privateCreditEntries', gymA, { ...reverse, credits: -5 });
    await factory('privateCreditEntries', gymA, { ...reinstate, credits: 5 });
    await factory('privateCreditEntries', gymA, { ...reverse, credits: -5 });
    await factory('privateCreditEntries', gymA, { ...reinstate, credits: 5 });
    // Staff take credits off a lot more than once, each time with a reason no other kind has.
    const remove = { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: grant.id, kind: 'remove', credits: -1, reason: 'x'.repeat(500) };
    await factory('privateCreditEntries', gymA, remove);
    await factory('privateCreditEntries', gymA, remove);
    for (const values of [
      { ...remove, credits: 1 }, { ...remove, lotId: null }, { ...remove, saleId: sale.id }, { ...remove, bookingId: booking.id },
      { ...remove, reason: null }, { ...remove, reason: 'x'.repeat(501) }, { ...reinstate, credits: 1, reason: 'Other kind' },
      { ...reinstate, credits: -1 }, { ...reinstate, saleId: null, credits: 1 }, { ...reinstate, lotId: null, credits: 1 },
      { ...move, kind: 'reinstate', credits: 1 },
      { ...move, kind: 'use', credits: -2 }, { ...move, kind: 'return', credits: 2 }, { ...move, kind: 'use', lotId: null, credits: -1 },
      { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, saleId: sale.id, lotId: grant.id, kind: 'grant', credits: 1 },
      { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: grant.id, kind: 'expire', credits: 1 },
      { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: grant.id, kind: 'adjust', credits: 1 },
      { ...move, kind: 'expire', credits: -1 },
    ]) await expect(factory('privateCreditEntries', gymA, values)).rejects.toMatchObject(rejected('23514'));
    // Another member's lot or booking is refused by the composite member references.
    const stranger = await factory('members', gymA);
    const later = await factory('privateBookings', gymA, { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId });
    await expect(factory('privateCreditEntries', gymA, { ...move, bookingId: later.id, memberId: stranger.id, kind: 'use', credits: -1 }))
      .rejects.toMatchObject(rejected('23503'));
    const requested = await factory('privateLessonPackSales', gymA, { requestId: uuidv7() });
    await expect(factory('privateLessonPackSales', gymA, { requestId: requested.requestId })).rejects.toMatchObject(rejected('23505'));
    expect((await db.forGym(gymA, tx => tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, sale.id))))[0])
      .toMatchObject({ lessons: 5, requestId: null });
    expect((await db.forGym(gymA, tx => tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, sale.lessonTypeId))))[0])
      .toMatchObject({ active: true, revision: 1 });
  });

  it('lets a grant come from one cancelled booking instead of a sale, once per booking', async () => {
    const sale = await factory('privateLessonPackSales', gymA);
    const booking = await factory('privateBookings', gymA, { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId });
    const grant = { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, kind: 'grant', credits: 1, saleId: null, bookingId: booking.id };
    const lot = await factory('privateCreditEntries', gymA, grant);
    expect(lot).toMatchObject({ saleId: null, bookingId: booking.id, lotId: null });
    await expect(factory('privateCreditEntries', gymA, grant)).rejects.toMatchObject(rejected('23505'));
    // The sale's own grant is still one per sale, and a grant names a sale or a booking, never both or neither.
    await factory('privateCreditEntries', gymA, { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, saleId: sale.id, credits: 5 });
    const other = await factory('privateBookings', gymA, { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId });
    for (const values of [{ ...grant, bookingId: other.id, saleId: sale.id }, { ...grant, bookingId: null }])
      await expect(factory('privateCreditEntries', gymA, values)).rejects.toMatchObject(rejected('23514'));
    // A use and a return of the same booking stay apart from its grant.
    const move = { memberId: sale.memberId, lessonTypeId: sale.lessonTypeId, lotId: lot.id, bookingId: booking.id };
    await factory('privateCreditEntries', gymA, { ...move, kind: 'use', credits: -1 });
    await factory('privateCreditEntries', gymA, { ...move, kind: 'return', credits: 1 });
  });
});
