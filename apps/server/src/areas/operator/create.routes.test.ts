// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, gyms, staffRoles } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { AppError } from '@plaingym/shared';
import { operatorContracts } from '@plaingym/shared/contracts';
import { isInTransaction } from '@plaingym/shared/transaction';
import { createGymService, createGymsCommand } from '../../cli/gyms.js';
import { TestClock } from '../../core/clock.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { authConfig } from '../../infra/auth/config.js';
import { createAuthService } from '../../infra/auth/service.js';
import { createOwnerService } from '../staff/auth.owner.js';
import { createTwoGyms, gymRows, operatorTestApi, type TestGym } from './fixture.test-helper.js';

const database = useTestDatabase(), clock = new TestClock('2026-12-01T12:00:00Z'), key = parseEncryptionKey('ab'.repeat(32));
const config = authConfig({ AUTH_SECRET: 'operator-create-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'off' }, false);
/** Every login link the owner service sent, as the email carries it. */
const links: { email: string; url: string }[] = [];
const auth = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ email, url }) => {
  expect(isInTransaction()).toBe(false);
  links.push({ email, url });
} });
const provisionOwner = createOwnerService({ accounts: createAccountService(config, () => database.system.db), clock,
  sendMagicLink: async (input) => { await auth.bind({ gymId: input.gymId, origin: input.origin, clientIp: '127.0.0.1' }).sendLoginLink(input.email); } });
const createGym = createGymService({ mode: 'multi', demo: false, system: database.forSystem, clock, key, provisionOwner });

let a: TestGym, b: TestGym;
beforeAll(async () => { ({ a, b } = await createTwoGyms(database)); });

const path = operatorContracts.createGym.path;
const post = (body: unknown, overrides: Parameters<typeof operatorTestApi>[1] = {}) =>
  operatorTestApi(database, { createGym, clock, ...overrides })
    .request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const details = (label: string) => ({ slug: `created-${label}`, hostname: `Created-${label}.Example.test`, ownerEmail: `Owner-${label}@Example.test`,
  name: `Created ${label}`, timezone: 'America/Vancouver', currency: 'CAD' });
const gymsWithSlug = (slug: string) => database.forSystem((tx) => tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.slug, slug)));
const createdAudits = (gymId: string) => database.forGym(gymId, (tx) =>
  tx.select().from(auditEvents).where(eq(auditEvents.action, 'gym.created')));

