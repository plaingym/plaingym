// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, gymDomains, gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { isInTransaction } from '@plaingym/shared/transaction';
import type { RequestEnvironment } from '../../core/context.js';
import { createTenantResolver } from '../../core/tenancy.js';
import { createHostnamesSubcommand } from '../../cli/gyms-hostnames.js';
import { createTwoGyms, gymRows, operatorTestApi, type TestGym } from './fixture.test-helper.js';
import { createHostnameCheck, hostnameCheckPath } from './hostname-check.js';
import { createOperatorHostnameService } from './hostnames.js';

const database = useTestDatabase();
let a: TestGym, b: TestGym;
beforeAll(async () => { ({ a, b } = await createTwoGyms(database)); });

/** The gym app's tenant resolution: 200 with the gym's ID, or 404. */
const resolver = new Hono<RequestEnvironment>();
resolver.use('*', createTenantResolver({ mode: 'multi', system: database.forSystem }));
resolver.get('/', (c) => c.text(c.get('context').gym.gymId));
const resolves = async (hostname: string) => {
  const response = await resolver.request('/', { headers: { host: hostname } });
  return response.status === 200 ? response.text() : response.status;
};
/** The served check route in front of a gym app that answers every other request 204. */
const served = new Hono<RequestEnvironment>();
served.use('*', createHostnameCheck({ system: database.forSystem }));
served.all('*', (c) => c.body(null, 204));
type Fetch = typeof fetch;
/** An outbound fetch that reaches this install: the request goes to the check route with the URL's host. */
const fetches: { url: string; redirect: RequestRedirect | undefined; inTransaction: boolean }[] = [];
const throughInstall = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  fetches.push({ url: url.href, redirect: init?.redirect, inTransaction: isInTransaction() });
  return served.request(url.pathname, { headers: { host: url.host } });
}) as typeof fetch;
const fetchReturning = (response: () => Response) => (async () => response()) as unknown as typeof fetch;

const custom = (gym: TestGym, label: string) => `${label}.${gym.slug}.example.test`;
const rowOf = async (hostname: string) => (await database.forSystem((tx) => tx.select().from(gymDomains).where(eq(gymDomains.hostname, hostname))))[0];
const audits = (gymId: string, action: string) => database.forGym(gymId, (tx) => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, action))));
const send = (api: ReturnType<typeof operatorTestApi>, method: string, path: string, body?: unknown) => api.request(path, {
  method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
const hostnamePath = (gym: TestGym, hostname?: string, verify = false) =>
  `/api/operator/gyms/${gym.id}/hostnames${hostname ? `/${hostname}` : ''}${verify ? '/verify' : ''}`;
/** `gym-app gyms hostnames`, run against the test database. */
const run = async (args: string[], fetch: Fetch = throughInstall) => {
  const out: string[] = [], err: string[] = [];
  const service = () => createOperatorHostnameService({ scope: database.forGym, clock: operatorTestApi(database).clock, fetch });
  const code = await createHostnamesSubcommand(service).run(args, { stdout: (line) => out.push(line), stderr: (line) => err.push(line) });
  return { code, out, err };
};
/** What the check path answers for `hostname`: the token it serves, or 404. */
const servedToken = async (hostname: string) => {
  const response = await served.request(hostnameCheckPath, { headers: { host: hostname } });
  return response.status === 200 ? response.text() : response.status;
};

describe('adding a hostname', () => {
  it('stores an unverified custom hostname that doesn\'t resolve, once, with an operator audit row', async () => {
    const api = operatorTestApi(database), hostname = custom(a, 'added');
    const response = await send(api, 'POST', hostnamePath(a), { hostname: ` ${hostname.toUpperCase()}. ` });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { hostname, kind: 'custom', verifiedAt: null } });
    expect(await resolves(hostname)).toBe(404);
    const again = await send(api, 'POST', hostnamePath(a), { hostname });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ data: { hostname, kind: 'custom', verifiedAt: null } });
    const added = await audits(a.id, 'gym.hostname_added');
    expect(added).toEqual([expect.objectContaining({ actorKind: 'operator', actorUserId: null, actorDeviceId: null, targetType: 'gym_domain',
      targetId: (await rowOf(hostname))!.id, after: { hostname, kind: 'custom' } })]);
  });

  it('answers 409 for a hostname gym B holds, and leaves B\'s rows exactly as they were', async () => {
    const api = operatorTestApi(database), heldByB = custom(b, 'held');
    await database.forSystem((tx) => tx.insert(gymDomains).values({ gymId: b.id, hostname: heldByB, kind: 'custom' }));
    const before = await gymRows(database, b.id);
    for (const hostname of [b.hostname, heldByB]) {
      const response = await send(api, 'POST', hostnamePath(a), { hostname });
      expect(response.status, hostname).toBe(409);
      expect((await response.json()).error.code).toBe('conflict');
    }
    expect(await gymRows(database, b.id)).toEqual(before);
    expect(await resolves(b.hostname)).toBe(b.id);
  });

  it('answers 400 for a hostname that isn\'t one, and 404 for an unknown gym', async () => {
    const api = operatorTestApi(database);
    for (const hostname of ['a b.example.test', 'x@y.example.test', 'bad..example.test', 'a.example.test/path']) {
      expect((await send(api, 'POST', hostnamePath(a), { hostname })).status, hostname).toBe(400);
    }
    const unknown = { id: uuidv7() } as TestGym;
    expect((await send(api, 'POST', hostnamePath(unknown), { hostname: 'unknown-gym.example.test' })).status).toBe(404);
  });
});

