// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { attendances, invoices, members, payments as paymentRows, privateCreditEntries, privateLessonPackSales, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { StaffRole } from '@plaingym/shared';
import { portalPrivatesListContracts, privatesListContracts } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import type { Principal } from '../../core/context.js';
import { createDisputeRefundWriter } from '../billing/disputes-refunds.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createPortalAuthorization } from '../portal/auth.permissions.js';
import { cancelFixture, fixtureNow, hours, lessonStart, type CancelFixture } from './cancel.test-helper.js';
import { createPortalPrivatesService, createPrivatesListService, privateBookingMarked, type PortalPrivatesOptions } from './list.js';
import { createPrivatesListRoutes } from './list.routes.js';

const db = useTestDatabase();
const range = '?from=2027-03-01T00:00:00Z&to=2027-03-31T00:00:00Z';
function server(f: CancelFixture, principal: Principal, modules: readonly string[] = ['privates'], portal: PortalPrivatesOptions = {}) {
  const households = createMemberHouseholdContext(db.forGym);
  const routes = createPrivatesListRoutes({ list: createPrivatesListService({ scope: db.forGym, clock: f.clock }),
    portal: createPortalPrivatesService({ scope: db.forGym, households, householdScope: db.forHousehold, cancellation: () => f.cancellation,
      clock: f.clock, ...portal }),
    cancellation: () => f.cancellation });
  return createApp({ clock: f.clock, skipSetup: true, origin: 'http://localhost', contributions: { routes },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set(modules) } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    authorize: createPortalAuthorization(households) });
}
type App = ReturnType<typeof server>;
const send = (app: App, method: string, path: string, body?: unknown, household?: string) => app.request(path, { method,
  headers: { 'content-type': 'application/json', origin: 'http://localhost', ...(household ? { 'x-portal-household': household } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const staff = (f: CancelFixture, role: StaffRole, userId = f.staffUser.id): Principal => ({ kind: 'staff', gymId: f.gymId, userId, roles: [role] });
const payer = (f: CancelFixture): Principal => ({ kind: 'member', userId: f.payerUser.id,
  scope: { gymId: f.gymId, householdId: f.home.id, memberId: f.member.id, role: 'payer' } });
const sibling = (f: CancelFixture): Principal => ({ kind: 'member', userId: f.siblingUser.id,
  scope: { gymId: f.gymId, householdId: f.home.id, memberId: f.sibling.id, role: 'member' } });
const otherPayer = (f: CancelFixture): Principal => ({ kind: 'member', userId: f.otherUser.id,
  scope: { gymId: f.gymId, householdId: f.otherHome.id, memberId: f.outsider.id, role: 'payer' } });
const started = (f: CancelFixture) => f.clock.set(new Date(lessonStart.getTime() + hours(0.5)));
type Operation = keyof typeof privatesListContracts;
/** Calls one staff operation on a booking. */
function call(app: App, operation: Operation, bookingId: string, revision = 1) {
  const path = privatesListContracts[operation].path.replace('{bookingId}', bookingId);
  if (operation === 'list') return app.request(path + range);
  if (operation === 'get') return app.request(path);
  return send(app, 'POST', path, operation === 'cancel' ? { by: 'staff', revision } : { status: 'attended', revision });
}
const ids = async (response: Response) => ((await response.json()) as { data: { id: string }[] }).data.map(row => row.id).sort();

describe('private lesson staff routes', () => {
  for (const operation of Object.keys(privatesListContracts) as Operation[]) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(`${operation} enforces ${role}`, async () => {
      const f = await cancelFixture(db), row = await f.creditBooking();
      started(f);
      const response = await call(server(f, staff(f, role, role === 'coach' ? f.coachUser.id : f.staffUser.id)), operation, row.id);
      const allowed = operation !== 'cancel' || role !== 'coach';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) {
        expect(privatesListContracts[operation].response.safeParse(await response.json()).success).toBe(true);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
    });
    it(`${operation} denies anonymous, member and device identities before validation`, async () => {
      const f = await cancelFixture(db);
      for (const [principal, status] of [[{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403], [payer(f), 403]] as const) {
        const path = privatesListContracts[operation].path.replace('{bookingId}', 'not-an-id');
        const response = operation === 'list' || operation === 'get' ? await server(f, principal).request(path) : await send(server(f, principal), 'POST', path, { invalid: true });
        expect(response.status, `${operation} as ${principal.kind}`).toBe(status);
      }
    });
  }
  it('keeps listing, marking and cancelling while private lessons are off, and the portal routes are gone', async () => {
    const f = await cancelFixture(db, { privateLessonsEnabled: false }), row = await f.creditBooking();
    const marked = await f.creditBooking({ instructorId: f.otherInstructor.id });
    const app = server(f, staff(f, 'owner'), []);
    expect((await call(app, 'list', row.id)).status).toBe(200);
    expect((await call(app, 'get', row.id)).status).toBe(200);
    const cancelled = await call(app, 'cancel', row.id);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ data: { outcome: 'returned', booking: { id: row.id, status: 'cancelled', cancelReturned: true } } });
    started(f);
    expect((await call(app, 'attendance', marked.id)).status).toBe(200);
    const portal = server(f, payer(f), []);
    expect((await portal.request(portalPrivatesListContracts.list.path)).status).toBe(404);
    expect((await send(portal, 'POST', portalPrivatesListContracts.cancel.path.replace('{bookingId}', marked.id), undefined, f.home.id)).status).toBe(404);
  });
  it('shows a coach only the privates they teach, lets them mark those and never cancel; front desk cancels anyone\'s', async () => {
    const f = await cancelFixture(db), own = await f.creditBooking(), theirs = await f.invoiceBooking('open', { instructorId: f.otherInstructor.id });
    const coach = server(f, staff(f, 'coach', f.coachUser.id));
    expect(await ids(await call(coach, 'list', own.id))).toEqual([own.id]);
    expect((await call(coach, 'get', theirs.id)).status).toBe(404);
    started(f);
    expect((await call(coach, 'attendance', theirs.id)).status).toBe(404);
    expect((await call(coach, 'attendance', own.id)).status).toBe(200);
    expect((await call(coach, 'cancel', own.id)).status).toBe(403);
    // A coach who doesn't teach privates sees none.
    expect(await ids(await call(server(f, staff(f, 'coach')), 'list', own.id))).toEqual([]);
    expect((await call(server(f, staff(f, 'coach')), 'get', own.id)).status).toBe(404);
    const desk = server(f, staff(f, 'front_desk'));
    expect(await ids(await call(desk, 'list', own.id))).toEqual([own.id, theirs.id].sort());
    const response = await call(desk, 'cancel', theirs.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { outcome: 'kept', booking: { id: theirs.id, cancelledByKind: 'staff', invoiceStatus: 'open' } } });
  });
  it('filters the list by date range, instructor and status, earliest first', async () => {
    const f = await cancelFixture(db), first = await f.creditBooking();
    const later = await f.creditBooking({ instructorId: f.otherInstructor.id, startsAt: new Date(lessonStart.getTime() + hours(48)),
      endsAt: new Date(lessonStart.getTime() + hours(49)) });
    const app = server(f, staff(f, 'owner'));
    const page = await (await app.request('/api/privates/bookings' + range)).json() as { data: { id: string }[]; pagination: { total: number } };
    expect(page.data.map(row => row.id)).toEqual([first.id, later.id]);
    expect(page.pagination.total).toBe(2);
    expect(await ids(await app.request(`/api/privates/bookings${range}&instructorId=${f.otherInstructor.id}`))).toEqual([later.id]);
    expect(await ids(await app.request(`/api/privates/bookings?from=2027-03-10T00:00:00Z&to=2027-03-11T00:00:00Z`))).toEqual([first.id]);
    expect(await ids(await app.request(`/api/privates/bookings${range}&status=cancelled`))).toEqual([]);
    expect((await app.request('/api/privates/bookings?from=2027-03-10T00:00:00Z&to=2027-03-09T00:00:00Z')).status).toBe(400);
    expect((await app.request('/api/privates/bookings?from=2027-01-01T00:00:00Z&to=2027-06-01T00:00:00Z')).status).toBe(400);
    // 92 whole days in New York across the autumn clock change are an hour longer; a 93rd day is still refused.
    expect((await app.request('/api/privates/bookings?from=2027-10-01T04:00:00Z&to=2028-01-01T05:00:00Z')).status).toBe(200);
    expect((await app.request('/api/privates/bookings?from=2027-10-01T04:00:00Z&to=2028-01-02T05:00:00Z')).status).toBe(400);
  });
  it('marks only a started lesson, attended and then no-show, without class attendance', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking(), app = server(f, staff(f, 'coach', f.coachUser.id));
    const early = await call(app, 'attendance', row.id);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: { details: { reason: ['not_started'] } } });
    started(f);
    const attended = await call(app, 'attendance', row.id);
    expect(await attended.json()).toMatchObject({ data: { status: 'attended', revision: 2 } });
    expect((await call(app, 'attendance', row.id, 1)).status).toBe(409);
    const noShow = await send(app, 'POST', `/api/privates/bookings/${row.id}/attendance`, { status: 'no_show', revision: 2 });
    expect(await noShow.json()).toMatchObject({ data: { status: 'no_show', revision: 3 } });
    expect(await f.read.audits(privateBookingMarked)).toMatchObject([{ after: { status: 'attended' } }, { after: { status: 'no_show' } }]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(attendances).where(eq(attendances.memberId, f.member.id)))).toEqual([]);
    const cancelled = await f.booking({ instructorId: f.otherInstructor.id, payment: 'credit', status: 'cancelled', cancelledAt: lessonStart });
    const refused = await call(server(f, staff(f, 'owner')), 'attendance', cancelled.id);
    expect(await refused.json()).toMatchObject({ error: { details: { reason: ['not_markable'] } } });
  });
  it('answers 404 for another gym\'s booking on every route', async () => {
    const a = await cancelFixture(db), b = await cancelFixture(db), theirs = await b.creditBooking();
    started(a);
    const app = server(a, staff(a, 'owner'));
    for (const operation of ['get', 'attendance', 'cancel'] as const) expect((await call(app, operation, theirs.id)).status, operation).toBe(404);
    expect(await ids(await call(app, 'list', theirs.id))).toEqual([]);
    expect((await send(server(a, payer(a)), 'POST', `/api/portal/privates/bookings/${theirs.id}/cancel`, undefined, a.home.id)).status).toBe(404);
    expect((await b.read.booking(theirs.id)).status).toBe('confirmed');
  });
});

