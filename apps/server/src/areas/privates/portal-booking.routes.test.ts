// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { householdUsers, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { portalPrivatesBookingContracts as contracts, type PrivatePaymentMode } from '@plaingym/shared/contracts';
import { addDays, localDate } from '@plaingym/shared/time';
import { createApp } from '../../core/app.js';
import type { Principal } from '../../core/context.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createPortalAuthorization } from '../portal/auth.permissions.js';
import type { PrivateBookingService } from './booking.js';
import { bookingFixture, clearJobs, type BookingFixture } from './booking.fixture.test-helper.js';
import { backendPid, waitForWaiter } from './fixture.test-helper.js';
import { createPortalPrivateBooking, portalPayChoices, portalPrivateCheckout } from './portal-booking.js';
import { createPortalPrivateBookingRoutes } from './portal-booking.routes.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));

/**
 * The booking fixture's gym, with the student (the fixture's member, who has no membership) as the child of a payer login
 * in the same household, a sibling with a `member` login, and another household with its own payer login.
 */
async function portalFixture(options: { paymentMode?: PrivatePaymentMode; provider?: boolean } = {}) {
  const f = await bookingFixture(db, options);
  const parent = await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Pat', lastName: 'Student', email: 'payer@example.invalid' });
  const sibling = await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Kim', lastName: 'Student' });
  const otherHome = await f.factory('households', f.gymId, { billingDay: 1 });
  const outsider = await f.factory('members', f.gymId, { householdId: otherHome.id, firstName: 'Lou', lastName: 'Else' });
  const payerUser = await f.factory('authUser', f.gymId), siblingUser = await f.factory('authUser', f.gymId), otherUser = await f.factory('authUser', f.gymId);
  await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: payerUser.id, memberId: parent.id, scope: 'payer' });
  await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: siblingUser.id, memberId: sibling.id, scope: 'member' });
  await f.factory('householdUsers', f.gymId, { householdId: otherHome.id, userId: otherUser.id, memberId: outsider.id, scope: 'payer' });
  const principal = (userId: string, householdId: string, memberId: string, role: 'payer' | 'member'): Principal =>
    ({ kind: 'member', userId, scope: { gymId: f.gymId, householdId, memberId, role } });
  return { ...f, parent, sibling, otherHome, outsider,
    payer: principal(payerUser.id, f.home.id, parent.id, 'payer'),
    siblingLogin: principal(siblingUser.id, f.home.id, sibling.id, 'member'),
    otherPayer: principal(otherUser.id, otherHome.id, outsider.id, 'payer'),
    paymentKeys: options.provider ?? true };
}
type PortalFixture = Awaited<ReturnType<typeof portalFixture>>;

/** `keyCheck: false` leaves out the payment key check, as before the runtime passes it. */
function server(f: PortalFixture, principal: Principal, modules: readonly string[] = ['privates'], keyCheck = true,
  bookings: () => PrivateBookingService = f.booking) {
  const households = createMemberHouseholdContext(db.forGym);
  const service = createPortalPrivateBooking({ bookings, ...(keyCheck ? { paymentsConfigured: async () => f.paymentKeys } : {}), households,
    householdScope: db.forHousehold, scope: db.forGym, clock: f.clock });
  return createApp({ clock: f.clock, skipSetup: true, origin: 'http://localhost', contributions: { routes: createPortalPrivateBookingRoutes(() => service) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: f.timezone, enabledModules: new Set(modules) } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    authorize: createPortalAuthorization(households) });
}
type App = ReturnType<typeof server>;
const setStatus = (gymId: string, memberId: string, status: string) =>
  db.forGym(gymId, tx => tx.update(members).set({ status }).where(eq(members.id, memberId)));