describe('verifying a hostname', () => {
  it('fetches the served token back through https://<hostname>, outside every transaction, and then resolves it', async () => {
    const api = operatorTestApi(database, { fetch: throughInstall }), hostname = custom(a, 'verified');
    await send(api, 'POST', hostnamePath(a), { hostname });
    fetches.length = 0;
    const response = await send(api, 'POST', hostnamePath(a, hostname, true));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { hostname, kind: 'custom', verifiedAt: '2026-12-01T12:00:00.000Z' } });
    expect(fetches).toEqual([{ url: `https://${hostname}${hostnameCheckPath}`, redirect: 'manual', inTransaction: false }]);
    expect(await resolves(hostname)).toBe(a.id);
    expect(await rowOf(hostname)).toMatchObject({ verificationToken: null });
    expect(await audits(a.id, 'gym.hostname_verified')).toEqual([expect.objectContaining({ actorKind: 'operator', targetType: 'gym_domain' })]);
    // Verified: the token is gone, so the check route answers 404, and verifying again fetches nothing.
    expect((await served.request(hostnameCheckPath, { headers: { host: hostname } })).status).toBe(404);
    fetches.length = 0;
    expect((await send(api, 'POST', hostnamePath(a, hostname, true))).status).toBe(200);
    expect(fetches).toEqual([]);
  });

  const failures: [string, () => typeof fetch][] = [
    ['unreachable', () => (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch],
    ['redirect', () => fetchReturning(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/' } }))],
    ['status', () => fetchReturning(() => new Response('nope', { status: 404 }))],
    ['mismatch', () => fetchReturning(() => new Response('some other body'))],
    ['too_large', () => fetchReturning(() => new Response('x'.repeat(1025)))],
  ];
  it.each(failures)('answers 409 (%s) and leaves the hostname unverified', async (reason, makeFetch) => {
    const api = operatorTestApi(database, { fetch: makeFetch() }), hostname = custom(a, `fails-${reason.replace('_', '-')}`);
    await send(api, 'POST', hostnamePath(a), { hostname });
    const response = await send(api, 'POST', hostnamePath(a, hostname, true));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toMatchObject({ code: 'conflict', details: { reason: [reason] } });
    expect(JSON.stringify(body)).not.toContain('some other body');
    expect(await rowOf(hostname)).toMatchObject({ verifiedAt: null, verificationToken: null });
    expect(await servedToken(hostname)).toBe(404);
    expect(await resolves(hostname)).toBe(404);
    expect(await audits(a.id, 'gym.hostname_verified').then((rows) => rows.filter((row) => (row.after as { hostname: string }).hostname === hostname)))
      .toEqual([]);
  });

  it('gives up after its time limit, and leaves the hostname unverified', async () => {
    const hanging = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;
    const service = createOperatorHostnameService({ scope: database.forGym, clock: operatorTestApi(database).clock, fetch: hanging }, { timeoutMs: 50 });
    const hostname = custom(a, 'slow');
    await service.add(a.id, hostname);
    await expect(service.verify(a.id, hostname)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['timeout'] } });
    expect(await rowOf(hostname)).toMatchObject({ verifiedAt: null, verificationToken: null });
    expect(await servedToken(hostname)).toBe(404);
    expect(await resolves(hostname)).toBe(404);
  });

  it('reads a body of exactly 1 KB, which still verifies only if it is the token', async () => {
    const service = (fetch: Fetch) => createOperatorHostnameService({ scope: database.forGym, clock: operatorTestApi(database).clock, fetch });
    const hostname = custom(a, 'exact');
    await service(throughInstall).add(a.id, hostname);
    await expect(service(fetchReturning(() => new Response('x'.repeat(1024)))).verify(a.id, hostname))
      .rejects.toMatchObject({ details: { reason: ['mismatch'] } });
  });

  it('refuses to verify a hostname removed while it was being checked', async () => {
    const hostname = custom(a, 'raced');
    const racing = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await throughInstall(input, init);
      await database.forSystem((tx) => tx.delete(gymDomains).where(eq(gymDomains.hostname, hostname)));
      return response;
    }) as typeof fetch;
    const api = operatorTestApi(database, { fetch: racing });
    await send(api, 'POST', hostnamePath(a), { hostname });
    const response = await send(api, 'POST', hostnamePath(a, hostname, true));
    expect(response.status).toBe(409);
    expect(await rowOf(hostname)).toBeUndefined();
    expect(await resolves(hostname)).toBe(404);
  });

  it('answers 404 for gym B\'s hostname through gym A, fetching nothing and leaving B\'s rows as they were', async () => {
    const heldByB = custom(b, 'unverified');
    await database.forSystem((tx) => tx.insert(gymDomains).values({ gymId: b.id, hostname: heldByB, kind: 'custom' }));
    const api = operatorTestApi(database, { fetch: throughInstall });
    const before = await gymRows(database, b.id);
    fetches.length = 0;
    for (const hostname of [heldByB, b.hostname, 'nobody.example.test']) {
      expect((await send(api, 'POST', hostnamePath(a, hostname, true))).status, hostname).toBe(404);
      expect((await send(api, 'DELETE', hostnamePath(a, hostname))).status, hostname).toBe(404);
    }
    expect(fetches).toEqual([]);
    expect(await gymRows(database, b.id)).toEqual(before);
  });
});