describe('a credit whose pack has expired', () => {
  type Row = { id: string; status: string; payment: string | null; cancelReturned: boolean | null; creditExpired: boolean | null;
    creditWithheld: boolean | null };
  const read = async (response: Response) => ((await response.json()) as { data: Row[] }).data;
  const byId = (rows: Row[], id: string) => rows.find(row => row.id === id);
  it('reads as expired to staff and the household that paid, before and after a cancellation', async () => {
    const f = await cancelFixture(db), expiry = new Date(fixtureNow.getTime() + hours(1));
    // Spent while the lot was usable; the lot expires an hour later.
    const robin = await f.creditBooking({}, expiry), kim = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id }, expiry);
    const lasting = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(2)), endsAt: new Date(lessonStart.getTime() + hours(3)) });
    const invoiced = await f.invoiceBooking('open', { instructorId: f.otherInstructor.id, startsAt: new Date(lessonStart.getTime() + hours(4)),
      endsAt: new Date(lessonStart.getTime() + hours(5)) });
    const owner = () => server(f, staff(f, 'owner'));
    expect((await read(await owner().request(privatesListContracts.list.path + range))).map(row => [row.id, row.creditExpired]).sort())
      .toEqual([[robin.id, false], [kim.id, false], [lasting.id, false], [invoiced.id, false]].sort());
    // A day later, before the cutoff: the upcoming bookings' lots have expired.
    f.clock.set(new Date(fixtureNow.getTime() + hours(23)));
    const staffRows = await read(await owner().request(privatesListContracts.list.path + range));
    expect([robin.id, kim.id, lasting.id, invoiced.id].map(id => byId(staffRows, id)?.creditExpired)).toEqual([true, true, false, false]);
    const portalRows = await read(await server(f, payer(f)).request('/api/portal/privates/bookings'));
    expect([robin.id, kim.id, lasting.id, invoiced.id].map(id => byId(portalRows, id)?.creditExpired)).toEqual([true, true, false, false]);
    // Cancelled by staff for the booker and by the booker: the credit isn't returned, and the lists still say why after
    // a reload. (The gym's own cancellation would grant a fresh credit instead.)
    const cancelled = await (await send(owner(), 'POST', `/api/privates/bookings/${robin.id}/cancel`, { by: 'staff', revision: robin.revision })).json();
    expect(cancelled).toMatchObject({ data: { outcome: 'expired', booking: { status: 'cancelled', cancelReturned: false, creditExpired: true } } });
    const portalCancel = await (await send(server(f, payer(f)), 'POST', `/api/portal/privates/bookings/${kim.id}/cancel`, undefined, f.home.id)).json();
    expect(portalCancel).toMatchObject({ data: { outcome: 'expired', booking: { status: 'cancelled', cancelReturned: false, creditExpired: true } } });
    expect(portalPrivatesListContracts.cancel.response.safeParse(portalCancel).success).toBe(true);
    const after = await read(await owner().request(privatesListContracts.list.path + range));
    expect(byId(after, robin.id)).toMatchObject({ status: 'cancelled', cancelReturned: false, creditExpired: true });
    expect(byId(after, kim.id)).toMatchObject({ status: 'cancelled', cancelReturned: false, creditExpired: true });
    expect(byId(await read(await server(f, payer(f)).request('/api/portal/privates/bookings')), robin.id))
      .toMatchObject({ status: 'cancelled', cancelReturned: false, creditExpired: true });
  });
  it('doesn\'t say to a household that didn\'t pay whether the credit expired or came back', async () => {
    // Booked and paid by the other household before Robin moved in.
    const f = await cancelFixture(db), moved = await f.creditBooking({ householdId: f.otherHome.id }, new Date(fixtureNow.getTime() + hours(1)));
    f.clock.set(new Date(fixtureNow.getTime() + hours(23)));
    const blank = { payment: null, cancelReturned: null, creditExpired: null, creditExpiresAt: null, creditWithheld: null };
    expect(byId(await read(await server(f, payer(f)).request('/api/portal/privates/bookings')), moved.id)).toMatchObject(blank);
    const body = await (await send(server(f, payer(f)), 'POST', `/api/portal/privates/bookings/${moved.id}/cancel`, undefined, f.home.id)).json();
    expect(body).toMatchObject({ data: { outcome: 'cancelled', booking: { status: 'cancelled', ...blank } } });
    expect(byId(await read(await server(f, payer(f)).request('/api/portal/privates/bookings')), moved.id))
      .toMatchObject({ status: 'cancelled', ...blank });
    expect(byId(await read(await server(f, staff(f, 'owner')).request(privatesListContracts.list.path + range)), moved.id))
      .toMatchObject({ cancelReturned: false, creditExpired: true });
  });
  it('reads a credit kept by a late cancellation or a refunded pack as staying used, not expired, whatever its lot\'s expiry', async () => {
    const f = await cancelFixture(db), expiry = new Date(fixtureNow.getTime() + hours(1));
    const late = await f.creditBooking({}, expiry);
    const refunded = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id }, expiry);
    const [use] = await f.read.credits(refunded.id);
    const [lot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!)));
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.sibling.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1, lotId: lot!.id, saleId: lot!.saleId });
    const owner = () => server(f, staff(f, 'owner'));
    // Before the lot expires: the refunded pack's credit would stay used, which the preview reads; the lot's expiry is sent.
    const before = await read(await owner().request(privatesListContracts.list.path + range));
    expect(byId(before, refunded.id)).toMatchObject({ creditWithheld: true, creditExpired: false, creditExpiresAt: expiry.toISOString() });
    expect(byId(before, late.id)).toMatchObject({ creditWithheld: false, creditExpired: false, creditExpiresAt: expiry.toISOString() });
    expect(byId(await read(await server(f, payer(f)).request('/api/portal/privates/bookings')), refunded.id))
      .toMatchObject({ creditWithheld: true, creditExpiresAt: expiry.toISOString() });
    // Both lots have expired; the late cancellation comes after the cutoff, the refunded pack's by the gym.
    f.clock.set(new Date(lessonStart.getTime() - hours(2)));
    expect(await (await send(owner(), 'POST', `/api/privates/bookings/${late.id}/cancel`, { by: 'staff', revision: late.revision })).json())
      .toMatchObject({ data: { outcome: 'kept', booking: { cancelReturned: false, creditExpired: false } } });
    expect(await (await send(owner(), 'POST', `/api/privates/bookings/${refunded.id}/cancel`, { by: 'gym', revision: refunded.revision })).json())
      .toMatchObject({ data: { outcome: 'kept', booking: { cancelReturned: false, creditExpired: false, creditWithheld: false } } });
    const after = await read(await owner().request(privatesListContracts.list.path + range));
    for (const id of [late.id, refunded.id]) expect(byId(after, id)).toMatchObject({ status: 'cancelled', cancelReturned: false, creditExpired: false });
    const portal = await read(await server(f, payer(f)).request('/api/portal/privates/bookings'));
    for (const id of [late.id, refunded.id]) expect(byId(portal, id)).toMatchObject({ status: 'cancelled', cancelReturned: false, creditExpired: false });
  });
  it('reads a credit as withheld while its pack sale\'s invoice is refunded in full, with no reversal entry', async () => {
    const f = await cancelFixture(db), booking = await f.creditBooking();
    const [use] = await f.read.credits(booking.id);
    const [lot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!)));
    await db.forGym(f.gymId, async tx => {
      const [sale] = await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, lot!.saleId!));
      await tx.update(invoices).set({ status: 'refunded', number: 9001 }).where(eq(invoices.id, sale!.invoiceId));
    });
    expect(byId(await read(await server(f, staff(f, 'owner')).request(privatesListContracts.list.path + range)), booking.id))
      .toMatchObject({ creditWithheld: true, creditExpired: false });
    expect(byId(await read(await server(f, payer(f)).request('/api/portal/privates/bookings')), booking.id))
      .toMatchObject({ creditWithheld: true });
  });
  it('reads a pack collected again after a lost dispute as withheld only once refunds returned it all, as cancelling decides', async () => {
    const f = await cancelFixture(db), foreign = await cancelFixture(db), usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
    const transitions = createInvoiceTransitions({ scope: db.forGym, clock: f.clock });
    const paymentOf = async (invoiceId: string) =>
      (await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, invoiceId))))[0]!;
    /** A lesson on a one-credit pack whose $80 card payment the bank took back, and the invoice that collects it again. */
    async function collected(day: number) {
      const startsAt = new Date(lessonStart.getTime() + hours(24 * day));
      const booking = await f.creditBooking({ startsAt, endsAt: new Date(startsAt.getTime() + hours(1)) });
      const sold = await f.payments.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2027-03-08',
        description: 'One private lesson', ...usd(8000) });
      expect(await f.payments.charge(f.context, sold.id)).toMatchObject({ status: 'succeeded' });
      const [use] = await f.read.credits(booking.id);
      await db.forGym(f.gymId, async tx => {
        const [lot] = await tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!));
        await tx.update(privateLessonPackSales).set({ invoiceId: sold.id }).where(eq(privateLessonPackSales.id, lot!.saleId!));
      });
      const payment = await paymentOf(sold.id);
      await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions })
        .dispute(f.gymId, payment, { id: 'dp_' + sold.id, chargeId: payment.paymentIntentId!, amount: 8000, status: 'lost' });
      return { booking, again: await f.payments.collectAgain(f.context, sold.id, usd(8000)) };
    }
    async function payAndRefund(invoiceId: string, amountCents: number) {
      expect(await f.payments.charge(f.context, invoiceId)).toMatchObject({ status: 'succeeded' });
      await f.payments.refund(f.context, (await paymentOf(invoiceId)).id, { ...usd(amountCents), reason: null });
    }
    const full = await collected(1), part = await collected(2), voided = await collected(3);
    await payAndRefund(full.again.id, 8000);
    await payAndRefund(part.again.id, 4000);
    await f.payments.voidInvoice(f.context, voided.again.id, { reason: 'Collected another way' });
    const all = [full, part, voided].map(made => made.booking.id);
    // The refunded pack's one credit was spent already, so no reversal entry says the sale stands refunded.
    expect((await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries))).filter(entry => entry.kind === 'reverse')).toEqual([]);
    const withheld = async (app: App, path: string) => {
      const rows = await read(await app.request(path));
      return all.map(id => byId(rows, id)?.creditWithheld);
    };
    const portal = '/api/portal/privates/bookings';
    expect(await withheld(server(f, payer(f)), portal)).toEqual([true, false, false]);
    expect(await withheld(server(f, staff(f, 'owner')), privatesListContracts.list.path + range)).toEqual([true, false, false]);
    // Another household, a sibling's own login and another gym read none of these lessons.
    for (const app of [server(f, otherPayer(f)), server(f, sibling(f)), server(foreign, payer(foreign))])
      expect(await withheld(app, portal)).toEqual([undefined, undefined, undefined]);
    for (const [app, household] of [[server(f, otherPayer(f)), f.otherHome.id], [server(foreign, payer(foreign)), foreign.home.id]] as const)
      expect((await send(app, 'POST', `${portal}/${full.booking.id}/cancel`, undefined, household)).status).toBe(404);
    for (const [made, returned] of [[full, false], [part, true], [voided, true]] as const) {
      const response = await send(server(f, payer(f)), 'POST', `${portal}/${made.booking.id}/cancel`, undefined, f.home.id);
      expect(await response.json()).toMatchObject({ data: { booking: { status: 'cancelled', cancelReturned: returned } } });
    }
  });
  it('reads the household\'s credit fields through the household scope alone, as the default service reads them', async () => {
    const f = await cancelFixture(db), expiry = new Date(fixtureNow.getTime() + hours(1));
    const late = await f.creditBooking({}, expiry);
    const refunded = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id }, expiry);
    const [use] = await f.read.credits(refunded.id);
    const [lot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!)));
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.sibling.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1, lotId: lot!.id, saleId: lot!.saleId });
    const returned = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(72)), endsAt: new Date(lessonStart.getTime() + hours(73)) }, expiry);
    const usable = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(96)), endsAt: new Date(lessonStart.getTime() + hours(97)) });
    const invoiced = await f.invoiceBooking('open', { startsAt: new Date(lessonStart.getTime() + hours(120)), endsAt: new Date(lessonStart.getTime() + hours(121)) });
    const lapsed = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(144)), endsAt: new Date(lessonStart.getTime() + hours(145)) }, expiry);
    const identity = { gymId: f.gymId, householdId: f.home.id, userId: f.payerUser.id }, query = { limit: 50, offset: 0 };
    const households = createMemberHouseholdContext(db.forGym);
    const scoped = createPortalPrivatesService({ households, householdScope: db.forHousehold, clock: f.clock,
      scope: (() => { throw new Error('The portal list read through the gym scope'); }) as typeof db.forGym });
    const fallback = createPortalPrivatesService({ scope: db.forGym, households, householdScope: db.forHousehold, clock: f.clock });
    const staffList = createPrivatesListService({ scope: db.forGym, clock: f.clock });
    const credit = (rows: readonly { id: string; creditExpired: boolean | null; creditExpiresAt: string | null; creditWithheld: boolean | null }[]) =>
      rows.map(row => [row.id, row.creditExpired, row.creditExpiresAt, row.creditWithheld]).sort();
    // The household's read matches the default service's and, for the bookings it paid for, the staff list's.
    const compare = async () => {
      const own = credit((await scoped.list(identity, query)).data);
      expect(own).toEqual(credit((await fallback.list(identity, query)).data));
      const staffRows = (await staffList.list({ gymId: f.gymId, userId: f.staffUser.id, roles: ['owner'] },
        { from: '2027-03-01T00:00:00Z', to: '2027-03-31T00:00:00Z' })).data.filter(row => row.memberId !== f.outsider.id);
      expect(own).toEqual(credit(staffRows));
      return own;
    };
    expect(await compare()).toContainEqual([refunded.id, false, expiry.toISOString(), true]);
    // The lots expire; one credit comes back before then, one is kept by a late cancellation, one by its refunded pack,
    // one lapses, and the gym's cancellation of one more grants a fresh credit, so it reads as returned.
    const granted = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(168)), endsAt: new Date(lessonStart.getTime() + hours(169)) }, expiry);
    const actor = { kind: 'staff', userId: f.staffUser.id } as const;
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: returned.id, by: 'staff', actor });
    f.clock.set(new Date(lessonStart.getTime() - hours(2)));
    for (const [booking, by] of [[late, 'staff'], [refunded, 'gym'], [lapsed, 'staff'], [granted, 'gym']] as const)
      await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: booking.id, by, actor });
    const after = await compare();
    expect(after).toContainEqual([lapsed.id, true, expiry.toISOString(), false]);
    expect(after).toContainEqual([granted.id, false, expiry.toISOString(), false]);
    expect(await f.read.booking(granted.id)).toMatchObject({ cancelReturned: true });
    expect(after).toContainEqual([late.id, false, expiry.toISOString(), false]);
    expect(after).toContainEqual([refunded.id, false, expiry.toISOString(), false]);
    expect(after).toContainEqual([usable.id, false, null, false]);
    expect(after).toContainEqual([invoiced.id, false, null, false]);
  });
  it('doesn\'t read as expired for a credit returned before its pack expired', async () => {
    const f = await cancelFixture(db), robin = await f.creditBooking({}, new Date(fixtureNow.getTime() + hours(1)));
    await send(server(f, staff(f, 'owner')), 'POST', `/api/privates/bookings/${robin.id}/cancel`, { by: 'staff', revision: robin.revision });
    f.clock.set(new Date(fixtureNow.getTime() + hours(23)));
    const rows = await read(await server(f, staff(f, 'owner')).request(privatesListContracts.list.path + range));
    expect(byId(rows, robin.id)).toMatchObject({ status: 'cancelled', cancelReturned: true, creditExpired: false });
  });
});

