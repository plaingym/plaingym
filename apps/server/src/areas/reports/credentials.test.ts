// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { OpenAPIHono } from '@hono/zod-openapi';
import { auditEvents, credentialSettings, staffProfiles } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { credentialGyms, send, timezone, type CredentialGyms } from '../credentials/fixture.test-helper.js';
import { createCredentialsTileProvider } from '../dashboard/credentials.js';
import { createCredentialReportRoutes } from './credentials.routes.js';
import { createCredentialReportService } from './credentials.js';
import { createCredentialTileService } from './credentials.tile.js';
import { routes as attendanceRoutes } from './attendance.routes.js';
import { routes as coachingRoutes } from './coaching.routes.js';
import { routes as membersRoutes } from './members.routes.js';
import { routes as revenueRoutes } from './revenue.routes.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
// Today is 2026-03-09 in New York.
const ids = {} as Record<'check' | 'national' | 'regional' | 'archived' | 'otherType' | 'ana' | 'ben' | 'cy' | 'dee' | 'fay' | 'sam' | 'other', string>;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  const { factory } = gyms, a = gyms.a.gymId;
  const type = (values: Record<string, unknown>, gymId = a) => factory('credentialTypes', gymId, values).then(row => row.id);
  ids.check = await type({ name: 'Background check', holders: 'staff', restricted: true, expires: true });
  ids.national = await type({ name: 'National governing body', holders: 'members', hasNumber: true, expires: true });
  ids.regional = await type({ name: 'Regional association', holders: 'both', hasNumber: true, expires: true, reminderDays: [60, 7] });
  ids.archived = await type({ name: 'Old membership', holders: 'members', expires: true, archivedAt: new Date('2026-01-01T00:00:00Z') });
  ids.otherType = await type({ name: 'National governing body', holders: 'members', expires: true }, gyms.b.gymId);
  const member = (firstName: string, status = 'active', gymId = a) =>
    factory('members', gymId, { firstName, lastName: 'Lee', status }).then(row => row.id);
  ids.ana = await member('Ana'); ids.ben = await member('Ben'); ids.cy = await member('Cy'); ids.dee = await member('Dee', 'cancelled');
  ids.other = await member('Other', 'active', gyms.b.gymId);
  ids.fay = await member('Fay', 'frozen');
  // A former coach (login without a staff role) and a coach with no login.
  const former = await factory('staffProfiles', a, { displayName: 'Former Coach', userId: (await factory('authUser', a)).id });
  await factory('staffProfiles', a, { displayName: 'Guest Coach' });
  ids.sam = (await factory('staffProfiles', a, { displayName: 'Sam Coach', memberId: ids.ben })).id;
  const [ownerProfile] = await db.forGym(a, tx => tx.select({ id: staffProfiles.id }).from(staffProfiles)
    .where(eq(staffProfiles.userId, gyms.a.users.owner)));
  const record = (values: Record<string, unknown>, gymId = a) => factory('credentialRecords', gymId, values);
  await record({ typeId: ids.national, memberId: ids.ana, number: 'N-1', expiresOn: '2026-03-20' });
  await record({ typeId: ids.national, memberId: ids.ben, number: 'N-2', issuedOn: '2025-02-01', expiresOn: '2026-01-31' });
  await record({ typeId: ids.national, memberId: ids.cy, status: 'pending', expiresOn: '2027-01-01' });
  await record({ typeId: ids.national, memberId: ids.dee, expiresOn: '2026-01-31' });
  await record({ typeId: ids.national, memberId: ids.fay, expiresOn: '2026-01-31' });
  // A lapsed record on the former coach's profile stays out of the expired filter and the tile.
  await record({ typeId: ids.check, staffProfileId: former.id, provider: 'Screening provider', reference: 'REF-2', expiresOn: '2026-01-31' });
  await record({ typeId: ids.regional, memberId: ids.ana, number: 'R-1', expiresOn: '2026-12-31' });
  await record({ typeId: ids.regional, memberId: ids.ben, number: 'R-2', expiresOn: '2026-04-15' });
  await record({ typeId: ids.check, staffProfileId: ownerProfile!.id, provider: 'Screening provider', reference: 'REF-1', expiresOn: '2026-03-25' });
  await record({ typeId: ids.archived, memberId: ids.ana, expiresOn: '2026-03-15' });
  await record({ typeId: ids.otherType, memberId: ids.other, number: 'B-1', expiresOn: '2026-03-12' }, gyms.b.gymId);
});