describe('two verifies of one hostname at once', () => {
  const overtaken = { error: { code: 'conflict', message: 'The hostname changed while it was being checked; verify it again.' } };
  const elsewhere = fetchReturning(() => new Response('some other server'));

  /** An added hostname with two verifies under way: each has stored its token, and neither check is answered yet. */
  async function overlap(label: string) {
    // Each check waits here until the test answers it with a fetch of its choice.
    const held: ((answerWith: Fetch) => void)[] = [];
    const holding = ((input: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      held.push((answerWith) => { answerWith(input, init).then(resolve, reject); });
    })) as Fetch;
    const api = operatorTestApi(database, { fetch: holding }), hostname = custom(a, label);
    await send(api, 'POST', hostnamePath(a), { hostname });
    const start = async (count: number) => {
      const response = send(api, 'POST', hostnamePath(a, hostname, true));
      await vi.waitFor(() => expect(held).toHaveLength(count), { timeout: 10_000 });
      const token = (await rowOf(hostname))!.verificationToken!;
      return { token, finish: async (answerWith: Fetch) => {
        held[count - 1]!(answerWith);
        const answered = await response;
        return { status: answered.status, body: await answered.json() };
      } };
    };
    const older = await start(1), newer = await start(2);
    expect(newer.token).not.toBe(older.token);
    return { hostname, older, newer };
  }

  it('tells the older one the hostname changed, keeps serving the newer token, and the newer one verifies', async () => {
    const { hostname, older, newer } = await overlap('overlap-older-first');
    // The install serves the newer token, so the older check reads a body that isn't its own.
    const lost = await older.finish(throughInstall);
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject(overtaken);
    expect(lost.body.error.details).toBeUndefined();
    expect(await servedToken(hostname)).toBe(newer.token);
    expect((await newer.finish(throughInstall)).status).toBe(200);
    expect(await resolves(hostname)).toBe(a.id);
  });

  it('tells the older one the hostname changed after the newer one has verified it', async () => {
    const { hostname, older, newer } = await overlap('overlap-newer-first');
    expect((await newer.finish(throughInstall)).status).toBe(200);
    // The check path now answers 404, which is no fault of the hostname's.
    const lost = await older.finish(throughInstall);
    expect(lost.status).toBe(409);
    expect(lost.body).toMatchObject(overtaken);
    expect(lost.body.error.details).toBeUndefined();
    expect(await resolves(hostname)).toBe(a.id);
  });

  it('never clears the newer token when the older check fails, and the newer failure gives its own reason', async () => {
    const { hostname, older, newer } = await overlap('overlap-both-fail');
    expect((await older.finish(elsewhere)).body).toMatchObject(overtaken);
    expect(await servedToken(hostname)).toBe(newer.token);
    const failure = await newer.finish(elsewhere);
    expect(failure.status).toBe(409);
    expect(failure.body.error.details).toEqual({ reason: ['mismatch'] });
    expect(await servedToken(hostname)).toBe(404);
    expect(await resolves(hostname)).toBe(404);
  });

  it('tells the older one the hostname changed after the newer one has failed', async () => {
    const { hostname, older, newer } = await overlap('overlap-newer-fails');
    expect((await newer.finish(elsewhere)).body.error.details).toEqual({ reason: ['mismatch'] });
    expect(await servedToken(hostname)).toBe(404);
    const lost = await older.finish(throughInstall);
    expect(lost.body).toMatchObject(overtaken);
    expect(lost.body.error.details).toBeUndefined();
    expect(await rowOf(hostname)).toMatchObject({ verifiedAt: null, verificationToken: null });
  });
});