describe('private lesson portal routes', () => {
  it('lists only the login\'s household members, and the invoice only to the payer', async () => {
    const f = await cancelFixture(db), robin = await f.invoiceBooking('open');
    const kim = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id });
    const outsider = await f.creditBooking({ memberId: f.outsider.id, householdId: f.otherHome.id });
    const own = await server(f, payer(f)).request('/api/portal/privates/bookings');
    const body = await own.json() as { householdId: string; data: { id: string; invoiceId: string | null }[] };
    expect(body.householdId).toBe(f.home.id);
    expect(body.data.map(row => row.id).sort()).toEqual([robin.id, kim.id].sort());
    expect(body.data.find(row => row.id === robin.id)?.invoiceId).toBe(robin.invoiceId);
    expect(portalPrivatesListContracts.list.response.safeParse(body).success).toBe(true);
    const member = await (await server(f, sibling(f)).request('/api/portal/privates/bookings')).json() as typeof body;
    expect(member.data.map(row => row.id)).toEqual([kim.id]);
    expect((await server(f, sibling(f)).request(`/api/portal/privates/bookings?memberId=${f.member.id}`)).status).toBe(404);
    expect(await ids(await server(f, payer(f)).request(`/api/portal/privates/bookings?memberId=${f.sibling.id}`))).toEqual([kim.id]);
    expect(await ids(await server(f, otherPayer(f)).request('/api/portal/privates/bookings'))).toEqual([outsider.id]);
    expect((await server(f, otherPayer(f)).request(`/api/portal/privates/bookings?memberId=${f.member.id}`)).status).toBe(404);
  });
  it('lets the booker cancel before the cutoff with the outcome, and never another household\'s booking', async () => {
    const f = await cancelFixture(db), robin = await f.creditBooking(), kim = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id });
    const path = (id: string) => `/api/portal/privates/bookings/${id}/cancel`;
    expect((await send(server(f, otherPayer(f)), 'POST', path(robin.id), undefined, f.otherHome.id)).status).toBe(404);
    expect((await send(server(f, sibling(f)), 'POST', path(robin.id), undefined, f.home.id)).status).toBe(404);
    expect((await send(server(f, payer(f)), 'POST', path(robin.id))).status).toBe(409);
    const response = await send(server(f, payer(f)), 'POST', path(robin.id), undefined, f.home.id);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ householdId: f.home.id, data: { outcome: 'returned', booking: { id: robin.id, status: 'cancelled', cancelReturned: true } } });
    expect(portalPrivatesListContracts.cancel.response.safeParse(body).success).toBe(true);
    expect(await f.read.audits('privates.booking.cancelled')).toMatchObject([{ actorUserId: f.payerUser.id, after: { by: 'booker' } }]);
    f.clock.set(new Date(lessonStart.getTime() - hours(10)));
    const late = await send(server(f, sibling(f)), 'POST', path(kim.id), undefined, f.home.id);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { details: { reason: ['past_cutoff'] } } });
    expect((await f.read.booking(kim.id)).status).toBe('confirmed');
  });
  it('confirms the booking through the household scope before cancelling, and answers from that read', async () => {
    const f = await cancelFixture(db), robin = await f.creditBooking(), kim = await f.creditBooking({ memberId: f.sibling.id, instructorId: f.otherInstructor.id });
    const calls: string[] = [];
    // The household scope as the portal reads it, except that Robin's booking is missing from it.
    const householdScope = ((identity, fn) => db.forHousehold(identity, queries => fn({ ...queries,
      privateBooking: async (id, memberIds) => {
        calls.push('household');
        return id === robin.id ? null : queries.privateBooking(id, memberIds);
      } }))) as typeof db.forHousehold;
    const cancellation = { ...f.cancellation, cancel: async (...input: Parameters<typeof f.cancellation.cancel>) => {
      calls.push('cancel');
      return f.cancellation.cancel(...input);
    } };
    const app = server(f, payer(f), ['privates'], { householdScope, cancellation: () => cancellation });
    const path = (id: string) => `/api/portal/privates/bookings/${id}/cancel`;
    expect((await send(app, 'POST', path(robin.id), undefined, f.home.id)).status).toBe(404);
    expect(calls).toEqual(['household']);
    expect((await f.read.booking(robin.id)).status).toBe('confirmed');
    const response = await send(app, 'POST', path(kim.id), undefined, f.home.id);
    expect(response.status).toBe(200);
    expect(calls).toEqual(['household', 'household', 'cancel']);
    const body = await response.json();
    expect(body).toMatchObject({ data: { outcome: 'returned', booking: { id: kim.id, memberFirstName: 'Kim', instructorDisplayName: 'Sam Coach',
      status: 'cancelled', cancelReturned: true, revision: kim.revision + 1 } } });
    expect(portalPrivatesListContracts.cancel.response.safeParse(body).success).toBe(true);
  });
  it('shows no price or payment of a lesson another household paid for, in the list and the cancel answer', async () => {
    // Booked and paid by the other household before Robin moved in.
    const f = await cancelFixture(db), moved = await f.creditBooking({ householdId: f.otherHome.id });
    const blank = { payment: null, amountCents: null, currency: null, invoiceId: null };
    const list = await (await server(f, payer(f)).request('/api/portal/privates/bookings')).json() as { data: { id: string }[] };
    expect(list.data).toMatchObject([{ id: moved.id, ...blank }]);
    expect(portalPrivatesListContracts.list.response.safeParse(list).success).toBe(true);
    const response = await send(server(f, payer(f)), 'POST', `/api/portal/privates/bookings/${moved.id}/cancel`, undefined, f.home.id);
    const body = await response.json();
    // The credit came back, but this household reads only that the lesson is cancelled.
    expect(body).toMatchObject({ data: { outcome: 'cancelled', booking: { id: moved.id, status: 'cancelled', ...blank } } });
    expect(portalPrivatesListContracts.cancel.response.safeParse(body).success).toBe(true);
    expect((await f.read.audits('privates.booking.cancelled'))[0]).toMatchObject({ after: { outcome: 'returned' } });
    // Staff still see what was paid.
    const staffView = await (await call(server(f, staff(f, 'owner')), 'get', moved.id)).json();
    expect(staffView).toMatchObject({ data: { id: moved.id, payment: 'credit', currency: moved.currency, amountCents: moved.amountCents } });
  });
  it('answers only cancelled for an invoiced lesson another household paid for, and the payer\'s own outcome otherwise', async () => {
    const f = await cancelFixture(db), path = (id: string) => `/api/portal/privates/bookings/${id}/cancel`;
    // The other household books Mo's lesson and is invoiced for it; then Mo moves to the payer's household.
    const mover = await f.factory('members', f.gymId, { householdId: f.otherHome.id, firstName: 'Mo', lastName: 'Ved' });
    const moved = await f.invoiceBooking('open', { memberId: mover.id, householdId: f.otherHome.id });
    await db.forGym(f.gymId, tx => tx.update(members).set({ householdId: f.home.id }).where(eq(members.id, mover.id)));
    const response = await send(server(f, payer(f)), 'POST', path(moved.id), undefined, f.home.id);
    expect(response.status).toBe(200);
    const body = await response.json() as { data: { outcome: string } };
    expect(body).toMatchObject({ data: { outcome: 'cancelled', booking: { id: moved.id, status: 'cancelled', payment: null, invoiceId: null } } });
    expect(portalPrivatesListContracts.cancel.response.safeParse(body).success).toBe(true);
    // The cancellation itself still voided the other household's invoice; only the answer is neutral.
    expect((await f.read.audits('privates.booking.cancelled'))[0]).toMatchObject({ after: { outcome: 'voided' } });
    // The household that paid for its own lessons still reads what the cancel did: an open invoice voided, a paid one refunded.
    const open = await f.invoiceBooking('open', { instructorId: f.otherInstructor.id });
    const paid = await f.invoiceBooking('paid', { memberId: f.sibling.id, startsAt: new Date(lessonStart.getTime() + hours(3)),
      endsAt: new Date(lessonStart.getTime() + hours(4)) });
    expect(await (await send(server(f, payer(f)), 'POST', path(open.id), undefined, f.home.id)).json())
      .toMatchObject({ data: { outcome: 'voided', booking: { id: open.id, payment: 'invoice', invoiceId: open.invoiceId } } });
    expect(await (await send(server(f, payer(f)), 'POST', path(paid.id), undefined, f.home.id)).json())
      .toMatchObject({ data: { outcome: 'refunded', booking: { id: paid.id, payment: 'invoice', invoiceId: paid.invoiceId } } });
  });
  it('answers only cancelled to a login that can\'t read invoices for its own invoiced lessons, and the payer what the cancel did', async () => {
    const f = await cancelFixture(db), path = (id: string) => `/api/portal/privates/bookings/${id}/cancel`;
    const at = (hour: number) => ({ startsAt: new Date(lessonStart.getTime() + hours(hour)), endsAt: new Date(lessonStart.getTime() + hours(hour + 1)) });
    // Kim, an adult member who isn't the payer, cancels an open-invoice lesson and a paid one, then a credit one.
    const open = await f.invoiceBooking('open', { memberId: f.sibling.id });
    const paid = await f.invoiceBooking('paid', { memberId: f.sibling.id, ...at(3) });
    const credit = await f.creditBooking({ memberId: f.sibling.id, ...at(6) });
    for (const booking of [open, paid]) {
      const response = await send(server(f, sibling(f)), 'POST', path(booking.id), undefined, f.home.id);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ data: { outcome: 'cancelled', booking: { id: booking.id, status: 'cancelled', payment: 'invoice', invoiceId: null } } });
      expect(portalPrivatesListContracts.cancel.response.safeParse(body).success).toBe(true);
    }
    // The cancellations themselves voided the open invoice and refunded the paid one; only the answer is neutral.
    expect((await f.read.audits('privates.booking.cancelled')).map(row => row.after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'voided' }), expect.objectContaining({ outcome: 'refunded' })]));
    // A credit says nothing about an invoice: the same login reads that it came back.
    expect(await (await send(server(f, sibling(f)), 'POST', path(credit.id), undefined, f.home.id)).json())
      .toMatchObject({ data: { outcome: 'returned', booking: { id: credit.id, status: 'cancelled' } } });
    // The payer, who reads the invoices, still reads what the cancel did for Kim's lessons.
    const payerOpen = await f.invoiceBooking('open', { memberId: f.sibling.id, ...at(9) });
    const payerPaid = await f.invoiceBooking('paid', { memberId: f.sibling.id, ...at(12) });
    expect(await (await send(server(f, payer(f)), 'POST', path(payerOpen.id), undefined, f.home.id)).json())
      .toMatchObject({ data: { outcome: 'voided', booking: { id: payerOpen.id, invoiceId: payerOpen.invoiceId } } });
    expect(await (await send(server(f, payer(f)), 'POST', path(payerPaid.id), undefined, f.home.id)).json())
      .toMatchObject({ data: { outcome: 'refunded', booking: { id: payerPaid.id, invoiceId: payerPaid.invoiceId } } });
  });
  it('reads the one booking with a single household query, however many the household has', async () => {
    const f = await cancelFixture(db), target = await f.creditBooking();
    // 300 later lessons, all listed before the target, latest start first.
    for (let start = 0; start < 300; start += 50) await Promise.all(Array.from({ length: 50 }, (_, index) => f.booking({
      startsAt: new Date(lessonStart.getTime() + hours(2 * (start + index + 1))), endsAt: new Date(lessonStart.getTime() + hours(2 * (start + index + 1) + 1)) })));
    const calls: string[] = [];
    const householdScope = ((identity, fn) => db.forHousehold(identity, queries => fn({ ...queries,
      privateBooking: async (...input: Parameters<typeof queries.privateBooking>) => { calls.push('privateBooking'); return queries.privateBooking(...input); },
      privateBookingPage: async (...input: Parameters<typeof queries.privateBookingPage>) => { calls.push('privateBookingPage'); return queries.privateBookingPage(...input); },
    }))) as typeof db.forHousehold;
    const app = server(f, payer(f), ['privates'], { householdScope });
    const path = (id: string) => `/api/portal/privates/bookings/${id}/cancel`;
    expect((await send(app, 'POST', path(uuidv7()), undefined, f.home.id)).status).toBe(404);
    expect(calls).toEqual(['privateBooking']);
    const response = await send(app, 'POST', path(target.id), undefined, f.home.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { outcome: 'returned', booking: { id: target.id, status: 'cancelled' } } });
    expect(calls).toEqual(['privateBooking', 'privateBooking']);
  });
});
