// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { auditEvents, forGym, invoices, privateBookings, privateInstructors, privateLessonPackSales, privateLessonPacks, privateLessonTypes,
  staffProfiles, staffRoles, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { addDays, localDate, zonedInstant } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { Jobs } from '../../infra/jobs/index.js';
import { createInvoiceTransitions } from '../../areas/billing/transitions/index.js';
import { createMembersService } from '../../areas/members/members.js';
import { createPrivateBookingService } from '../../areas/privates/booking.js';
import { createPrivateCancellation } from '../../areas/privates/cancel.js';
import { createPrivatesListService } from '../../areas/privates/list.js';
import { listOpenTimes } from '../../areas/privates/open-times.js';
import { createPrivatePackCatalogService } from '../../areas/privates/packs.js';
import { createPrivatePackCredits } from '../../areas/privates/packs.credits.js';
import { createPrivatePackSalesService } from '../../areas/privates/packs.sales.js';
import { readPrivateLessonRules } from '../../areas/settings/private-lessons.js';
import { createGymSettingsAccessor } from '../../areas/settings/settings.js';
import { findStudent } from './portal.js';
import { day, findDemoMembers, settableClock } from './members.js';
import { demoInstructors, demoLessonTypes } from './privates.js';
import type { SeedStep } from './index.js';

export const privateBookingsSeeded = 'demo.private_bookings_seeded';
type Instructor = typeof demoInstructors[number]['displayName'];
type LessonType = typeof demoLessonTypes[number]['name'];
const [halfHour, hour] = demoLessonTypes.map(type => type.name) as [LessonType, LessonType];
/** The packs the portal offers; the student buys the first. */
export const demoPacks = [
  { name: '5 private lessons, 1 hour', lessonType: hour, lessons: 5, amountCents: 40000, expiryDays: 180 },
  { name: '10 private lessons, 30 minutes', lessonType: halfHour, lessons: 10, amountCents: 45000, expiryDays: 365 },
] as const;
/** The student's pack was paid in cash this many days ago. */
export const packPaidDaysAgo = 20;
/**
 * An upcoming lesson paid at the gym is due this many days after the seed. Dated the day it was booked, its invoice would
 * be overdue the next one, and the kiosk would send the household to the front desk.
 */
export const openLessonDueDays = 30;
/**
 * Sample lessons, by the member's name (`student` is the one-click student), about `days` from today at the local `time` or
 * the next open start after it (the next weekday with one, moving away from today). `credit` pays with the student's pack
 * and `gym` with an invoice, paid in cash for a past lesson. A past lesson is marked; `cancel` has the gym cancel it.
 */
interface DemoLesson {
  readonly member: string; readonly type: LessonType; readonly instructor: Instructor; readonly days: number; readonly time: string;
  readonly pay: 'credit' | 'gym'; readonly mark?: 'attended' | 'no_show'; readonly cancel?: true;
}
export const demoLessons: readonly DemoLesson[] = [
  { member: 'student', type: hour, instructor: 'Ana Ribeiro', days: -13, time: '11:00', pay: 'credit', mark: 'attended' },
  { member: 'student', type: hour, instructor: 'Ana Ribeiro', days: 3, time: '11:00', pay: 'credit' },
  { member: 'student', type: hour, instructor: 'Sam Okafor', days: 6, time: '15:00', pay: 'credit', cancel: true },
  { member: 'Marcus Rivera', type: halfHour, instructor: 'Sam Okafor', days: -6, time: '14:00', pay: 'gym', mark: 'attended' },
  { member: 'Kenji Watanabe', type: halfHour, instructor: 'Ana Ribeiro', days: -4, time: '12:00', pay: 'gym', mark: 'no_show' },
  { member: 'Aisha Khan', type: hour, instructor: 'Sam Okafor', days: 2, time: '14:00', pay: 'gym' },
  { member: 'Daniel Chen', type: halfHour, instructor: 'Ana Ribeiro', days: 1, time: '12:30', pay: 'gym' },
];
/** No seed job is queued: the booking and cancellation emails stay unsent. */
const noJobs: Jobs = {
  async enqueue() { return { jobId: uuidv7() }; },
  handle() { throw new Error('The demo seed registers no jobs'); },
  schedule() { throw new Error('The demo seed schedules no jobs'); },
};

