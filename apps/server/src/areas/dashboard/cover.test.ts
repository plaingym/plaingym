// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { extensionDashboardWidgetSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { withLocale } from '../../core/language.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { coverRequestsWidgetId, createCoverRequestsProvider } from './cover.js';
import { createWidgetRegistry } from './widgets.js';

const db = useTestDatabase(), factory = createFactories(db);
// 23:30 on 9 March in New York is already 10 March in UTC.
const clock = new TestClock('2026-03-10T03:30:00Z');
const settings = createGymSettingsAccessor({ scope: db.forGym });
const provider = () => createCoverRequestsProvider({ settings, scope: db.forGym });
async function gym() {
  const gymId = uuidv7();
  await factory('gyms', gymId, { timezone: 'America/New_York' });
  return { gymId, coach: (await factory('staffProfiles', gymId)).id };
}
type Gym = Awaited<ReturnType<typeof gym>>;
/** A class starting at `startsAt` with one cover request, open unless a status says otherwise. */
async function requested({ gymId, coach }: Gym, startsAt: string,
  { name = 'Fundamentals', status = 'open', sessionStatus = 'scheduled', id = uuidv7() } = {}) {
  await factory('classSessions', gymId, { id, name, status: sessionStatus, coachId: coach,
    startsAt: new Date(startsAt), endsAt: new Date(Date.parse(startsAt) + 3_600_000) });
  await factory('classCoverRequests', gymId, { sessionId: id, requestedBy: coach, status,
    coveredBy: status === 'covered' ? coach : null, resolvedAt: status === 'open' ? null : clock.now() });
  return id;
}
const read = (gymId: string, roles: readonly StaffRole[] = ['coach']) => provider().read({ gymId, roles, clock });
const href = (sessionId: string) => `/admin/schedule?session=${sessionId}`;

describe('classes needing cover dashboard tile', () => {
  it('counts upcoming open requests, soonest first, with local dates and times', async () => {
    const own = await gym();
    expect(await read(own.gymId)).toBeNull();
    // 22:00 on 10 March in New York, which is 11 March in UTC.
    const late = await requested(own, '2026-03-11T02:00:00Z', { name: 'Open mat' });
    const early = await requested(own, '2026-03-10T14:00:00Z');
    await requested(own, '2026-03-10T03:00:00Z', { name: 'Started' });
    await requested(own, '2026-03-10T03:30:00Z', { name: 'Starting now' });
    const widget = extensionDashboardWidgetSchema.parse(await read(own.gymId));
    expect(widget).toEqual({ id: coverRequestsWidgetId, titleKey: 'schedule/schedule:coverTile.title', status: 'ready', kind: 'count', count: 2,
      items: [{ label: 'Fundamentals · 2026-03-10 10:00', href: href(early) }, { label: 'Open mat · 2026-03-10 22:00', href: href(late) }] });
  });
  it('writes each start in the request’s locale', async () => {
    const own = await gym();
    await requested(own, '2026-03-10T14:00:00Z');
    const widget = await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => read(own.gymId));
    expect(widget?.items?.[0]?.label).toBe('Fundamentals · 10 de mar. de 2026, 10:00');
  });
  it('leaves out withdrawn and covered requests and cancelled classes', async () => {
    const own = await gym();
    await requested(own, '2026-03-11T14:00:00Z', { status: 'withdrawn' });
    await requested(own, '2026-03-11T15:00:00Z', { status: 'covered' });
    await requested(own, '2026-03-11T16:00:00Z', { sessionStatus: 'cancelled' });
    expect(await read(own.gymId)).toBeNull();
    const waiting = await requested(own, '2026-03-11T17:00:00Z');
    expect(await read(own.gymId)).toMatchObject({ count: 1, items: [{ href: href(waiting) }] });
  });
  it('lists at most 20, by start and then class, while counting every waiting request', async () => {
    const own = await gym();
    const ids = Array.from({ length: 22 }, () => uuidv7()).sort();
    // Inserted last to first, so the order can only come from the query. The last ID starts soonest.
    for (const id of [...ids].reverse()) await requested(own, id === ids[21] ? '2026-03-11T12:00:00Z' : '2026-03-11T14:00:00Z', { id });
    const widget = extensionDashboardWidgetSchema.parse(await read(own.gymId));
    expect(widget.count).toBe(22);
    expect(widget.items?.map(item => item.href)).toEqual([ids[21]!, ...ids.slice(0, 19)].map(href));
  });
  it('cuts a long label to 200 characters', async () => {
    const own = await gym();
    await requested(own, '2026-03-11T14:00:00Z', { name: 'N'.repeat(250) });
    expect(extensionDashboardWidgetSchema.parse(await read(own.gymId)).items?.[0]?.label).toBe('N'.repeat(200));
  });
  it('never shows another gym\'s requests', async () => {
    const own = await gym(), other = await gym();
    const theirs = await requested(other, '2026-03-10T14:00:00Z');
    expect(await read(own.gymId)).toBeNull();
    const mine = await requested(own, '2026-03-11T14:00:00Z');
    expect(await read(own.gymId)).toMatchObject({ count: 1, items: [{ href: href(mine) }] });
    expect(await read(other.gymId)).toMatchObject({ count: 1, items: [{ href: href(theirs) }] });
  });
  it.each(staffRoles)('shows for owners, admins and coaches and runs no read for front desk: %s', async role => {
    const own = await gym();
    await requested(own, '2026-03-11T14:00:00Z');
    const get = vi.fn(settings.get), opened = vi.fn();
    const scope: typeof db.forGym = (id, fn) => { opened(id); return db.forGym(id, fn); };
    const registry = createWidgetRegistry(extensionDashboardWidgetSchema);
    registry.register(createCoverRequestsProvider({ settings: { get }, scope }));
    const widgets = await registry.read({ gymId: own.gymId, roles: [role], clock });
    if (role === 'front_desk') {
      expect(widgets).toEqual([]); expect(get).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
    } else {
      expect(widgets.map(widget => widget.id)).toEqual([coverRequestsWidgetId]);
      expect(opened).toHaveBeenCalledTimes(1);
    }
  });
  it('refuses a direct read without schedule.manage', async () => {
    await expect(read((await gym()).gymId, ['front_desk'])).rejects.toMatchObject({ code: 'forbidden' });
  });
});