const householdOf = (principal: Principal) => principal.kind === 'member' ? principal.scope.householdId : uuidv7();
const options = (app: App, memberId?: string) => app.request(contracts.options.path + (memberId ? '?memberId=' + memberId : ''));
function openTimes(app: App, f: BookingFixture, lessonTypeId = f.type.id) {
  const date = addDays(localDate(f.clock.now(), f.timezone), 2);
  return app.request(`${contracts.openTimes.path}?lessonTypeId=${lessonTypeId}&from=${date}&to=${date}`);
}
const book = (app: App, principal: Principal, body: unknown) => app.request(contracts.book.path, { method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-portal-household': householdOf(principal) }, body: JSON.stringify(body) });
/** A request without the staff request's `memberId`, which the portal reads from the login unless it names another member. */
const portalRequest = (f: PortalFixture, extra: Record<string, unknown> = {}) => ({ requestId: uuidv7(), lessonTypeId: f.type.id,
  instructorId: f.instructor.id, startsAt: f.startsAt().toISOString(), pay: 'gym', ...extra });
type BookAnswer = ReturnType<typeof contracts.book.response.parse>;

describe('portal private lesson booking', () => {
  it('books with a private credit: confirmed, one credit spent, no invoice and no Checkout', async () => {
    const f = await portalFixture();
    await f.grantCredits(2);
    const app = server(f, f.payer);
    const offered = await options(app, f.member.id);
    expect(offered.status, await offered.clone().text()).toBe(200);
    const read = contracts.options.response.parse(await offered.json());
    expect(read.householdId).toBe(f.home.id);
    expect(read.data.lessonTypes.map(type => [type.id, type.credits])).toEqual([[f.type.id, 2]]);
    expect(offered.headers.get('Cache-Control')).toBe('no-store');
    // The pack sale the credits came from has its own invoice; the booking adds none.
    const invoices = (await f.read()).invoices;
    const response = await book(app, f.payer, portalRequest(f, { memberId: f.member.id, pay: 'credit' }));
    expect(response.status, await response.clone().text()).toBe(201);
    const answer: BookAnswer = contracts.book.response.parse(await response.json());
    expect(answer.data.booking).toMatchObject({ memberId: f.member.id, status: 'confirmed', payment: 'credit', invoiceId: null });
    expect(answer.data.checkoutUrl).toBeUndefined();
    const state = await f.read();
    expect(state.invoices).toEqual(invoices);
    expect(f.sessions()).toEqual([]);
    expect(state.credits.map(entry => [entry.kind, entry.credits]).sort()).toEqual([['grant', 2], ['use', -1]]);
    expect(state.bookings[0]).toMatchObject({ bookedByKind: 'member', bookedBy: f.payer.kind === 'member' ? f.payer.userId : null });
    const after = contracts.options.response.parse(await (await options(app, f.member.id)).json());
    expect(after.data.lessonTypes[0]!.credits).toBe(1);
  });

  it('a payer books for their child; a member login can\'t book a sibling, and no household reaches another\'s member', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const payer = await book(server(f, f.payer), f.payer, portalRequest(f, { memberId: f.member.id }));
    expect(payer.status, await payer.clone().text()).toBe(201);
    expect(contracts.book.response.parse(await payer.json()).data.booking).toMatchObject({ memberId: f.member.id, status: 'confirmed', payment: 'invoice' });

    const sibling = server(f, f.siblingLogin);
    expect((await book(sibling, f.siblingLogin, portalRequest(f, { memberId: f.member.id, startsAt: f.startsAt(3).toISOString() }))).status).toBe(404);
    expect((await options(sibling, f.member.id)).status).toBe(404);
    // Household B can't reach household A's member, and household A can't reach B's.
    const other = server(f, f.otherPayer);
    expect((await book(other, f.otherPayer, portalRequest(f, { memberId: f.member.id, startsAt: f.startsAt(4).toISOString() }))).status).toBe(404);
    expect((await options(other, f.member.id)).status).toBe(404);
    expect((await book(server(f, f.payer), f.payer, portalRequest(f, { memberId: f.outsider.id, startsAt: f.startsAt(5).toISOString() }))).status).toBe(404);
    expect((await options(server(f, f.payer), f.outsider.id)).status).toBe(404);
    expect((await f.read()).bookings.map(row => row.memberId)).toEqual([f.member.id]);
  });

  it('a member login books for themselves and never sees the household\'s invoice', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const app = server(f, f.siblingLogin);
    const own = contracts.options.response.parse(await (await options(app)).json());
    expect(own.data).toMatchObject({ memberId: f.sibling.id, pay: ['gym'] });
    const response = await book(app, f.siblingLogin, portalRequest(f));
    expect(response.status, await response.clone().text()).toBe(201);
    const answer = contracts.book.response.parse(await response.json());
    expect(answer.data.booking).toMatchObject({ memberId: f.sibling.id, payment: 'invoice', invoiceId: null });
    expect((await f.read()).invoices).toHaveLength(1);
  });

  it('refuses a cancelled member with 404 in the options and the booking, and books a frozen one', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const app = server(f, f.payer), own = server(f, f.siblingLogin);
    await setStatus(f.gymId, f.member.id, 'cancelled');
    await setStatus(f.gymId, f.sibling.id, 'cancelled');
    const before = await f.read();
    // A payer for a cancelled child, and a member login whose own member is cancelled.
    expect((await options(app, f.member.id)).status).toBe(404);
    expect((await book(app, f.payer, portalRequest(f, { memberId: f.member.id }))).status).toBe(404);
    expect((await options(own)).status).toBe(404);
    expect((await book(own, f.siblingLogin, portalRequest(f, { startsAt: f.startsAt(3).toISOString() }))).status).toBe(404);
    expect(await f.read()).toEqual(before);

    await setStatus(f.gymId, f.member.id, 'frozen');
    expect(contracts.options.response.parse(await (await options(app, f.member.id)).json()).data.memberId).toBe(f.member.id);
    const frozen = await book(app, f.payer, portalRequest(f, { memberId: f.member.id }));
    expect(frozen.status, await frozen.clone().text()).toBe(201);
    expect(contracts.book.response.parse(await frozen.json()).data.booking).toMatchObject({ memberId: f.member.id, status: 'confirmed' });
  });

  it('books nothing, not even a replay, when the login\'s grant changes after the route checked it', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const first = portalRequest(f, { memberId: f.member.id });
    expect((await book(server(f, f.payer), f.payer, first)).status).toBe(201);
    const payerUser = f.payer.kind === 'member' ? f.payer.userId : '';
    // Each change lands after the route's own check and before the booking transaction locks the member, as a staff
    // change racing the request would.
    const changes = [
      // The payer login becomes the parent's own member login, so it no longer reaches the child.
      () => db.forGym(f.gymId, tx => tx.update(householdUsers).set({ scope: 'member', memberId: f.parent.id })
        .where(eq(householdUsers.userId, payerUser))),
      // The login is removed from the household.
      () => db.forGym(f.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.userId, payerUser))),
      // The child is cancelled.
      () => setStatus(f.gymId, f.member.id, 'cancelled'),
    ];
    for (const [index, change] of changes.entries()) {
      const service = f.booking();
      const racing = () => ({ ...service, book: async (...args: Parameters<typeof service.book>) => { await change(); return service.book(...args); } });
      const before = await f.read();
      // A new booking and the first request again: neither writes anything or answers with the first booking.
      for (const request of [portalRequest(f, { memberId: f.member.id, startsAt: f.startsAt(3 + index).toISOString() }), first]) {
        const response = await book(server(f, f.payer, ['privates'], true, racing), f.payer, request);
        expect(response.status, `change ${index}: ${await response.clone().text()}`).toBe(404);
        expect(await response.text()).not.toContain(before.bookings[0]!.id);
        await restore();
      }
      expect(await f.read(), `change ${index}`).toEqual(before);
    }

    /** Puts the payer's grant and the child's status back as the fixture made them. */
    async function restore() {
      await db.forGym(f.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.userId, payerUser)));
      await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: payerUser, memberId: f.parent.id, scope: 'payer' });
      await setStatus(f.gymId, f.member.id, f.member.status);
    }
  });

  it('books nothing for a portal identity that isn\'t the booking\'s own gym and acting login', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    if (f.payer.kind !== 'member') throw new Error('The payer is a portal login');
    const userId = f.payer.userId, identity = { gymId: f.gymId, householdId: f.payer.scope.householdId, userId };
    const before = await f.read();
    const cases: [MutationContext, PortalIdentity][] = [
      [{ gymId: f.gymId, actor: { kind: 'user', userId: uuidv7() } }, identity],
      [{ gymId: f.gymId, actor: { kind: 'system' } }, identity],
      [{ gymId: f.gymId, actor: { kind: 'user', userId } }, { ...identity, gymId: uuidv7() }],
    ];
    for (const [context, portal] of cases)
      await expect(f.booking().book(context, portalRequest(f, { memberId: f.member.id }), { kind: 'member', checkout: portalPrivateCheckout, portal }))
        .rejects.toMatchObject({ code: 'not_found' });
    expect(await f.read()).toEqual(before);
  });

  it('answers 404 and books nothing when the member moves to another household while the booking waits for the member', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const before = await f.read();
    // The move holds the member's row until the booking has read the old household and waits for the member lock.
    const locked = Promise.withResolvers<number>(), gate = Promise.withResolvers<void>();
    const move = db.forGym(f.gymId, async tx => {
      await tx.update(members).set({ householdId: f.otherHome.id }).where(eq(members.id, f.member.id));
      locked.resolve(await backendPid(tx));
      await gate.promise;
    });
    const holder = await locked.promise;
    const booking = book(server(f, f.payer), f.payer, portalRequest(f, { memberId: f.member.id }));
    try { await waitForWaiter(db, holder); } finally { gate.resolve(); }
    await move;
    const response = await booking;
    expect(response.status, await response.clone().text()).toBe(404);
    expect(await f.read()).toEqual(before);
  });

  it('online with billing live answers the Checkout and holds the time; the same request again returns it', async () => {
    const f = await portalFixture({ paymentMode: 'online' });
    const app = server(f, f.payer);
    expect(contracts.options.response.parse(await (await options(app, f.member.id)).json()).data.pay).toEqual(['online']);
    const body = portalRequest(f, { memberId: f.member.id, pay: 'online' });
    const response = await book(app, f.payer, body);
    expect(response.status, await response.clone().text()).toBe(201);
    const answer = contracts.book.response.parse(await response.json());
    expect(answer.data.booking).toMatchObject({ status: 'held', payment: 'checkout' });
    expect(answer.data.checkoutUrl).toMatch(/^https:\/\//);
    expect(answer.data.booking.invoiceId).not.toBeNull();
    expect(f.sessions()).toHaveLength(1);
    const session = f.sessions()[0] as { success_url?: string; cancel_url?: string };
    expect(session.success_url).toContain('/portal/privates');
    expect(session.cancel_url).toContain('/portal/privates/book');
    const again = await book(app, f.payer, body);
    expect(again.status).toBe(200);
    expect(contracts.book.response.parse(await again.json()).data.booking.id).toBe(answer.data.booking.id);
    // At the gym is refused while the gym takes payment online and billing is live.
    const atGym = await book(app, f.payer, portalRequest(f, { memberId: f.member.id, startsAt: f.startsAt(3).toISOString() }));
    expect(atGym.status).toBe(409);
  });

  it('mode at the gym books confirmed with an open invoice, for a member with no membership', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const app = server(f, f.payer);
    expect(contracts.options.response.parse(await (await options(app, f.member.id)).json()).data.pay).toEqual(['gym']);
    expect((await book(app, f.payer, portalRequest(f, { memberId: f.member.id, pay: 'online' }))).status).toBe(409);
    const response = await book(app, f.payer, portalRequest(f, { memberId: f.member.id, startsAt: f.startsAt(3).toISOString() }));
    expect(response.status, await response.clone().text()).toBe(201);
    const answer = contracts.book.response.parse(await response.json());
    expect(answer.data.booking).toMatchObject({ status: 'confirmed', payment: 'invoice' });
    const [invoice] = (await f.read()).invoices;
    expect(invoice).toMatchObject({ id: answer.data.booking.invoiceId, status: 'open', householdId: f.home.id });
    expect(f.sessions()).toEqual([]);
  });

  it('offers what the payment rule and billing allow', async () => {
    for (const [mode, provider, pay] of [['online_or_gym', true, ['online', 'gym']], ['online', false, ['gym']], ['online_or_gym', false, ['gym']]] as const) {
      const f = await portalFixture({ paymentMode: mode, provider });
      expect(contracts.options.response.parse(await (await options(server(f, f.payer), f.member.id)).json()).data.pay, `${mode} ${provider}`).toEqual(pay);
    }
    expect(portalPayChoices({ paymentMode: 'online' }, true)).toEqual(['online']);
    // Without the key check the rule decides while billing is on, and an online request without keys is booked at the gym.
    const f = await portalFixture({ paymentMode: 'online', provider: false }), app = server(f, f.payer, ['privates'], false);
    expect(contracts.options.response.parse(await (await options(app, f.member.id)).json()).data.pay).toEqual(['online']);
    const response = await book(app, f.payer, portalRequest(f, { memberId: f.member.id, pay: 'online' }));
    expect(response.status, await response.clone().text()).toBe(201);
    const answer = contracts.book.response.parse(await response.json());
    expect(answer.data.booking).toMatchObject({ status: 'confirmed', payment: 'invoice' });
    expect(answer.data.checkoutUrl).toBeUndefined();
    await f.setRules({ billingEnabled: false });
    expect(contracts.options.response.parse(await (await options(app, f.member.id)).json()).data.pay).toEqual(['gym']);
  });

  it('lists open times inside the notice only and refuses a time just taken', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    await f.setRules({ privateMinNoticeHours: 72 });
    const app = server(f, f.payer);
    const early = contracts.openTimes.response.parse(await (await openTimes(app, f)).json());
    expect(early.data).toEqual([]);
    await f.setRules({ privateMinNoticeHours: 12 });
    const listed = await openTimes(app, f);
    expect(listed.status, await listed.clone().text()).toBe(200);
    const times = contracts.openTimes.response.parse(await listed.json()).data;
    expect(times.map(time => time.startsAt)).toContain(f.startsAt().toISOString());
    expect(times[0]!.instructors).toEqual([{ instructorId: f.instructor.id, displayName: 'Ana Coach', amountCents: 8000, currency: 'USD' }]);
    expect((await book(app, f.payer, portalRequest(f, { memberId: f.member.id }))).status).toBe(201);
    const taken = await book(server(f, f.siblingLogin), f.siblingLogin, portalRequest(f));
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: { details: { reason: ['time_taken'] } } });
    const after = contracts.openTimes.response.parse(await (await openTimes(app, f)).json()).data;
    expect(after.map(time => time.startsAt)).not.toContain(f.startsAt().toISOString());
  });

  it('answers 404 on every route while private lessons are off', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    const app = server(f, f.payer, []);
    expect((await options(app, f.member.id)).status).toBe(404);
    expect((await openTimes(app, f)).status).toBe(404);
    expect((await book(app, f.payer, portalRequest(f, { memberId: f.member.id }))).status).toBe(404);
    expect((await f.read()).bookings).toEqual([]);
  });

  it('answers 404 for another gym\'s lesson type, instructor or member', async () => {
    const f = await portalFixture({ paymentMode: 'gym' }), other = await bookingFixture(db, { paymentMode: 'gym' });
    const app = server(f, f.payer);
    expect((await openTimes(app, f, other.type.id)).status).toBe(404);
    expect((await options(app, other.member.id)).status).toBe(404);
    for (const foreign of [{ lessonTypeId: other.type.id }, { instructorId: other.instructor.id }, { memberId: other.member.id }]) {
      const response = await book(app, f.payer, portalRequest(f, { memberId: f.member.id, ...foreign }));
      expect(response.status, JSON.stringify(foreign)).toBe(404);
    }
    expect((await f.read()).bookings).toEqual([]);
    expect((await other.read()).bookings).toEqual([]);
  });

  it('refuses staff and anonymous callers, and a write naming another household', async () => {
    const f = await portalFixture({ paymentMode: 'gym' });
    for (const principal of [{ kind: 'anonymous' }, { kind: 'staff', gymId: f.gymId, userId: f.staff.id, roles: ['owner'] }] as Principal[]) {
      const app = server(f, principal);
      for (const response of [await options(app, f.member.id), await openTimes(app, f), await book(app, principal, portalRequest(f, { memberId: f.member.id }))])
        expect([401, 403, 404], principal.kind).toContain(response.status);
    }
    const stale = await server(f, f.payer).request(contracts.book.path, { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-portal-household': f.otherHome.id },
      body: JSON.stringify(portalRequest(f, { memberId: f.member.id })) });
    expect(stale.status).toBe(409);
    expect((await f.read()).bookings).toEqual([]);
  });
});