/**
 * Private lesson packs, a paid pack for the one-click student and sample lessons, through the same services staff use.
 * Each lesson is booked two days before it starts, so past ones have their history; past ones are then marked as staff
 * mark them. Runs after the private lesson catalog. A gym with the marker audit, or with bookings already, keeps them.
 */
export function privateBookingsSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym;
  // A flavour step: it books the lesson types the privates step adds.
  return { id: 'private-bookings', kind: 'flavour', async run(context) {
    const now = (options.clock ?? defaultClock).now(), gymId = context.gymId, timezone = context.timezone, at = settableClock(now);
    const system: MutationContext = { gymId, actor: { kind: 'system' } };
    const found = await scope(gymId, async tx => ({
      seeded: (await tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, privateBookingsSeeded)).limit(1)).length > 0,
      booked: (await tx.select({ id: privateBookings.id }).from(privateBookings).limit(1)).length > 0,
      types: await tx.select({ id: privateLessonTypes.id, name: privateLessonTypes.name, currency: privateLessonTypes.currency }).from(privateLessonTypes),
      instructors: await tx.select({ id: privateInstructors.id, name: staffProfiles.displayName }).from(privateInstructors)
        .innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId)),
      packs: await tx.select({ id: privateLessonPacks.id, name: privateLessonPacks.name }).from(privateLessonPacks),
      owner: (await tx.select({ userId: staffRoles.userId }).from(staffRoles).where(eq(staffRoles.role, 'owner')).orderBy(asc(staffRoles.id)).limit(1))[0],
    }));
    if (found.seeded) return;
    const type = (name: LessonType) => found.types.find(row => row.name === name);
    const instructor = (name: Instructor) => found.instructors.find(row => row.name === name);
    if (demoLessonTypes.some(row => !type(row.name)) || demoInstructors.some(row => !instructor(row.displayName))) return;

    const settings = createGymSettingsAccessor({ scope });
    const packs = createPrivatePackCatalogService({ scope, clock: at }), packIds = new Map(found.packs.map(row => [row.name, row.id]));
    for (const pack of demoPacks) if (!packIds.has(pack.name))
      packIds.set(pack.name, (await packs.create(system, { lessonTypeId: type(pack.lessonType)!.id, name: pack.name, lessons: pack.lessons,
        amountCents: pack.amountCents, currency: type(pack.lessonType)!.currency, expiryDays: pack.expiryDays })).id);

    const people = createMembersService({ scope }), student = await findStudent(scope, people, gymId);
    const members = new Map([...await findDemoMembers(people, gymId)].map(([name, row]) => [name, row.id]));
    if (student) members.set('student', student.member.id);
    const transitions = createInvoiceTransitions({ scope, clock: at });
    const payCash = async (invoiceId: string, paidAt: number) => {
      const [invoice] = await scope(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoiceId)));
      if (!invoice || !['open', 'past_due'].includes(invoice.status)) return;
      at.set(paidAt);
      await transitions.manualPayment(system, { invoiceId, paymentId: uuidv7(), method: 'cash', amountCents: invoice.amountCents,
        currency: invoice.currency, paidAt: at.now().toISOString() });
    };
    const dueLater = (invoiceId: string) => scope(gymId, async tx => {
      const dueOn = addDays(localDate(now, timezone), openLessonDueDays);
      await tx.update(invoices).set({ dueOn }).where(eq(invoices.id, invoiceId));
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'demo.invoice_due_moved', targetType: 'invoice', targetId: invoiceId,
        after: { dueOn }, occurredAt: now });
    });
    if (student) {
      // The student's pack, sold and paid in cash, then granted as the paid hook grants it.
      const packId = packIds.get(demoPacks[0].name)!, paidAt = now.getTime() - packPaidDaysAgo * day;
      let [sale] = await scope(gymId, tx => tx.select({ invoiceId: privateLessonPackSales.invoiceId }).from(privateLessonPackSales)
        .where(eq(privateLessonPackSales.memberId, student.member.id)).limit(1));
      if (!sale) {
        at.set(paidAt);
        sale = { invoiceId: (await createPrivatePackSalesService({ scope, clock: at, settings })
          .sell(system, packId, { memberId: student.member.id, dueOn: localDate(at.now(), timezone) })).id };
      }
      await payCash(sale.invoiceId, paidAt);
      at.set(paidAt);
      await createPrivatePackCredits({ scope, clock: at, settings }).grant(gymId, sale.invoiceId);
    }

    if (!found.booked && found.owner) {
      const bookings = createPrivateBookingService({ scope, clock: at, settings, jobs: noJobs });
      const marks = createPrivatesListService({ scope, clock: at });
      const cancellation = createPrivateCancellation({ scope, clock: at, jobs: () => noJobs });
      const rules = await scope(gymId, tx => readPrivateLessonRules(tx, gymId));
      const viewer = { gymId, userId: found.owner.userId, roles: ['owner' as const] };
      for (const lesson of demoLessons) {
        const memberId = members.get(lesson.member), lessonType = type(lesson.type)!, teacher = instructor(lesson.instructor)!;
        if (!memberId) continue;
        const startsAt = await scope(gymId, tx => openStart(tx, { gymId, timezone, rules, now, lessonTypeId: lessonType.id,
          instructorId: teacher.id, date: addDays(localDate(now, timezone), lesson.days), time: lesson.time, direction: lesson.days < 0 ? -1 : 1 }));
        if (!startsAt) continue;
        const past = startsAt.getTime() < now.getTime();
        at.set(past ? startsAt.getTime() - 2 * day : now);
        const { booking } = await bookings.book(system, { requestId: uuidv7(), memberId, lessonTypeId: lessonType.id,
          instructorId: teacher.id, startsAt: startsAt.toISOString(), pay: lesson.pay }, { kind: 'staff' });
        at.set(now);
        if (lesson.cancel) {
          await cancellation.cancel({ gymId }, { bookingId: booking.id, by: 'gym', actor: { kind: 'staff', userId: found.owner.userId } });
          continue;
        }
        const [row] = await scope(gymId, tx => tx.select({ invoiceId: privateBookings.invoiceId, revision: privateBookings.revision })
          .from(privateBookings).where(eq(privateBookings.id, booking.id)));
        if (!past) {
          if (row?.invoiceId) await dueLater(row.invoiceId);
          continue;
        }
        if (row?.invoiceId) await payCash(row.invoiceId, startsAt.getTime());
        at.set(now);
        if (lesson.mark) await marks.mark(viewer, booking.id, { status: lesson.mark, revision: row!.revision });
      }
    }
    at.set(now);
    await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: privateBookingsSeeded, targetType: 'gym', targetId: gymId,
      after: { packs: demoPacks.length, lessons: demoLessons.length }, occurredAt: now }));
  } };
}

