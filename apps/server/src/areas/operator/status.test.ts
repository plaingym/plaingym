// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { eq } from 'drizzle-orm';
import { gymMarkers, gyms, setGymMarkerLatest, uuidv7, writeAudit } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- Removing audit rows needs the maintenance role on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { setLogSink } from '../../core/log.js';
import type { PermissionMiddleware } from '../../core/registry.js';
import { createTenantResolver } from '../../core/tenancy.js';
import { createGymJobPolicy } from '../../core/tenancy-jobs.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';
import { createGymsCommand } from '../../cli/gyms.js';
import { createStatusSubcommands } from '../../cli/gyms-status.js';
import { gymMarkersCatchup } from '../health/markers.catchup.js';
import { createGymDeleteService } from '../settings/gym-delete.js';
import { createTwoGyms, gymRows, operatorTestApi, type TestGym } from './fixture.test-helper.js';
import { createGymStatusService } from './status.js';
import { createSuspendedNotice, isPageNavigation, suspendedNoticePage } from './suspended-notice.js';

const database = useTestDatabase();
const page = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
const change = (api: ReturnType<typeof operatorTestApi>, gym: TestGym, action: 'suspend' | 'resume') =>
  api.request(`/api/operator/gyms/${gym.id}/${action}`, { method: 'POST' });
const setStatus = (gym: TestGym, status: 'active' | 'suspended' | 'deleting') =>
  database.forSystem((tx) => tx.update(gyms).set({ status }).where(eq(gyms.id, gym.id)));

const allow: PermissionMiddleware = () => async (_context, next) => { await next(); };
/** Stands in for sign-in and every gym route: it answers only once tenant resolution served the request's gym. */
const served: MiddlewareHandler<RequestEnvironment> = async (context) => context.text('served ' + context.get('context').gym.gymId);
/** The gym app of a multi-gym install, with the notice ahead of it as the runtime mounts it (before static assets). */
function gymApp() {
  const app = createApp({ tenancy: 'multi', session: served, authorize: allow,
    publicDirectory: join(tmpdir(), 'plaingym-no-assets-' + uuidv7()),
    resolveGym: createTenantResolver({ mode: 'multi', system: database.forSystem }) });
  const outer = new Hono<RequestEnvironment>();
  outer.use('*', createSuspendedNotice({ mode: 'multi', system: database.forSystem }));
  outer.all('*', (context) => app.fetch(context.req.raw));
  return outer;
}