describe('IP addresses and single-label names', () => {
  const refused = ['10.0.0.5', '10.0.0.5:443', '2130706433', '0x7f.1', '::1', '[::1]', '[2001:db8::1]:443', 'localhost', 'LocalHost.'];

  it('are refused by add with 400, through the API and the command, writing nothing', async () => {
    const api = operatorTestApi(database), before = await gymRows(database, a.id);
    for (const hostname of refused) {
      const response = await send(api, 'POST', hostnamePath(a), { hostname });
      expect(response.status, hostname).toBe(400);
      expect((await response.json()).error.code).toBe('invalid_request');
      const command = await run(['add', a.id, hostname]);
      expect(command, hostname).toMatchObject({ code: 1, out: [] });
      expect(command.err[0], hostname).toMatch(/hostname/i);
    }
    expect(await gymRows(database, a.id)).toEqual(before);
  });

  it('are answered unchanged by add when the gym already holds them, through the API and the command, writing nothing', async () => {
    const verifiedAt = new Date('2026-11-01T00:00:00Z');
    const held = [{ hostname: '10.0.0.7', kind: 'custom' as const, verifiedAt }, { hostname: 'frontdesk', kind: 'custom' as const, verifiedAt: null }];
    await database.forSystem((tx) => tx.insert(gymDomains).values(held.map((row) => ({ gymId: b.id, ...row }))));
    const api = operatorTestApi(database), before = await gymRows(database, b.id);
    for (const row of held) {
      const unchanged = { ...row, verifiedAt: row.verifiedAt?.toISOString() ?? null };
      const added = await send(api, 'POST', hostnamePath(b), { hostname: row.hostname });
      expect(added.status, row.hostname).toBe(200);
      expect(await added.json()).toEqual({ data: unchanged });
      expect(await run(['add', b.id, row.hostname])).toEqual({ code: 0, out: [JSON.stringify(unchanged)], err: [] });
      // For another gym it is no different from one nobody holds.
      expect((await send(api, 'POST', hostnamePath(a), { hostname: row.hostname })).status, row.hostname).toBe(400);
    }
    expect(await gymRows(database, b.id)).toEqual(before);
    await database.forSystem((tx) => tx.delete(gymDomains).where(inArray(gymDomains.hostname, held.map((row) => row.hostname))));
  });

  it('are refused by verify with 400, fetching nothing, unless already verified, and one stored earlier can still be removed', async () => {
    // Gym B holds them, so the removals leave gym A's audit rows to the removal tests below.
    const verifiedAt = new Date('2026-11-01T00:00:00Z');
    await database.forSystem((tx) => tx.insert(gymDomains).values([
      { gymId: b.id, hostname: '10.0.0.9', kind: 'custom', verifiedAt },
      { gymId: b.id, hostname: 'intranet', kind: 'custom' },
    ]));
    const api = operatorTestApi(database, { fetch: throughInstall }), before = await gymRows(database, b.id);
    fetches.length = 0;
    // One the gym holds unverified, and ones it doesn't hold.
    for (const hostname of ['intranet', '10.0.0.10', 'localhost']) {
      expect((await send(api, 'POST', hostnamePath(b, hostname, true))).status, hostname).toBe(400);
      expect(await run(['verify', b.id, hostname]), hostname).toMatchObject({ code: 1, out: [] });
    }
    // Another gym's verified one is no different from one nobody holds.
    expect((await send(api, 'POST', hostnamePath(a, '10.0.0.9', true))).status).toBe(400);
    const unchanged = { hostname: '10.0.0.9', kind: 'custom', verifiedAt: verifiedAt.toISOString() };
    const verified = await send(api, 'POST', hostnamePath(b, '10.0.0.9', true));
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({ data: unchanged });
    expect(await run(['verify', b.id, '10.0.0.9'])).toEqual({ code: 0, out: [JSON.stringify(unchanged)], err: [] });
    expect(fetches).toEqual([]);
    expect(await gymRows(database, b.id)).toEqual(before);
    expect((await send(api, 'DELETE', hostnamePath(b, '10.0.0.9'))).status).toBe(200);
    expect(await run(['remove', b.id, 'intranet'])).toEqual({ code: 0, out: [JSON.stringify({ removed: true })], err: [] });
    expect(await rowOf('10.0.0.9')).toBeUndefined();
    expect(await rowOf('intranet')).toBeUndefined();
  });
});