/**
 * The open start at `time` on `date` for this instructor, or the first one after it that day, looking at most a week away
 * from today (`direction`). Staff may book inside the notice, so the notice doesn't apply; a start must still be open as
 * the booking sees it two days before it starts.
 */
async function openStart(tx: Parameters<typeof readPrivateLessonRules>[0], input: { gymId: string; timezone: string;
  rules: Awaited<ReturnType<typeof readPrivateLessonRules>>; now: Date; lessonTypeId: string; instructorId: string; date: string; time: string;
  direction: 1 | -1 }) {
  for (let step = 0; step < 7; step++) {
    const date = addDays(input.date, step * input.direction), wanted = zonedInstant(date, input.time, input.timezone, { gap: 'shift' });
    if (!wanted) continue;
    const bookedAt = new Date(Math.min(input.now.getTime(), wanted.getTime() - 2 * day));
    const open = await listOpenTimes(tx, { gymId: input.gymId, lessonTypeId: input.lessonTypeId, instructorId: input.instructorId,
      from: date, to: date, now: bookedAt, rules: input.rules, skipNotice: true });
    const start = open.find(row => row.startsAt.getTime() >= wanted.getTime());
    if (start && (input.direction < 0 ? start.startsAt.getTime() < input.now.getTime() : start.startsAt.getTime() > input.now.getTime())) return start.startsAt;
  }
  return null;
}