describe('POST /api/operator/gyms', () => {
  it('creates the gym, sends its first owner a login link at its hostname and audits it as the operator', async () => {
    const response = await post(details('one'));
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { data } = operatorContracts.createGym.response.parse(await response.json());
    expect(data.delivery).toBe('email');
    expect(await gymsWithSlug('created-one')).toEqual([{ id: data.gymId }]);
    expect((await gymRows(database, data.gymId)).hostnames).toMatchObject([{ hostname: 'created-one.example.test', kind: 'default' }]);

    const sent = links.filter((link) => link.email === 'owner-one@example.test');
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).origin).toBe('https://created-one.example.test');
    // The link signs the owner in to this gym at its hostname.
    const bound = auth.bind({ gymId: data.gymId, origin: 'https://created-one.example.test', clientIp: '127.0.0.1' });
    const verified = await bound.handler(new Request(sent[0]!.url));
    expect(verified.status).toBe(302);
    const cookie = verified.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    expect(await bound.getSession(new Request('https://created-one.example.test/api/auth/get-session', { headers: { cookie } })))
      .toEqual({ userId: data.userId });

    expect(await createdAudits(data.gymId)).toMatchObject([{ actorKind: 'operator', actorUserId: null, actorDeviceId: null, targetId: data.gymId }]);
    // The login and the owner role the same create made name the operator too.
    const audits = await database.forGym(data.gymId, (tx) => tx.select().from(auditEvents));
    for (const action of ['auth.user_created', 'auth.owner_provisioned'])
      expect(audits.filter((event) => event.action === action), action)
        .toMatchObject([{ actorKind: 'operator', actorUserId: null, actorDeviceId: null, targetId: data.userId }]);
  });

  it('answers a repeat of a finished create with 409, granting and sending nothing, even after staff removed the owner', async () => {
    const first = operatorContracts.createGym.response.parse(await (await post(details('replay'))).json()).data;
    await database.forGym(first.gymId, (tx) => tx.delete(staffRoles).where(eq(staffRoles.userId, first.userId)));
    const sentBefore = links.length;
    const replay = await post(details('replay'));
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['already_created'], gymId: [first.gymId] } } });
    expect(await database.forGym(first.gymId, (tx) => tx.select().from(staffRoles))).toEqual([]);
    expect(links).toHaveLength(sentBefore);
    expect(await gymsWithSlug('created-replay')).toHaveLength(1);
    expect(await createdAudits(first.gymId)).toHaveLength(1);
  });

  it('finishes a create whose sign-in link failed when the identical request is sent again: one grant, one link', async () => {
    let fail = true;
    const flaky = createOwnerService({ accounts: createAccountService(config, () => database.system.db), clock, sendMagicLink: async (input) => {
      if (fail) throw new AppError('unavailable', 'Owner email delivery requires SMTP');
      await auth.bind({ gymId: input.gymId, origin: input.origin, clientIp: '127.0.0.1' }).sendLoginLink(input.email);
    } });
    const createFlaky = createGymService({ mode: 'multi', demo: false, system: database.forSystem, clock, key, provisionOwner: flaky });
    const failed = await post(details('resend'), { createGym: createFlaky });
    expect(failed.status).toBe(503);
    expect(links.filter((link) => link.email === 'owner-resend@example.test')).toEqual([]);
    fail = false;
    const retry = await post(details('resend'), { createGym: createFlaky });
    expect(retry.status).toBe(201);
    const { data } = operatorContracts.createGym.response.parse(await retry.json());
    expect(await gymsWithSlug('created-resend')).toEqual([{ id: data.gymId }]);
    expect(links.filter((link) => link.email === 'owner-resend@example.test')).toHaveLength(1);
    expect(await database.forGym(data.gymId, (tx) => tx.select({ userId: staffRoles.userId, role: staffRoles.role }).from(staffRoles)))
      .toEqual([{ userId: data.userId, role: 'owner' }]);
    const audits = await database.forGym(data.gymId, (tx) => tx.select().from(auditEvents));
    expect(audits.filter((event) => event.action === 'auth.owner_provisioned')).toHaveLength(1);
    expect((await post(details('resend'), { createGym: createFlaky })).status).toBe(409);
  });

  /** A create whose owner was made and whose sign-in link then failed. */
  async function failedSend(label: string) {
    const provision = createOwnerService({ accounts: createAccountService(config, () => database.system.db), clock,
      sendMagicLink: async () => { throw new AppError('unavailable', 'Owner email delivery requires SMTP'); } });
    const failing = createGymService({ mode: 'multi', demo: false, system: database.forSystem, clock, key, provisionOwner: provision });
    expect((await post(details(label), { createGym: failing })).status).toBe(503);
    const gymId = (await gymsWithSlug(`created-${label}`))[0]!.id;
    const roles = () => database.forGym(gymId, (tx) => tx.select({ userId: staffRoles.userId, role: staffRoles.role }).from(staffRoles));
    const [owner] = await roles();
    expect(owner).toMatchObject({ role: 'owner' });
    return { gymId, userId: owner!.userId, roles };
  }

  it('grants and sends nothing on the retry of a failed send once the owner was removed, through the API and the command', async () => {
    const { gymId, userId, roles } = await failedSend('removed');
    await database.forGym(gymId, (tx) => tx.delete(staffRoles).where(eq(staffRoles.userId, userId)));
    const before = await gymRows(database, gymId), sentBefore = links.length;
    const retry = await post(details('removed'));
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['already_created'], gymId: [gymId] } } });
    const input = details('removed'), stderr: string[] = [];
    expect(await createGymsCommand(createGym).run(['create', input.slug, input.hostname, input.ownerEmail, input.name, input.timezone, input.currency],
      { stdout: () => {}, stderr: (line) => stderr.push(line) })).toBe(1);
    expect(stderr).toEqual(['This gym was already created and its first owner set up; nothing was granted or sent']);
    expect(await roles()).toEqual([]);
    expect(links).toHaveLength(sentBefore);
    // Only the finished mark changed.
    const settings = { ...before.gym[0]!.settings as object, bootstrapFinishedAt: clock.now().toISOString() };
    expect(await gymRows(database, gymId)).toEqual({ ...before, gym: [{ ...before.gym[0]!, settings }] });
  });

  it('sends no link to an owner who was removed, refused on a retry, and later given a role again', async () => {
    const { gymId, userId, roles } = await failedSend('returned');
    await database.forGym(gymId, (tx) => tx.delete(staffRoles).where(eq(staffRoles.userId, userId)));
    expect((await post(details('returned'))).status).toBe(409);
    await database.forGym(gymId, (tx) => tx.insert(staffRoles).values({ gymId, userId, role: 'coach', createdAt: clock.now() }));
    const sentBefore = links.length, again = await post(details('returned'));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['already_created'], gymId: [gymId] } } });
    expect(await roles()).toEqual([{ userId, role: 'coach' }]);
    expect(links).toHaveLength(sentBefore);
  });

  it('only sends the link on the retry when the owner has another role by then', async () => {
    const { gymId, userId, roles } = await failedSend('demoted');
    await database.forGym(gymId, (tx) => tx.update(staffRoles).set({ role: 'coach' }).where(eq(staffRoles.userId, userId)));
    expect((await post(details('demoted'))).status).toBe(201);
    expect(await roles()).toEqual([{ userId, role: 'coach' }]);
    expect(links.filter((link) => link.email === 'owner-demoted@example.test')).toHaveLength(1);
  });

  it.each(['10.0.0.5', 'localhost'])('refuses %s as a new gym\'s hostname, through the API and the command, leaving no gym', async (hostname) => {
    const input = { ...details('address'), hostname }, sentBefore = links.length;
    const args = ['create', input.slug, hostname, input.ownerEmail, input.name, input.timezone, input.currency];
    const run = async (create: typeof createGym) => {
      const stderr: string[] = [];
      expect(await createGymsCommand(create).run(args, { stdout: () => {}, stderr: (line) => stderr.push(line) })).toBe(1);
      return stderr;
    };
    const response = await post(input);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', message: expect.stringContaining('domain name') } });
    expect(await run(createGym)).toEqual(['A hostname must be a domain name with a dot, not an IP address.']);
    // A single-gym install creates its gym in setup, so there the create is refused as for any other hostname.
    const single = createGymService({ mode: 'single', demo: false, system: database.forSystem, clock, key, provisionOwner });
    expect((await post(input, { createGym: single })).status).toBe(403);
    expect(await run(single)).toEqual(['Gym creation requires TENANCY=multi']);
    expect(await gymsWithSlug(input.slug)).toEqual([]);
    expect(links).toHaveLength(sentBefore);
  });

  it('answers 409 for a hostname gym B holds, creates no gym and leaves B as it was', async () => {
    const before = await gymRows(database, b.id), sentBefore = links.length;
    const response = await post({ ...details('clash'), hostname: b.hostname.toUpperCase() });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict' } });
    expect(await gymsWithSlug('created-clash')).toEqual([]);
    expect(await gymRows(database, b.id)).toEqual(before);
    expect(links).toHaveLength(sentBefore);
    // The slug is still free once the operator picks a free hostname.
    expect((await post(details('clash'))).status).toBe(201);
  });

  it('answers 409 for another gym\'s slug with other details, leaving that gym as it was', async () => {
    const before = await gymRows(database, a.id);
    const response = await post({ ...details('slug'), slug: a.slug });
    expect(response.status).toBe(409);
    expect(await gymRows(database, a.id)).toEqual(before);
  });

  it('refuses in a demo install and creates nothing', async () => {
    const demo = createGymService({ mode: 'multi', demo: true, system: database.forSystem, clock, key, provisionOwner });
    const response = await post(details('demo'), { createGym: demo });
    expect(response.status).toBe(403);
    expect(await gymsWithSlug('created-demo')).toEqual([]);
  });

  it('answers 400 for details the command would refuse, before reserving anything', async () => {
    for (const body of [{ ...details('bad'), slug: 'Bad Slug' }, { ...details('bad'), timezone: 'PST' }, { ...details('bad'), currency: 'cad' },
      { ...details('bad'), ownerEmail: 'not-an-email' }, { ...details('bad'), hostname: 'bad/path' }, { ...details('bad'), extra: true }]) {
      const response = await post(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await gymsWithSlug('created-bad')).toEqual([]);
  });

  it('gives the same result as gyms create, which also audits the operator', async () => {
    const stdout: string[] = [], stderr: string[] = [];
    const io = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) };
    const command = createGymsCommand(createGym);
    const input = details('cli');
    const args = ['create', input.slug, input.hostname, input.ownerEmail, input.name, input.timezone, input.currency];
    expect(await command.run(args, io)).toBe(0);
    const printed = JSON.parse(stdout[0]!) as { gymId: string; userId: string; delivery: string };
    expect(await gymsWithSlug(input.slug)).toEqual([{ id: printed.gymId }]);
    expect(printed.delivery).toBe('email');
    expect(await createdAudits(printed.gymId)).toMatchObject([{ actorKind: 'operator' }]);
    // The same gym through the API is the finished create; the command says so in plain words.
    const response = await post(input);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['already_created'] } } });
    expect(await command.run(args, io)).toBe(1);
    expect(await command.run(['create', 'created-cli-clash', b.hostname, ...args.slice(3)], io)).toBe(1);
    expect(await gymsWithSlug('created-cli-clash')).toEqual([]);
    expect(stderr).toEqual(['This gym was already created and its first owner set up; nothing was granted or sent',
      'Another gym already uses this hostname']);
  });
});
