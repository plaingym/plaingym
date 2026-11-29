// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, privateBookings, privateInstructorRates, privateLessonTypeTaxRates, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { createPrivatesCatalogService, lessonTypeCreated, lessonTypeUpdated } from './catalog.js';
import { createPrivateInstructorService } from './instructors.js';
import { listOpenTimes } from './open-times.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-10T12:00:00Z');
async function fixture(currency = 'CAD') {
  const gymId = uuidv7(); await factory('gyms', gymId, { currency, privateLessonsEnabled: true });
  const user = await factory('authUser', gymId), tax = await factory('taxRates', gymId);
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const service = createPrivatesCatalogService({ scope: db.forGym, clock, settings: createGymSettingsAccessor({ scope: db.forGym }) });
  const staff = createPrivateInstructorService({ scope: db.forGym, clock });
  async function instructor(displayName: string) {
    const profile = await factory('staffProfiles', gymId, { displayName });
    return { profile, ...await staff.set(context, profile.id, { active: true }) };
  }
  const ana = await instructor('Ana'), sam = await instructor('Sam');
  return { gymId, tax, context, service, staff, instructor, ana, sam };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const create = (f: Fixture, extra: object = {}) => f.service.create(f.context, { name: 'One-to-one', durationMinutes: 60,
  taxRateIds: [f.tax.id], instructors: [{ instructorId: f.sam.id, amountCents: 9000 }, { instructorId: f.ana.id, amountCents: 8000 }], ...extra });
const rates = (f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(privateInstructorRates));

describe('private lesson types', () => {
  it('creates, edits, archives and restores a type with two instructors, auditing each change', async () => {
    const f = await fixture(), type = await create(f, { description: '  ' });
    expect(type).toEqual({ id: type.id, name: 'One-to-one', description: null, durationMinutes: 60, active: true, taxRateIds: [f.tax.id],
      currency: 'CAD', revision: 1, instructors: [{ instructorId: f.ana.id, displayName: 'Ana', amountCents: 8000 },
        { instructorId: f.sam.id, displayName: 'Sam', amountCents: 9000 }] });
    const edited = await f.service.update(f.context, type.id, { revision: 1, name: 'Private', durationMinutes: 30, description: 'Half an hour',
      taxRateIds: [], instructors: [{ instructorId: f.ana.id, amountCents: 8500 }, { instructorId: f.sam.id, amountCents: 9000 }] });
    expect(edited).toMatchObject({ revision: 2, name: 'Private', durationMinutes: 30, description: 'Half an hour', taxRateIds: [],
      instructors: [{ instructorId: f.ana.id, amountCents: 8500 }, { instructorId: f.sam.id, amountCents: 9000 }] });
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateLessonTypeTaxRates))).toEqual([]);
    const archived = await f.service.update(f.context, type.id, { revision: 2, active: false });
    expect(archived).toMatchObject({ active: false, revision: 3, instructors: edited.instructors });
    expect((await f.service.list(f.gymId, { active: 'true' })).data).toEqual([]);
    expect((await f.service.list(f.gymId, {})).data).toEqual([archived]);
    const restored = await f.service.update(f.context, type.id, { revision: 3, active: true });
    expect(await f.service.get(f.gymId, type.id)).toEqual(restored);
    expect(restored).toMatchObject({ active: true, revision: 4 });
    const events = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, type.id)));
    expect(events.map(event => event.action)).toEqual([lessonTypeCreated, lessonTypeUpdated, lessonTypeUpdated, lessonTypeUpdated]);
    for (const event of events) expect(event).toMatchObject({ actorKind: 'user', actorUserId: f.context.actor.userId, targetType: 'private_lesson_type' });
    expect(events[0]).toMatchObject({ before: null, after: type });
    expect(events[1]).toMatchObject({ before: type, after: edited });
    expect(events[3]).toMatchObject({ before: archived, after: restored });
  });

  it('refuses bad lengths and prices, inactive tax rates and stale revisions', async () => {
    const f = await fixture();
    for (const durationMinutes of [10, 250, 50]) await expect(create(f, { durationMinutes })).rejects.toMatchObject({ name: 'ZodError' });
    await expect(create(f, { instructors: [{ instructorId: f.ana.id, amountCents: -1 }] })).rejects.toMatchObject({ name: 'ZodError' });
    const iceland = await fixture('ISK');
    await expect(create(iceland, { instructors: [{ instructorId: iceland.ana.id, amountCents: 150 }] })).rejects.toMatchObject({ code: 'invalid_request' });
    const type = await create(iceland, { instructors: [{ instructorId: iceland.ana.id, amountCents: 1500 }] });
    await expect(iceland.service.update(iceland.context, type.id, { revision: 1, instructors: [{ instructorId: iceland.ana.id, amountCents: 1550 }] }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    const archivedTax = await factory('taxRates', f.gymId, { active: false });
    await expect(create(f, { taxRateIds: [archivedTax.id] })).rejects.toMatchObject({ code: 'conflict', details: { reason: ['tax_rate_inactive'] } });
    const ok = await create(f);
    await expect(f.service.update(f.context, ok.id, { revision: 1, taxRateIds: [archivedTax.id] }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['tax_rate_inactive'] } });
    await f.service.update(f.context, ok.id, { revision: 1, name: 'Fresh' });
    await expect(f.service.update(f.context, ok.id, { revision: 1, name: 'Stale' })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    // An outdated screen hears that it is outdated, not a rule about what it sent.
    await expect(f.service.update(f.context, ok.id, { revision: 1, taxRateIds: [archivedTax.id] })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    expect((await f.service.get(f.gymId, ok.id)).name).toBe('Fresh');
  });

  it('removing an instructor deletes their rate and leaves a booked lesson at its price', async () => {
    const f = await fixture(), type = await create(f);
    const home = await factory('households', f.gymId), member = await factory('members', f.gymId, { householdId: home.id });
    const booking = await factory('privateBookings', f.gymId, { memberId: member.id, householdId: home.id, instructorId: f.sam.id,
      lessonTypeId: type.id, amountCents: 9000, currency: 'CAD' });
    const edited = await f.service.update(f.context, type.id, { revision: 1, instructors: [{ instructorId: f.ana.id, amountCents: 8000 }] });
    expect(edited.instructors.map(row => row.instructorId)).toEqual([f.ana.id]);
    expect((await rates(f)).map(row => row.instructorId)).toEqual([f.ana.id]);
    const [kept] = await db.forGym(f.gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, booking.id)));
    expect(kept).toMatchObject({ status: 'confirmed', amountCents: 9000, instructorId: f.sam.id, revision: booking.revision });
    // A price change or archiving the type doesn't touch the booking either.
    await f.service.update(f.context, type.id, { revision: 2, active: false, instructors: [{ instructorId: f.ana.id, amountCents: 100 }] });
    const [after] = await db.forGym(f.gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, booking.id)));
    expect(after).toEqual(kept);
  });

  it('an instructor who stopped teaching keeps their rate but gets no new one, and offers no times', async () => {
    const f = await fixture(), type = await create(f);
    await f.staff.set(f.context, f.sam.profile.id, { active: false, revision: f.sam.revision });
    expect((await rates(f))).toHaveLength(2);
    const kept = await f.service.update(f.context, type.id, { revision: 1,
      instructors: [{ instructorId: f.sam.id, amountCents: 9500 }, { instructorId: f.ana.id, amountCents: 8000 }] });
    expect(kept.instructors.find(row => row.instructorId === f.sam.id)).toMatchObject({ amountCents: 9500 });
    await expect(create(f, { instructors: [{ instructorId: f.sam.id, amountCents: 9000 }] }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['instructor_inactive'] } });
    await factory('privateAvailabilityWindows', f.gymId, { instructorId: f.sam.id, weekday: 4, startMinute: 600, endMinute: 720 });
    await factory('privateAvailabilityWindows', f.gymId, { instructorId: f.ana.id, weekday: 4, startMinute: 600, endMinute: 720 });
    const open = await db.forGym(f.gymId, async tx => listOpenTimes(tx, { gymId: f.gymId, lessonTypeId: type.id, from: '2026-11-12', to: '2026-11-12',
      now: clock.now(), rules: await readPrivateLessonRules(tx, f.gymId), skipNotice: true }));
    expect(open.length).toBeGreaterThan(0);
    for (const start of open) expect(start.instructors.map(row => row.instructorId)).toEqual([f.ana.id]);
  });

  it('never reads or links another gym\'s types, instructors or tax rates', async () => {
    const f = await fixture(), other = await fixture(), theirs = await create(other);
    await expect(f.service.get(f.gymId, theirs.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.service.update(f.context, theirs.id, { revision: 1, name: 'Taken' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(create(f, { instructors: [{ instructorId: other.ana.id, amountCents: 8000 }] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(create(f, { taxRateIds: [other.tax.id] })).rejects.toMatchObject({ code: 'not_found' });
    const mine = await create(f);
    await expect(f.service.update(f.context, mine.id, { revision: 1, instructors: [{ instructorId: other.sam.id, amountCents: 1 }] }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect((await f.service.list(f.gymId, {})).data.map(row => row.id)).toEqual([mine.id]);
    expect(await f.service.get(other.gymId, theirs.id)).toEqual(theirs);
  });
});