describe('the served check token', () => {
  it('answers only an unverified hostname with a check pending, as plain text that is never cached', async () => {
    const hostname = custom(a, 'served');
    await database.forSystem((tx) => tx.insert(gymDomains).values({ gymId: a.id, hostname, kind: 'custom', verificationToken: 'pending-check' }));
    const response = await served.request(hostnameCheckPath, { headers: { host: `${hostname.toUpperCase()}:443` } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pending-check');
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const host of [a.hostname, 'nobody.example.test', custom(a, 'added'), 'bad host']) {
      const missing = await served.request(hostnameCheckPath, { headers: { host } });
      expect(missing.status, host).toBe(404);
      expect(missing.headers.get('cache-control')).toBe('no-store');
    }
    expect((await served.request(hostnameCheckPath, { method: 'POST', headers: { host: hostname } })).status).toBe(405);
    expect((await served.request('/other', { headers: { host: hostname } })).status).toBe(204);
  });
});

describe('removing a hostname', () => {
  it('removes a verified custom hostname, which then stops resolving', async () => {
    const api = operatorTestApi(database, { fetch: throughInstall }), hostname = custom(a, 'removed');
    await send(api, 'POST', hostnamePath(a), { hostname });
    await send(api, 'POST', hostnamePath(a, hostname, true));
    expect(await resolves(hostname)).toBe(a.id);
    const response = await send(api, 'DELETE', hostnamePath(a, hostname));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { removed: true } });
    expect(await resolves(hostname)).toBe(404);
    expect(await rowOf(hostname)).toBeUndefined();
    expect(await audits(a.id, 'gym.hostname_removed')).toEqual([expect.objectContaining({ actorKind: 'operator', after: { hostname, kind: 'custom' } })]);
  });

  it('answers 409 for the default hostname and for the gym\'s last verified one', async () => {
    const api = operatorTestApi(database);
    const response = await send(api, 'DELETE', hostnamePath(a, a.hostname));
    expect(response.status).toBe(409);
    expect(await resolves(a.hostname)).toBe(a.id);
    // A gym whose only verified hostname is a custom one: that one stays, an unverified one goes.
    const c = { id: uuidv7(), slug: `operator-c-${uuidv7().slice(-12)}` } as TestGym, only = custom(c, 'only'), pending = custom(c, 'pending');
    await database.forSystem(async (tx) => {
      await tx.insert(gyms).values({ id: c.id, name: 'Gym C', slug: c.slug });
      await tx.insert(gymDomains).values([{ gymId: c.id, hostname: only, kind: 'custom', verifiedAt: new Date() },
        { gymId: c.id, hostname: pending, kind: 'custom' }]);
    });
    expect((await send(api, 'DELETE', hostnamePath(c, only))).status).toBe(409);
    expect(await resolves(only)).toBe(c.id);
    expect((await send(api, 'DELETE', hostnamePath(c, pending))).status).toBe(200);
    expect(await rowOf(pending)).toBeUndefined();
  });
});