describe('suspend and resume', () => {
  it('suspends an active gym and resumes it, each once, with a revision bump and an operator audit row; gym B is untouched', async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database);
    const before = await gymRows(database, a.id), otherBefore = await gymRows(database, b.id);

    const suspended = await change(api, a, 'suspend');
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toEqual({ data: { gymId: a.id, status: 'suspended' } });
    const afterSuspend = await gymRows(database, a.id);
    expect(afterSuspend.gym).toEqual([{ ...before.gym[0], status: 'suspended', revision: before.gym[0]!.revision + 1,
      updatedAt: api.clock.now() }]);
    expect(afterSuspend.hostnames).toEqual(before.hostnames);
    expect(afterSuspend.audits.slice(before.audits.length)).toMatchObject([{ action: 'gym.suspended', actorKind: 'operator',
      actorUserId: null, actorDeviceId: null, targetType: 'gym', targetId: a.id }]);

    // The same status again is idempotent: no revision bump and no audit row.
    const again = await change(api, a, 'suspend');
    expect(await again.json()).toEqual({ data: { gymId: a.id, status: 'suspended' } });
    expect(await gymRows(database, a.id)).toEqual(afterSuspend);

    api.clock.advance(60_000);
    const resumed = await change(api, a, 'resume');
    expect(await resumed.json()).toEqual({ data: { gymId: a.id, status: 'active' } });
    const afterResume = await gymRows(database, a.id);
    expect(afterResume.gym).toEqual([{ ...before.gym[0], revision: before.gym[0]!.revision + 2, updatedAt: api.clock.now() }]);
    expect(afterResume.hostnames).toEqual(before.hostnames);
    expect(afterResume.audits.slice(0, before.audits.length)).toEqual(before.audits);
    expect(afterResume.audits.slice(before.audits.length).map((row) => [row.action, row.actorKind]))
      .toEqual([['gym.suspended', 'operator'], ['gym.resumed', 'operator']]);
    expect(await (await change(api, a, 'resume')).json()).toEqual({ data: { gymId: a.id, status: 'active' } });
    expect(await gymRows(database, a.id)).toEqual(afterResume);

    expect(await gymRows(database, b.id)).toEqual(otherBefore);
  });

  it('catches a suspended gym up before a resume decides, and no other gym or action', async () => {
    const { a, b } = await createTwoGyms(database), caught: string[] = [];
    const service = createGymStatusService({ scope: database.forGym, clock: new TestClock(new Date('2026-12-01T12:00:00Z')),
      // What the catch-up may find: a deletion an earlier release started and only audited.
      async caughtUp(gymId) {
        caught.push(gymId);
        await database.forGym(gymId, tx => setGymMarkerLatest(tx, { gymId, key: 'gym.deletion_started', subjectId: gymId, at: new Date('2026-12-02T12:00:00Z') }));
        return [];
      } });
    await service(b.id, 'resume');
    await service(a.id, 'suspend');
    await expect(service(uuidv7(), 'resume')).rejects.toMatchObject({ code: 'not_found' });
    expect(caught).toEqual([]);
    await expect(service(a.id, 'resume')).rejects.toMatchObject({ code: 'conflict', details: { reason: ['deletion_started'] } });
    expect(caught).toEqual([a.id]);
  });

  it('answers a resume 503 and keeps the gym suspended while the markers step fails, then refuses the deletion it finds', async () => {
    const { a } = await createTwoGyms(database), api = operatorTestApi(database);
    // An earlier release's deletion that failed partway, only audited.
    await setStatus(a, 'suspended');
    await database.forGym(a.id, (tx) => writeAudit(tx, { gymId: a.id, actorKind: 'system', action: 'gym.deletion_started', targetType: 'gym',
      targetId: a.id, occurredAt: api.clock.now() }));
    const before = await gymRows(database, a.id);
    const failing = vi.spyOn(gymMarkersCatchup, 'apply').mockRejectedValue(new Error('markers step failed')), previous = setLogSink(() => undefined);
    try {
      const response = await change(api, a, 'resume');
      expect(response.status).toBe(503);
      expect((await response.json()).error).toMatchObject({ code: 'unavailable' });
      expect(failing).toHaveBeenCalledOnce();
    } finally { failing.mockRestore(); setLogSink(previous); }
    expect(await gymRows(database, a.id)).toEqual(before);
    // The same process leaves a failed step alone for a minute; one with its own scope, like another app process, runs it.
    const other = operatorTestApi(database, { scope: (id, fn) => database.forGym(id, fn) });
    const refused = await change(other, a, 'resume');
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatchObject({ details: { reason: ['deletion_started'] } });
    expect(await gymRows(database, a.id)).toEqual(before);
  });

  it('resumes a gym when only another catch-up step failed', async () => {
    const { a } = await createTwoGyms(database);
    await setStatus(a, 'suspended');
    const service = createGymStatusService({ scope: database.forGym, clock: new TestClock(new Date('2026-12-01T12:00:00Z')),
      caughtUp: async () => ['payment_intents'] });
    expect(await service(a.id, 'resume')).toEqual({ gymId: a.id, status: 'active' });
  });

  it('answers 409 for a deleting gym and 404 for an unknown one, changing nothing', async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database);
    await setStatus(a, 'deleting');
    const before = await gymRows(database, a.id), otherBefore = await gymRows(database, b.id);
    for (const action of ['suspend', 'resume'] as const) {
      const response = await change(api, a, action);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatchObject({ code: 'conflict', details: { status: ['deleting'] } });
      const unknown = await change(api, { ...a, id: uuidv7() }, action);
      expect(unknown.status).toBe(404);
    }
    expect(await gymRows(database, a.id)).toEqual(before);
    expect(await gymRows(database, b.id)).toEqual(otherBefore);
  });
});

