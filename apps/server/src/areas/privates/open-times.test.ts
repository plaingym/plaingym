// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { privateInstructors, privateLessonTypes, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { listOpenTimes, type OpenTimesInput } from './open-times.js';
import { privatesFixture } from './fixture.test-helper.js';

const database = useTestDatabase();
const wednesday = { weekday: 3, startMinute: 9 * 60, endMinute: 11 * 60 };
const now = new Date('2027-03-01T00:00:00Z');
const at = (iso: string) => new Date(iso);
type Fixture = Awaited<ReturnType<typeof privatesFixture>>;
async function open(f: Fixture, input: Partial<OpenTimesInput> & Pick<OpenTimesInput, 'from' | 'to'>) {
  const rules = await f.rules();
  return database.forGym(f.gymId, tx => listOpenTimes(tx, { gymId: f.gymId, lessonTypeId: f.type.id, now, rules, ...input }));
}
const starts = (times: Awaited<ReturnType<typeof open>>) => times.map(time => time.startsAt.toISOString());
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });

describe('open private lesson times', () => {
  it('offers starts at the window start plus whole steps while the lesson fits', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const day = { from: '2027-03-03', to: '2027-03-03' };
    expect(starts(await open(f, day))).toEqual(['2027-03-03T09:00:00.000Z', '2027-03-03T09:30:00.000Z', '2027-03-03T10:00:00.000Z']);
    await f.setRules({ privateStartStepMinutes: 60 });
    expect(starts(await open(f, day))).toEqual(['2027-03-03T09:00:00.000Z', '2027-03-03T10:00:00.000Z']);
    await f.setRules({ privateStartStepMinutes: 15 });
    expect(starts(await open(f, day))).toEqual(['09:00', '09:15', '09:30', '09:45', '10:00'].map(time => `2027-03-03T${time}:00.000Z`));
    await f.setRules({ privateStartStepMinutes: 30 });
    await expect(f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T09:15:00Z'), now })).rejects.toMatchObject(refused('time_unavailable'));
    expect(await f.bookings()).toEqual([]);
  });

  it('skips a wall time the clocks skip and takes the earlier of a repeated one, fitting by elapsed time', async () => {
    const f = await privatesFixture(database, { timezone: 'America/New_York', privateStartStepMinutes: 60 });
    const coach = await f.instructor('Robin', [{ weekday: 0, startMinute: 60, endMinute: 240 }]);
    expect(starts(await open(f, { from: '2027-03-14', to: '2027-03-14' }))).toEqual(['2027-03-14T06:00:00.000Z', '2027-03-14T07:00:00.000Z']);
    const autumn = new Date('2027-10-25T00:00:00Z');
    expect(starts(await open(f, { from: '2027-11-07', to: '2027-11-07', now: autumn })))
      .toEqual(['2027-11-07T05:00:00.000Z', '2027-11-07T07:00:00.000Z', '2027-11-07T08:00:00.000Z']);
    const { booking } = await f.reserve({ instructorId: coach.id, startsAt: at('2027-11-07T05:00:00Z'), now: autumn });
    expect(booking.endsAt).toEqual(at('2027-11-07T06:00:00Z'));
  });

  it('leaves out starts inside the notice or beyond the booking window unless notice is skipped', async () => {
    const f = await privatesFixture(database);
    const coach = await f.instructor('Robin', [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ ...wednesday, weekday })));
    const late = at('2027-03-02T23:00:00Z');
    // Twelve hours' notice from 23:00 starts at 11:00, after the window's last start.
    expect(await open(f, { from: '2027-03-03', to: '2027-03-03', now: late })).toEqual([]);
    await expect(f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z'), now: late })).rejects.toMatchObject(refused('time_unavailable'));
    expect(starts(await open(f, { from: '2027-03-03', to: '2027-03-03', now: at('2027-03-02T22:00:00Z') }))).toEqual(['2027-03-03T10:00:00.000Z']);
    expect(starts(await open(f, { from: '2027-03-03', to: '2027-03-03', now: late, skipNotice: true })))
      .toEqual(['2027-03-03T09:00:00.000Z', '2027-03-03T09:30:00.000Z', '2027-03-03T10:00:00.000Z']);
    expect((await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z'), now: late, skipNotice: true })).replayed).toBe(false);
    const window = { from: '2027-03-30', to: '2027-04-01' };
    expect(starts(await open(f, window)).map(time => time.slice(0, 10))).toEqual(['2027-03-30', '2027-03-30', '2027-03-30']);
    await expect(f.reserve({ instructorId: coach.id, startsAt: at('2027-03-31T09:00:00Z'), now })).rejects.toMatchObject(refused('time_unavailable'));
    expect(starts(await open(f, { ...window, skipNotice: true })).map(time => time.slice(0, 10)))
      .toEqual(['2027-03-30', '2027-03-30', '2027-03-30', '2027-03-31', '2027-03-31', '2027-03-31', '2027-04-01', '2027-04-01', '2027-04-01']);
    expect((await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-31T09:00:00Z'), now, skipNotice: true })).booking.status).toBe('confirmed');
  });

  it('blocks time off, coached scheduled classes and held or confirmed privates, and nothing cancelled or released', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const other = await f.instructor('Sam', [wednesday]);
    const day = { from: '2027-03-03', to: '2027-03-03', instructorId: coach.id };
    await f.factory('privateTimeOff', f.gymId, { instructorId: coach.id, startsAt: at('2027-03-03T09:15:00Z'), endsAt: at('2027-03-03T09:45:00Z') });
    await f.factory('classSessions', f.gymId, { coachId: coach.staffProfileId, startsAt: at('2027-03-03T10:30:00Z'), endsAt: at('2027-03-03T11:30:00Z') });
    await f.factory('classSessions', f.gymId, { coachId: other.staffProfileId, startsAt: at('2027-03-03T09:00:00Z'), endsAt: at('2027-03-03T11:00:00Z') });
    // Time off from 09:15 blocks 09:00 and 09:30; the class from 10:30 blocks 10:00.
    expect(starts(await open(f, day))).toEqual([]);
    for (const startsAt of ['2027-03-03T09:00:00Z', '2027-03-03T10:00:00Z'])
      await expect(f.reserve({ instructorId: coach.id, startsAt: at(startsAt), now })).rejects.toMatchObject(refused('time_unavailable'));
    expect(starts(await open(f, { ...day, instructorId: other.id }))).toEqual([]);

    const g = await privatesFixture(database), robin = await g.instructor('Robin', [wednesday]);
    const booking = (startsAt: string, status: string, extra: Record<string, unknown> = {}) => g.factory('privateBookings', g.gymId, {
      instructorId: robin.id, lessonTypeId: g.type.id, startsAt: at(startsAt), endsAt: new Date(at(startsAt).getTime() + 3_600_000), status, ...extra });
    await booking('2027-03-03T09:00:00Z', 'cancelled', { cancelledAt: now });
    await booking('2027-03-03T09:00:00Z', 'released');
    await g.factory('classSessions', g.gymId, { coachId: robin.staffProfileId, status: 'cancelled', startsAt: at('2027-03-03T09:00:00Z'), endsAt: at('2027-03-03T11:00:00Z') });
    const free = { from: '2027-03-03', to: '2027-03-03' };
    expect(starts(await open(g, free))).toEqual(['2027-03-03T09:00:00.000Z', '2027-03-03T09:30:00.000Z', '2027-03-03T10:00:00.000Z']);
    const invoice = await g.factory('invoices', g.gymId);
    // A hold past its expiry still holds the time until it is released.
    await booking('2027-03-03T09:30:00Z', 'held', { payment: 'checkout', invoiceId: invoice.id, householdId: invoice.householdId, holdExpiresAt: at('2027-02-28T00:00:00Z') });
    expect(starts(await open(g, free))).toEqual([]);
    await expect(g.reserve({ instructorId: robin.id, startsAt: at('2027-03-03T10:00:00Z'), now })).rejects.toMatchObject(refused('time_taken'));
    await expect(g.reserve({ instructorId: robin.id, startsAt: at('2027-03-03T09:00:00Z'), now })).rejects.toMatchObject(refused('time_taken'));
  });

  it('lists every free instructor at a start by name with their rate, leaving out inactive and untaught ones', async () => {
    const f = await privatesFixture(database);
    const zoe = await f.instructor('Zoe', [wednesday], 9000), ana = await f.instructor('Ana', [wednesday], 7000);
    const idle = await f.instructor('Idle', [wednesday]);
    await database.forGym(f.gymId, tx => tx.update(privateInstructors).set({ active: false }).where(eq(privateInstructors.id, idle.id)));
    const profile = await f.factory('staffProfiles', f.gymId, { displayName: 'Untaught' });
    const untaught = await f.factory('privateInstructors', f.gymId, { staffProfileId: profile.id });
    await f.factory('privateAvailabilityWindows', f.gymId, { instructorId: untaught.id, ...wednesday });
    const [first] = await open(f, { from: '2027-03-03', to: '2027-03-03' });
    expect(first).toEqual({ startsAt: at('2027-03-03T09:00:00Z'), instructors: [
      { instructorId: ana.id, displayName: 'Ana', amountCents: 7000, currency: 'USD' },
      { instructorId: zoe.id, displayName: 'Zoe', amountCents: 9000, currency: 'USD' }] });
    expect((await open(f, { from: '2027-03-03', to: '2027-03-03', instructorId: zoe.id }))[0]!.instructors.map(row => row.displayName)).toEqual(['Zoe']);
    await expect(f.reserve({ instructorId: idle.id, startsAt: at('2027-03-03T09:00:00Z'), now })).rejects.toMatchObject(refused('instructor_inactive'));
    await expect(f.reserve({ instructorId: untaught.id, startsAt: at('2027-03-03T09:00:00Z'), now })).rejects.toMatchObject(refused('not_taught'));
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, f.type.id)));
    expect(await open(f, { from: '2027-03-03', to: '2027-03-03' })).toEqual([]);
    await expect(f.reserve({ instructorId: ana.id, startsAt: at('2027-03-03T09:00:00Z'), now })).rejects.toMatchObject(refused('lesson_type_inactive'));
  });

  it('offers a window ending at midnight, and refuses ranges over 31 days and unknown lesson types', async () => {
    const f = await privatesFixture(database);
    await f.instructor('Robin', [{ weekday: 3, startMinute: 23 * 60, endMinute: 1440 }]);
    expect(starts(await open(f, { from: '2027-03-03', to: '2027-03-03' }))).toEqual(['2027-03-03T23:00:00.000Z']);
    expect(await open(f, { from: '2027-03-01', to: '2027-04-01', skipNotice: true })).toHaveLength(5);
    for (const range of [{ from: '2027-03-01', to: '2027-04-02' }, { from: '2027-03-02', to: '2027-03-01' }, { from: '2027-02-30', to: '2027-03-01' }])
      await expect(open(f, range)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(open(f, { from: '2027-03-01', to: '2027-03-01', lessonTypeId: uuidv7() })).rejects.toMatchObject({ code: 'not_found' });
    const other = await privatesFixture(database);
    await expect(open(f, { from: '2027-03-01', to: '2027-03-01', lessonTypeId: other.type.id })).rejects.toMatchObject({ code: 'not_found' });
  });
});