function app(role: StaffRole, gym = gyms.a) {
  const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  server.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'credential-report-test', clock: gyms.clock });
    await next();
  });
  server.onError(errorHandler);
  createServerRegistry({ routes: createCredentialReportRoutes(createCredentialReportService(db.forGym),
    createCredentialTileService({ scope: db.forGym, clock: gyms.clock })) }).mount(server, authorize, new Set());
  return server;
}
async function report(query: Record<string, string> = {}, role: StaffRole = 'owner', gym = gyms.a) {
  const response = await send(app(role, gym), 'GET', '/api/reports/credentials?' + new URLSearchParams(query).toString());
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return c.credentialReportResponseSchema.parse(await response.json()).data;
}
const names = (data: c.CredentialReportResponse['data']) => {
  const types = new Map(data.types.map(type => [type.id, type.name]));
  return data.rows.map(row => `${row.holder.name}|${types.get(row.typeId)}|${row.state}`);
};
const staffNames = ['admin user', 'coach user', 'front_desk user', 'owner user'];

describe('credentials report against PostgreSQL and forced RLS', () => {
  it('lists every active member and staff profile per live type, with restricted types only for owner and admin', async () => {
    const owner = await report({ sort: 'type' });
    expect(owner.today).toBe('2026-03-09');
    expect(owner.types.map(type => type.name)).toEqual(['Background check', 'National governing body', 'Regional association']);
    expect(names(owner).sort()).toEqual([
      'Ana Lee|National governing body|expiring', 'Ana Lee|Regional association|current',
      'Ben Lee|National governing body|expired', 'Ben Lee|Regional association|expiring',
      'Cy Lee|National governing body|pending', 'Cy Lee|Regional association|missing',
      ...staffNames.map(name => `${name}|Background check|${name === 'owner user' ? 'expiring' : 'missing'}`),
      'Sam Coach|Background check|missing', 'Guest Coach|Background check|missing', 'Guest Coach|Regional association|missing',
      // A frozen member is listed; a cancelled one and a former coach (login without a staff role) are not.
      'Fay Lee|National governing body|expired', 'Fay Lee|Regional association|missing',
      // A linked coach shares the listed member's records, so a type for both lists Sam once, as Ben.
      ...staffNames.map(name => `${name}|Regional association|missing`),
    ].sort());
    expect(JSON.stringify(owner)).not.toContain('Former Coach');
    expect(owner.rows.find(row => row.holder.id === ids.ben && row.typeId === ids.national))
      .toMatchObject({ number: 'N-2', issuedOn: '2025-02-01', expiresOn: '2026-01-31', holder: { kind: 'member' } });
    for (const role of ['admin'] as const) expect((await report({}, role)).rows).toHaveLength(owner.rows.length);
    for (const role of ['coach'] as const) {
      const limited = await report({}, role);
      expect(limited.types.map(type => type.id)).not.toContain(ids.check);
      expect(limited.rows.some(row => row.typeId === ids.check)).toBe(false);
      expect(limited.rows).toHaveLength(owner.rows.length - 6);
      expect(JSON.stringify(limited)).not.toContain('Background check');
    }
  });
  it('filters by state, with a custom expiring window', async () => {
    expect(names(await report({ state: 'expiring' }))).toEqual(['Ana Lee|National governing body|expiring',
      'owner user|Background check|expiring', 'Ben Lee|Regional association|expiring']);
    // 14 days reach 2026-03-23: Ana still expires within them; Ben's regional record is current by that window.
    expect(names(await report({ state: 'expiring', withinDays: '14' }))).toEqual(['Ana Lee|National governing body|expiring']);
    expect(names(await report({ state: 'current', withinDays: '14' }))).toEqual(['owner user|Background check|current',
      'Ben Lee|Regional association|current', 'Ana Lee|Regional association|current']);
    expect(names(await report({ state: 'expired' })).sort()).toEqual(['Ben Lee|National governing body|expired',
      'Fay Lee|National governing body|expired']);
    expect(names(await report({ state: 'pending' }))).toEqual(['Cy Lee|National governing body|pending']);
    expect(await report({ state: 'missing' }).then(data => data.rows.length)).toBe(12);
    // Undated rows sort by name.
    expect(names(await report({ state: 'missing' }, 'coach'))).toEqual(['admin user', 'coach user', 'Cy Lee', 'Fay Lee', 'front_desk user', 'Guest Coach', 'owner user']
      .map(name => `${name}|Regional association|missing`));
  });
  it('filters by holder and type, and sorts', async () => {
    expect(names(await report({ holder: 'members', state: 'missing' }))).toEqual(['Cy Lee|Regional association|missing', 'Fay Lee|Regional association|missing']);
    const staff = await report({ holder: 'staff', typeId: ids.regional });
    // Listing staff alone, Sam shows with Ben's record.
    expect(names(staff).sort()).toEqual(['Sam Coach|Regional association|expiring', 'Guest Coach|Regional association|missing',
      ...staffNames.map(name => `${name}|Regional association|missing`)].sort());
    const national = await report({ typeId: ids.national, sort: 'name', direction: 'desc' });
    expect(national.types).toHaveLength(3);
    expect(names(national)).toEqual(['Fay Lee|National governing body|expired', 'Cy Lee|National governing body|pending', 'Ben Lee|National governing body|expired',
      'Ana Lee|National governing body|expiring']);
    expect(names(await report({ typeId: ids.national, sort: 'state' }))).toEqual(['Ben Lee|National governing body|expired',
      'Fay Lee|National governing body|expired', 'Ana Lee|National governing body|expiring', 'Cy Lee|National governing body|pending']);
    // Dated rows first in either direction.
    expect(names(await report({ typeId: ids.regional, holder: 'members', sort: 'expiresOn', direction: 'desc' })))
      .toEqual(['Ana Lee|Regional association|current', 'Ben Lee|Regional association|expiring', 'Cy Lee|Regional association|missing',
        'Fay Lee|Regional association|missing']);
  });
  it('refuses a restricted, archived or other gym\'s type, and bad filters', async () => {
    const status = async (query: Record<string, string>, role: StaffRole = 'owner') =>
      (await send(app(role), 'GET', '/api/reports/credentials?' + new URLSearchParams(query).toString())).status;
    expect(await status({ typeId: ids.check }, 'coach')).toBe(404);
    expect(await status({ typeId: ids.check }, 'owner')).toBe(200);
    expect(await status({ typeId: ids.archived })).toBe(404);
    expect(await status({ typeId: ids.otherType })).toBe(404);
    for (const query of [{ state: 'revoked' }, { withinDays: '0' }, { withinDays: '366' }, { holder: 'everyone' }, { sort: 'number' }])
      expect(await status(query)).toBe(400);
  });
  it('keeps each gym to its own types and holders', async () => {
    const other = await report({}, 'owner', gyms.b);
    expect(other.types.map(type => type.id)).toEqual([ids.otherType]);
    expect(names(other)).toEqual(['Other Lee|National governing body|expiring']);
    const own = await report();
    expect(own.rows.some(row => row.holder.id === ids.other)).toBe(false);
    expect(own.types.some(type => type.id === ids.otherType)).toBe(false);
  });
  it('lets every role with credentials.read open it, reports.read or not', async () => {
    expect(canStaff(['front_desk'], 'reports.read')).toBe(false);
    for (const role of staffRoles) {
      const response = await send(app(role), 'GET', '/api/reports/credentials');
      expect(response.status, role).toBe(canStaff([role], 'credentials.read') ? 200 : 403);
    }
  });
  it('keeps every other report to reports.read', async () => {
    const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
    let role: StaffRole = 'owner';
    server.use('*', async (ctx, next) => {
      ctx.set('context', { principal: { kind: 'staff', userId: gyms.a.users[role], gymId: gyms.a.gymId, roles: [role] },
        gym: { gymId: gyms.a.gymId, timezone, enabledModules: new Set() }, requestId: 'other-reports-test', clock: gyms.clock });
      await next();
    });
    server.onError(errorHandler);
    createServerRegistry({ routes: [...attendanceRoutes, ...coachingRoutes, ...membersRoutes, ...revenueRoutes] }).mount(server, authorize, new Set());
    for (const path of ['attendance', 'coaching', 'members', 'revenue']) for (role of staffRoles) {
      // No range: a reader who may open the report is refused the request (400) before any read, anyone else 403.
      const status = (await send(server, 'GET', '/api/reports/' + path)).status;
      const allowed = canStaff([role], 'reports.read') && (path !== 'members' || canStaff([role], 'billing.read'))
        && (path !== 'revenue' || canStaff([role], 'reports.revenue'));
      expect(status, `${role} ${path}`).toBe(allowed ? 400 : 403);
    }
  });
});