describe("resuming a gym whose deletion didn't finish", () => {
  /**
   * What an earlier release's deletion left when it failed partway: the gym marked `suspended`, and its start audited,
   * with the marker the upgrade backfills from that audit row.
   */
  const startEarlierDeletion = (gym: TestGym, at: Date) => database.forGym(gym.id, async (tx) => {
    const [row] = await tx.select({ revision: gyms.revision }).from(gyms).where(eq(gyms.id, gym.id));
    await tx.update(gyms).set({ status: 'suspended', revision: row!.revision + 1, updatedAt: at }).where(eq(gyms.id, gym.id));
    await writeAudit(tx, { gymId: gym.id, actorKind: 'system', action: 'gym.deletion_started', targetType: 'gym', targetId: gym.id,
      occurredAt: at });
    await setGymMarkerLatest(tx, { gymId: gym.id, key: 'gym.deletion_started', subjectId: gym.id, at });
  });
  /** Removes the gym's deletion and suspend audit rows, as a retention sweep or a lost row could: the app itself never may. */
  async function dropStatusAudits(gym: TestGym) {
    const maintenance = openConnection(database.maintenanceUrl, 1);
    try { await maintenance.sql`delete from audit_events where gym_id = ${gym.id} and action in ('gym.deletion_started', 'gym.suspended')`; }
    finally { await maintenance.close(); }
  }
  const statusMarkers = (gym: TestGym) => database.forGym(gym.id, tx => tx.select({ key: gymMarkers.key, setAt: gymMarkers.setAt })
    .from(gymMarkers).orderBy(gymMarkers.key));
  const refusal = "A gym whose deletion started can't be resumed. Delete it to finish.";

  it('answers 409 and changes nothing, from the API and the command, and deleting the gym is the way out', async () => {
    const { a, b } = await createTwoGyms(database), clock = new TestClock('2026-12-01T12:00:00Z');
    const removeUploads = vi.fn(async () => {});
    const api = operatorTestApi(database, { clock,
      gymDelete: createGymDeleteService({ clock, scope: database.forGym, system: database.forSystem, removeUploads }) });
    await startEarlierDeletion(a, clock.now());
    const before = await gymRows(database, a.id), otherBefore = await gymRows(database, b.id);

    const response = await change(api, a, 'resume');
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({ code: 'conflict', message: refusal, details: { reason: ['deletion_started'] } });
    const stdout = vi.fn(), stderr = vi.fn();
    const command = createGymsCommand(undefined, createStatusSubcommands({ mode: 'multi', scope: database.forGym, clock }));
    expect(await command.run(['resume', a.id], { stdout, stderr })).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(refusal);
    expect(stdout).not.toHaveBeenCalled();
    // Suspending it again is the usual no-op, so it can't clear the refusal.
    expect((await change(api, a, 'suspend')).status).toBe(200);
    expect((await change(api, a, 'resume')).status).toBe(409);
    expect(await gymRows(database, a.id)).toEqual(before);
    expect(await gymRows(database, b.id)).toEqual(otherBefore);

    const deleted = await api.request(`/api/operator/gyms/${a.id}`,
      { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: a.slug }) });
    expect(deleted.status).toBe(200);
    expect(removeUploads).toHaveBeenCalledExactlyOnceWith(a.id);
    expect(await gymRows(database, a.id)).toEqual({ gym: [], hostnames: [], audits: [] });
    expect(await gymRows(database, b.id)).toEqual(otherBefore);
  });

  it('goes by whichever is newer, the latest suspend or the latest deletion start', async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database);
    const cycle = async () => {
      for (const action of ['suspend', 'resume'] as const) {
        api.clock.advance(60_000);
        expect((await change(api, a, action)).status, action).toBe(200);
      }
    };
    // Another gym's unfinished deletion says nothing about this one, and earlier suspends don't stand in the way.
    await startEarlierDeletion(b, api.clock.now());
    await cycle();
    await cycle();

    // A deletion started after an earlier suspend and resume.
    api.clock.advance(60_000);
    await startEarlierDeletion(a, api.clock.now());
    const before = await gymRows(database, a.id);
    expect((await change(api, a, 'resume')).status).toBe(409);
    expect(await gymRows(database, a.id)).toEqual(before);

    // A gym that is active again (by hand, say) and suspended since that start resumes.
    await setStatus(a, 'active');
    await cycle();
    expect((await gymRows(database, a.id)).gym).toMatchObject([{ status: 'active' }]);

    // A start at the same instant as the latest suspend counts as after it.
    api.clock.advance(60_000);
    expect((await change(api, a, 'suspend')).status).toBe(200);
    await startEarlierDeletion(a, api.clock.now());
    expect((await change(api, a, 'resume')).status).toBe(409);
    expect((await change(api, b, 'resume')).status).toBe(409);
  });

  it('decides from the gym\'s markers alone, with the deletion and suspend audit rows gone', async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database);
    api.clock.advance(60_000);
    expect((await change(api, a, 'suspend')).status).toBe(200);
    const suspendedAt = api.clock.now();
    api.clock.advance(60_000);
    await startEarlierDeletion(a, api.clock.now());
    expect(await statusMarkers(a)).toEqual([{ key: 'gym.deletion_started', setAt: api.clock.now() }, { key: 'gym.suspended', setAt: suspendedAt }]);
    await dropStatusAudits(a);
    expect((await gymRows(database, a.id)).audits).toEqual([]);
    expect((await change(api, a, 'resume')).status).toBe(409);

    // A suspend after the start (the gym made active by hand) still allows a resume with every audit row gone.
    await setStatus(a, 'active');
    api.clock.advance(60_000);
    expect((await change(api, a, 'suspend')).status).toBe(200);
    await dropStatusAudits(a);
    expect((await change(api, a, 'resume')).status).toBe(200);
    // Gym B's markers say nothing about gym A, and gym A's none about gym B.
    expect(await statusMarkers(b)).toEqual([]);
    expect((await change(api, b, 'suspend')).status).toBe(200);
    expect((await change(api, b, 'resume')).status).toBe(200);
  });
});

