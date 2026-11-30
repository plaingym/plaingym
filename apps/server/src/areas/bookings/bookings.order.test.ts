// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { classBookings, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createSmsPhoneDigest, FakeSms } from '../../infra/sms/index.js';
import { createBookingService, type BookingNoticeChannel } from './bookings.js';
import { createBookingDelivery } from './bookings.delivery.js';
import { createBookingJobs } from './bookings.jobs.js';
import { createGymSettingsAccessor } from '../settings/settings.js';

// Two app processes share one database; the second one's clock runs ten minutes behind the first's.
const db = useTestDatabase(), factory = createFactories(db), phone = '+12025550123', skew = 10 * 60_000;

async function fixture(behind = skew) {
  const gymId = uuidv7(), ahead = new TestClock('2026-11-10T12:00:00Z'), late = new TestClock(new Date(ahead.now().getTime() - behind));
  await factory('gyms', gymId, { name: 'Cedar Gym', settings: { address: { country: 'US' } }, timezone: 'America/New_York',
    memberEmailsEnabled: true, memberSmsEnabled: true });
  const user = await factory('authUser', gymId);
  const home = await factory('households', gymId, { email: 'parent@example.test', phone, phoneE164: phone,
    smsNoticesConsentAt: ahead.now(), smsNoticesConsentSource: 'staff' });
  const member = () => factory('members', gymId, { householdId: home.id, firstName: 'Mia', lastName: 'Rivera', email: null, status: 'active' });
  const child = await member();
  const session = await factory('classSessions', gymId, { name: 'Evening practice', capacity: 1,
    startsAt: new Date('2026-11-11T00:30:00Z'), endsAt: new Date('2026-11-11T01:30:00Z') });
  const email = new FakeEmail(), sms = new FakeSms(), jobs = new FakeJobs(ahead);
  const resolver = { resolve: vi.fn(async (id: string) => ({ gymId: id, name: 'Cedar Gym', sms })),
    status: async () => ({ source: 'gym' as const, unreadable: false }), configured: async () => true };
  const delivery = createBookingDelivery({ scope: db.forGym, clock: ahead, jobs, settings: createGymSettingsAccessor({ scope: db.forGym }),
    mailer: vi.fn(async () => email), sms: { resolver, phoneDigest: createSmsPhoneDigest('booking-order-test') } });
  createServerRegistry({ jobs: createBookingJobs(() => delivery) }).registerJobs(jobs, new Set());
  const first = createBookingService({ scope: db.forGym, clock: ahead }), second = createBookingService({ scope: db.forGym, clock: late });
  const actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const book = (service: typeof first, memberId = child.id, sessionId = session.id) =>
    service.book(actor, { memberId, sessionId, allowWaitlist: true }).then(result => result.booking);
  const cancel = (service: typeof first, id: string, note: string, channels: BookingNoticeChannel[] = ['email', 'sms']) =>
    service.cancel(actor, id, undefined, { channels, note, enqueue: delivery.enqueueCancelNotice });
  const drain = async () => { for (let n = 0; n < 20 && await jobs.runNext(); n++); };
  const createdAt = async (id: string) => (await db.forGym(gymId, tx => tx.select({ createdAt: classBookings.createdAt })
    .from(classBookings).where(eq(classBookings.id, id))))[0]!.createdAt.getTime();
  return { gymId, ahead, late, member, session, first, second, book, cancel, drain, createdAt, email, sms, jobs };
}

it('orders a replacement booking written by a process whose clock is behind after the booking it replaces', async () => {
  const f = await fixture();
  const original = await f.book(f.first);
  await f.cancel(f.first, original.id, 'Note for the first booking.');
  const replacement = await f.book(f.second);
  expect(replacement).toMatchObject({ status: 'booked' }); expect(replacement.id).not.toBe(original.id);
  // Moved past the later clock by 1 ms, not to the behind clock's now.
  expect(await f.createdAt(replacement.id)).toBe(await f.createdAt(original.id) + 1);
  // The member holds an active replacement, so the first booking's notice is obsolete.
  await f.drain();
  expect(f.email.messages).toHaveLength(0); expect(f.sms.messages).toHaveLength(0);
  // Cancelling the replacement sends its own notice, since it is the member's latest booking.
  await f.cancel(f.second, replacement.id, 'Note for the replacement.');
  await f.drain();
  expect(f.email.messages).toHaveLength(1); expect(f.sms.messages).toHaveLength(1);
  expect(f.email.messages[0]!.text).toContain('Note for the replacement.');
});

it('sends only the later staff note when the two cancellations come from processes on different clocks', async () => {
  const f = await fixture();
  const original = await f.book(f.first);
  await f.cancel(f.first, original.id, 'Note A');
  const replacement = await f.book(f.second);
  await f.cancel(f.second, replacement.id, 'Note B');
  expect(await f.createdAt(replacement.id)).toBeGreaterThan(await f.createdAt(original.id));
  await f.drain();
  expect(f.email.messages).toHaveLength(1); expect(f.sms.messages).toHaveLength(1);
  expect(f.email.messages[0]!.text).toContain('Note B'); expect(f.email.messages[0]!.text).not.toContain('Note A');
});

it('serves the waitlist in the order its bookings were made across the two clocks', async () => {
  const f = await fixture();
  const [second, third] = [await f.member(), await f.member()];
  const held = await f.book(f.first), early = await f.book(f.second, second.id), late = await f.book(f.first, third.id);
  expect([early, late].map(row => [row.status, row.queueRank])).toEqual([['waitlisted', 1], ['waitlisted', 2]]);
  const times = [await f.createdAt(held.id), await f.createdAt(early.id), await f.createdAt(late.id)];
  expect(times[1]).toBe(times[0]! + 1); expect(times[2]).toBe(times[1]! + 1);
  await f.cancel(f.first, held.id, 'Freed place.', ['email']);
  await f.drain();
  const rows = await db.forGym(f.gymId, tx => tx.select({ id: classBookings.id, status: classBookings.status }).from(classBookings));
  expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({ [held.id]: 'cancelled', [early.id]: 'booked', [late.id]: 'waitlisted' });
});

it('records the clock\'s now when the processes agree', async () => {
  const f = await fixture(0), other = await f.member();
  const one = await f.book(f.first);
  expect(await f.createdAt(one.id)).toBe(f.ahead.now().getTime());
  f.ahead.advance(5_000); f.late.advance(5_000);
  const two = await f.book(f.second, other.id);
  expect(await f.createdAt(two.id)).toBe(f.late.now().getTime());
  expect(two.createdAt).toBe(f.ahead.now().toISOString());
});
