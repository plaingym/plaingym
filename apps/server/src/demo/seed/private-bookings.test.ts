// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, gyms, invoices, members, privateBookings, privateLessonPackSales, privateLessonPacks, privateLessonTypes } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import { createPrivatePackCredits } from '../../areas/privates/packs.credits.js';
import { studentRows, useUnconfiguredSandbox } from './portal.fixture.test-helper.js';
import { demoLessons, demoPacks, privateBookingsSeed, privateBookingsSeeded } from './private-bookings.js';

const { db } = useUnconfiguredSandbox();
const seededAt = new Date('2026-10-26T12:00:00Z');
const snapshot = (gymId: string) => db.forGym(gymId, async tx => ({
  packs: await tx.select().from(privateLessonPacks).orderBy(asc(privateLessonPacks.name)),
  sales: await tx.select().from(privateLessonPackSales),
  bookings: await tx.select({ booking: privateBookings, member: members.firstName, invoice: invoices.status }).from(privateBookings)
    .innerJoin(members, eq(members.id, privateBookings.memberId)).leftJoin(invoices, eq(invoices.id, privateBookings.invoiceId))
    .orderBy(asc(privateBookings.startsAt)),
  types: await tx.select().from(privateLessonTypes),
  audits: await tx.select().from(auditEvents).where(eq(auditEvents.action, privateBookingsSeeded)),
  timezone: (await tx.select({ timezone: gyms.timezone }).from(gyms))[0]!.timezone,
}));

describe('demo private lesson bookings seed', () => {
  it('offers two packs and gives the student a paid pack with three lessons left', async () => {
    const gymId = db.seeded.gymId, seeded = await snapshot(gymId), { member } = await studentRows(db, gymId);
    expect(seeded.audits).toHaveLength(1);
    expect(seeded.packs.map(pack => [pack.name, pack.lessons, pack.amountCents, pack.expiryDays]))
      .toEqual([...demoPacks].map(pack => [pack.name, pack.lessons, pack.amountCents, pack.expiryDays]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    expect(seeded.sales).toHaveLength(1);
    expect(seeded.sales[0]!.memberId).toBe(member.id);
    const [invoice] = await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, seeded.sales[0]!.invoiceId)));
    expect(invoice!.status).toBe('paid');
    const credits = await createPrivatePackCredits({ scope: db.forGym, clock: new TestClock(seededAt) }).read(gymId, member.id, { limit: 50, offset: 0 });
    const hour = seeded.types.find(type => type.durationMinutes === 60)!;
    expect(credits.data.balances.find(row => row.lessonTypeId === hour.id)?.balance).toBe(3);
  });

  it('books past lessons marked and paid, upcoming ones confirmed, and one cancelled by the gym', async () => {
    const { bookings } = await snapshot(db.seeded.gymId);
    expect(bookings).toHaveLength(demoLessons.length);
    const past = bookings.filter(row => row.booking.startsAt < seededAt), upcoming = bookings.filter(row => row.booking.startsAt >= seededAt);
    expect(past.map(row => row.booking.status).sort()).toEqual(['attended', 'attended', 'no_show']);
    expect(past.filter(row => row.booking.payment === 'invoice').map(row => row.invoice)).toEqual(['paid', 'paid']);
    expect(upcoming.map(row => row.booking.status).sort()).toEqual(['cancelled', 'confirmed', 'confirmed', 'confirmed']);
    // Neither is a sample kiosk member's: an open invoice soon falls overdue and sends the household to the front desk.
    expect(upcoming.filter(row => row.booking.payment === 'invoice').map(row => [row.member, row.invoice]).sort())
      .toEqual([['Aisha', 'open'], ['Daniel', 'open']]);
    expect(bookings.filter(row => row.booking.payment === 'credit').map(row => row.member)).toEqual(['Alex', 'Alex', 'Alex']);
  });

  it('changes nothing when run again', async () => {
    const gymId = db.seeded.gymId, before = await snapshot(gymId);
    await privateBookingsSeed({ scope: db.forGym, clock: new TestClock('2026-10-27T12:00:00Z') })
      .run({ gymId, timezone: before.timezone, enabledModules: new Set(['privates']) });
    expect(await snapshot(gymId)).toEqual(before);
  });
});