describe('gym-app gyms hostnames', () => {
  it('adds, verifies and removes with the operator API\'s answers', async () => {
    const hostname = custom(a, 'cli');
    expect(await run(['add', a.id, hostname])).toEqual({ code: 0, out: [JSON.stringify({ hostname, kind: 'custom', verifiedAt: null })], err: [] });
    expect(await resolves(hostname)).toBe(404);
    const verified = await run(['verify', a.id, hostname]);
    expect(verified.code).toBe(0);
    expect(JSON.parse(verified.out[0]!)).toEqual({ hostname, kind: 'custom', verifiedAt: '2026-12-01T12:00:00.000Z' });
    expect(await resolves(hostname)).toBe(a.id);
    expect(await run(['remove', a.id, hostname])).toEqual({ code: 0, out: [JSON.stringify({ removed: true })], err: [] });
    expect(await resolves(hostname)).toBe(404);
  });

  it('refuses as the operator API does, and leaves gym B\'s rows as they were', async () => {
    const before = await gymRows(database, b.id), failing = custom(a, 'cli-fails');
    const held = await run(['add', a.id, b.hostname]);
    expect(held).toMatchObject({ code: 1, out: [] });
    expect(held.err[0]).toContain('Another gym holds this hostname');
    expect(await run(['add', a.id, failing])).toMatchObject({ code: 0 });
    const mismatch = await run(['verify', a.id, failing], fetchReturning(() => new Response('wrong')));
    expect(mismatch).toMatchObject({ code: 1, out: [] });
    expect(mismatch.err[0]).toContain('(mismatch)');
    expect(await resolves(failing)).toBe(404);
    expect((await run(['remove', a.id, a.hostname])).err[0]).toContain('default hostname');
    expect((await run(['remove', a.id, b.hostname])).err).toEqual(['Not found.']);
    expect((await run(['verify', 'not-a-gym', failing])).err).toEqual(['Not found.']);
    expect(await gymRows(database, b.id)).toEqual(before);
  });

  it('prints its usage for a missing or unknown action', async () => {
    for (const args of [[], ['list', a.id, 'x.example.test'], ['add', a.id]]) {
      const result = await run(args);
      expect(result.code).toBe(2);
      expect(result.err[0]).toContain('gyms hostnames add <gym-id> <hostname>');
    }
  });
});