describe('a suspended gym', () => {
  it("shows A's notice for page navigations, refuses sign-in and every other request at A, and serves B as before", async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database), app = gymApp();
    expect(await (await change(api, a, 'suspend')).json()).toMatchObject({ data: { status: 'suspended' } });
    for (const path of ['/', '/admin', '/admin/members', '/join', '/portal']) {
      const response = await app.request(`https://${a.hostname}${path}`, { headers: page });
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const html = await response.text();
      expect(html).toContain('Gym A is unavailable right now');
      expect(html).not.toContain('Gym B');
      const style = /<style>(.*)<\/style>/.exec(html)![1]!;
      expect(response.headers.get('content-security-policy'))
        .toContain(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`);
      const other = await app.request(`https://${b.hostname}${path}`, { headers: page });
      expect(other.status, path).toBe(200);
      expect(await other.text()).toBe('served ' + b.id);
    }
    expect((await app.request(`https://${a.hostname}/`, { method: 'HEAD', headers: page })).status).toBe(503);
    const signIn = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.test' }) };
    const refused = [
      [`/api/auth/sign-in/magic-link`, signIn], ['/api/auth/get-session', { headers: page }], ['/webhooks/stripe', { method: 'POST', body: '{}' }],
      ['/admin', { headers: { accept: 'application/json' } }], ['/admin/app.js', { headers: page }], ['/join', { method: 'POST', headers: page }],
    ] as const;
    for (const [path, init] of refused) {
      expect((await app.request(`https://${a.hostname}${path}`, init)).status, path).toBe(404);
      expect((await app.request(`https://${b.hostname}${path}`, init)).status, path).toBe(200);
    }

    expect(await (await change(api, a, 'resume')).json()).toMatchObject({ data: { status: 'active' } });
    const back = await app.request(`https://${a.hostname}/admin`, { headers: page });
    expect(back.status).toBe(200);
    expect(await back.text()).toBe('served ' + a.id);
    expect((await app.request(`https://${a.hostname}/api/auth/sign-in/magic-link`, signIn)).status).toBe(200);
  });

  it("shows each gym's notice in its own language, and in a visitor's choice only while the gym has the switcher on", async () => {
    const { a, b } = await createTwoGyms(database), app = gymApp();
    await database.forSystem((tx) => tx.update(gyms).set({ language: 'pt-BR', languageSwitcher: false }).where(eq(gyms.id, a.id)));
    await setStatus(a, 'suspended');
    await setStatus(b, 'suspended');
    const notice = async (gym: TestGym, query = '', cookie = '') => {
      const response = await app.request(`https://${gym.hostname}/${query}`, { headers: { ...page, cookie } });
      expect(response.status).toBe(503);
      return response.text();
    };

    const portuguese = await notice(a);
    expect(portuguese).toContain('<html lang="pt-BR">');
    expect(portuguese).toContain('<title>Indisponível · Gym A</title>');
    for (const text of ['Gym A está indisponível no momento', 'O site, o portal do aluno e o acesso estão pausados.',
      'Fale diretamente com a academia para saber mais.', 'Código-fonte']) expect(portuguese).toContain(text);
    const english = await notice(b);
    expect(english).toContain('<html lang="en">');
    expect(english).toContain('Gym B is unavailable right now');
    expect(english).toContain('Source code');

    expect(await notice(a, '?lang=en')).toContain('<html lang="pt-BR">');
    expect(await notice(a, '', 'lang=en')).toContain('<html lang="pt-BR">');
    await database.forSystem((tx) => tx.update(gyms).set({ languageSwitcher: true }).where(eq(gyms.id, a.id)));
    expect(await notice(a, '?lang=en')).toContain('Gym A is unavailable right now');
    expect(await notice(a, '', 'lang=en')).toContain('Gym A is unavailable right now');
  });

  it('shows no notice for a deleting gym, an unknown hostname or a single-gym install', async () => {
    const { a } = await createTwoGyms(database), app = gymApp();
    await setStatus(a, 'deleting');
    expect((await app.request(`https://${a.hostname}/`, { headers: page })).status).toBe(404);
    expect((await app.request('https://unknown.example.test/', { headers: page })).status).toBe(404);
    await setStatus(a, 'suspended');
    const single = new Hono<RequestEnvironment>();
    single.use('*', createSuspendedNotice({ mode: 'single', system: database.forSystem }));
    single.all('*', (context) => context.text('passed'));
    expect(await (await single.request(`https://${a.hostname}/`, { headers: page })).text()).toBe('passed');
  });

  it("keeps A's queued job waiting while B's runs, and runs it after resume", async () => {
    const { a, b } = await createTwoGyms(database), api = operatorTestApi(database);
    const clock = new TestClock('2026-12-01T12:00:00Z'), ran: string[] = [];
    const queue = new PostgresJobs({ database, clock, eligibleGym: createGymJobPolicy({ system: database.forSystem }) });
    queue.handle('operator.paused', async (value) => { ran.push((value as { gym: string }).gym); });
    await change(api, a, 'suspend');
    for (const [gym, label] of [[a, 'a'], [b, 'b']] as const)
      await queue.enqueue('operator.paused', { gym: label }, { gymId: gym.id, timezone: 'UTC', idempotencyKey: label });
    while (await queue.runNext()) { /* every due job */ }
    expect(ran).toEqual(['b']);
    expect(await queue.unfinishedJobs('operator.paused', ['a'], { gymId: a.id })).toEqual(['a']);

    await change(api, a, 'resume');
    clock.advance(60 * 60_000);
    while (await queue.runNext()) { /* every due job */ }
    expect(ran).toEqual(['b', 'a']);
    expect(await queue.unfinishedJobs('operator.paused', ['a'], { gymId: a.id })).toEqual([]);
  });

  it('renders the gym name as text and tells page navigations from every other request', () => {
    expect(suspendedNoticePage('<b>Gym</b>')).toContain('&lt;b&gt;Gym&lt;/b&gt; is unavailable right now');
    const request = (path: string, init: RequestInit = {}) => new Request('https://gym.example.test' + path, init);
    expect(isPageNavigation(request('/kiosk', { headers: page }))).toBe(true);
    expect(isPageNavigation(request('/l/token', { method: 'HEAD', headers: { accept: 'TEXT/HTML' } }))).toBe(true);
    for (const refused of [request('/kiosk'), request('/api', { headers: page }), request('/webhooks', { headers: page }),
      request('/favicon.ico', { headers: page }), request('/', { method: 'POST', headers: page })])
      expect(isPageNavigation(refused), refused.url).toBe(false);
  });
});