describe('the dashboard tile setting and provider', () => {
  const settings = { get: vi.fn(async () => ({ timezone })) } as unknown as Parameters<typeof createCredentialsTileProvider>[0]['settings'];
  const provider = () => createCredentialsTileProvider({ settings, scope: db.forGym });
  const read = (roles: StaffRole[], gym = gyms.a) => provider().read({ gymId: gym.gymId, roles, clock: gyms.clock });
  const put = (role: StaffRole, body: unknown, gym = gyms.a) => send(app(role, gym), 'PUT', '/api/credentials/settings/dashboard-tile', body);

  it('shows no tile and reads nothing more while off, then counts what needs action once turned on', async () => {
    const opened = vi.fn(db.forGym);
    expect(await read(['owner'])).toBeNull();
    expect(await createCredentialsTileProvider({ settings, scope: opened as typeof db.forGym })
      .read({ gymId: gyms.a.gymId, roles: ['owner'], clock: gyms.clock })).toBeNull();
    expect(opened).toHaveBeenCalledTimes(1);
    for (const role of ['admin', 'coach', 'front_desk'] as const) expect((await put(role, { enabled: true, revision: 0 })).status)
      .toBe(canStaff([role], 'settings.manage') ? 200 : 403);
    const [saved] = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialSettings));
    expect(saved).toMatchObject({ dashboardTile: true, staffDigest: false, revision: 1 });
    const owner = c.matDashboardWidgetSchema.parse(await read(['owner']));
    expect(owner).toEqual({ id: 'credentials', titleKey: 'reports/credentials:tile.title', status: 'ready', count: 18,
      states: { expiring: 3, expired: 2, missing: 12, pending: 1 } });
    // Coaches count no restricted type: five missing and one expiring background check fewer.
    expect(await read(['coach'])).toMatchObject({ count: 12, states: { expiring: 2, expired: 2, missing: 7, pending: 1 } });
    // Front desk reads credentials without reports.read, so it gets the tile, counting as a coach does.
    expect(await read(['front_desk'])).toMatchObject({ count: 12, states: { expiring: 2, expired: 2, missing: 7, pending: 1 } });
    // A reader without credentials.read (no staff role here) is refused.
    await expect(read([])).rejects.toMatchObject({ code: 'forbidden' });
    expect(await read(['owner'], gyms.b)).toBeNull();
  });
  it('saves the switch against its revision, audited, and only in its own gym', async () => {
    const stale = await put('owner', { enabled: false, revision: 0 });
    expect(stale.status).toBe(409);
    const off = await put('owner', { enabled: false, revision: 1 });
    expect(off.status).toBe(200);
    expect(c.credentialSettingsResponseSchema.parse(await off.json()).data).toEqual({ dashboardTile: false, staffDigest: false, revision: 2 });
    expect(await read(['owner'])).toBeNull();
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'credential.settings.updated'), eq(auditEvents.gymId, gyms.a.gymId))));
    expect(audits.map(row => [row.before, row.after])).toEqual([[null, { dashboardTile: true }],
      [{ dashboardTile: true }, { dashboardTile: false }]]);
    // Gym B saves its own row; gym A's stays off.
    expect((await put('owner', { enabled: true, revision: 0 }, gyms.b)).status).toBe(200);
    expect(await read(['owner'])).toBeNull();
    expect(await read(['owner'], gyms.b)).toMatchObject({ count: 1, states: { expiring: 1 } });
    expect((await put('owner', { enabled: 'yes', revision: 2 })).status).toBe(400);
  });
  it('neither judges, matches nor shows a date or number a record kept after its type stopped taking it', async () => {
    const plain = (await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Mat safety', holders: 'members', hasNumber: false,
      expires: false })).id;
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: plain, memberId: ids.ana, number: 'MS-1', expiresOn: '2025-01-31' });
    const data = await report({ typeId: plain, holder: 'members' });
    expect(data.rows.find(row => row.holder.id === ids.ana)).toMatchObject({ state: 'current', number: null, expiresOn: null });
    for (const state of ['expired', 'expiring']) expect((await report({ typeId: plain, state })).rows).toEqual([]);
  });
});