describe('gym-app gyms suspend and resume', () => {
  const run = async (args: string[], options: Parameters<typeof createStatusSubcommands>[0]) => {
    const stdout = vi.fn(), stderr = vi.fn();
    const code = await createGymsCommand(undefined, createStatusSubcommands(options)).run(args, { stdout, stderr });
    return { code, stdout: stdout.mock.calls.map((call) => call[0]), stderr: stderr.mock.calls.map((call) => call[0]) };
  };

  it('gives the same result as the operator API', async () => {
    const { a, b } = await createTwoGyms(database), clock = new TestClock('2026-12-01T12:00:00Z');
    const options = { mode: 'multi' as const, scope: database.forGym, clock };
    const before = await gymRows(database, a.id), otherBefore = await gymRows(database, b.id);
    expect(await run(['suspend', a.id], options)).toEqual({ code: 0, stdout: [JSON.stringify({ gymId: a.id, status: 'suspended' })], stderr: [] });
    expect(await run(['suspend', a.id], options)).toEqual({ code: 0, stdout: [JSON.stringify({ gymId: a.id, status: 'suspended' })], stderr: [] });
    expect((await gymRows(database, a.id)).gym).toEqual([{ ...before.gym[0], status: 'suspended', revision: before.gym[0]!.revision + 1,
      updatedAt: clock.now() }]);
    expect(await run(['resume', a.id], options)).toEqual({ code: 0, stdout: [JSON.stringify({ gymId: a.id, status: 'active' })], stderr: [] });
    const after = await gymRows(database, a.id);
    expect(after.gym).toEqual([{ ...before.gym[0], revision: before.gym[0]!.revision + 2, updatedAt: clock.now() }]);
    expect(after.audits.slice(before.audits.length).map((row) => [row.action, row.actorKind]))
      .toEqual([['gym.suspended', 'operator'], ['gym.resumed', 'operator']]);
    expect(await gymRows(database, b.id)).toEqual(otherBefore);

    await setStatus(a, 'deleting');
    expect(await run(['suspend', a.id], options)).toMatchObject({ code: 1, stderr: ["A deleting gym can't be suspended."] });
    expect(await run(['resume', uuidv7()], options)).toMatchObject({ code: 1, stderr: ['Gym not found.'] });
  });

  it('refuses a single-gym install, a malformed ID and a wrong argument count', async () => {
    const { a } = await createTwoGyms(database), before = await gymRows(database, a.id);
    expect(await run(['suspend', a.id], { mode: 'single', scope: database.forGym }))
      .toEqual({ code: 1, stdout: [], stderr: ['Gym suspend requires TENANCY=multi'] });
    expect(await run(['resume', 'not-a-gym'], { mode: 'multi', scope: database.forGym }))
      .toEqual({ code: 1, stdout: [], stderr: ['Invalid gym ID'] });
    expect(await run(['suspend'], { mode: 'multi', scope: database.forGym }))
      .toEqual({ code: 2, stdout: [], stderr: ['Usage: gyms suspend <gym-id>'] });
    expect(await gymRows(database, a.id)).toEqual(before);
  });
});
