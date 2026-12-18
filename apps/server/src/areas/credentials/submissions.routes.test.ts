// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, credentialTypes, staffProfiles } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A maintenance connection shows that the queries name the gym themselves.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeUploads, type Uploads } from '../../infra/storage/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCredentialSubmissionsRoutes } from './submissions.routes.js';
import { createCredentialSubmissionsService } from './submissions.js';
import { credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
const stores = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string): Promise<Uploads> => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, gyms.clock));
  return stores.get(gymId)!;
};
let certificate: string, closed: string, check: string, memberOnly: string, plain: string;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => (await gyms.factory('credentialTypes', gymId, values)).id;
  certificate = await type({ name: 'Coaching certificate', holders: 'staff', hasNumber: true, expires: true, allowsProof: true, allowsSelfSubmission: true });
  closed = await type({ name: 'First aid', holders: 'staff', expires: true });
  check = await type({ name: 'Background check', holders: 'staff', restricted: true, expires: true });
  memberOnly = await type({ name: 'Governing body membership', holders: 'members', expires: true, allowsSelfSubmission: true });
  plain = await type({ name: 'Safeguarding course', holders: 'both', expires: false, allowsSelfSubmission: true });
});

function app(role: StaffRole = 'coach', gym = gyms.a) {
  const hono = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  hono.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'submissions-test', clock: gyms.clock });
    await next();
  });
  hono.onError(errorHandler);
  createServerRegistry({ routes: [...createCredentialSubmissionsRoutes(createCredentialSubmissionsService({ scope: db.forGym, clock: gyms.clock, uploadsFor }))] })
    .mount(hono, authorize, new Set());
  return hono;
}
const png = () => { const bytes = new Uint8Array(64); bytes.set([137, 80, 78, 71, 13, 10, 26, 10]); return bytes; };
function submit(target: ReturnType<typeof app>, fields: Record<string, string>, file: Uint8Array | null = png()) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  if (file) form.set('file', new Blob([Uint8Array.from(file)]), 'card.png');
  return target.request('/api/credentials/own/submissions', { method: 'POST', body: form });
}
const profileOf = async (role: StaffRole, gym = gyms.a) => (await db.forGym(gym.gymId, tx => tx.select().from(staffProfiles)
  .where(eq(staffProfiles.userId, gym.users[role]))))[0]!;
const reason = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;

describe('a staff user\'s own credentials and submissions', () => {
  it('reads the user\'s profile in the gym they ask in, also where row-level security doesn\'t apply', async () => {
    const login = await gyms.factory('authUser', gyms.a.gymId);
    // The same login is staff in both gyms; the other gym's profile is the older one.
    await gyms.factory('staffProfiles', gyms.b.gymId, { userId: login.id, displayName: 'Elsewhere' });
    const here = await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Here' });
    const open = openConnection(db.maintenanceUrl, 1);
    try {
      const unguarded = createCredentialSubmissionsService({ scope: scopedDatabase(open.db).forGym, clock: gyms.clock, uploadsFor });
      expect((await unguarded.own({ gymId: gyms.a.gymId, userId: login.id, roles: ['coach'], timezone })).data.holder)
        .toEqual({ staffProfileId: here.id, memberId: null, name: 'Here' });
    } finally { await open.close(); }
  });
  it('sends a certificate with its file as pending, which never counts as current', async () => {
    const response = await submit(app(), { typeId: certificate, number: ' C-77 ', issuedOn: '2026-01-10', expiresOn: '2028-01-09' });
    expect(response.status, await response.clone().text()).toBe(200);
    const sent = c.ownCredentialSubmissionResponseSchema.parse(await response.json()).data;
    expect(sent).toMatchObject({ status: 'pending', state: 'pending', number: 'C-77', hasProof: true, verifiedAt: null });
    const [row] = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, sent.id)));
    expect(row).toMatchObject({ staffProfileId: (await profileOf('coach')).id, submittedBy: gyms.a.users.coach, verifiedBy: null });
    expect(row!.proofKey).toMatch(new RegExp(`^${gyms.a.gymId}/credentials/${sent.id}/`));
    const [audit] = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, sent.id), eq(auditEvents.action, 'credential.record.submitted'))));
    expect(audit!.after).toMatchObject({ status: 'pending', via: 'account', hasProof: true });
    expect(JSON.stringify(audit!.after)).not.toContain('C-77');
    const own = c.ownCredentialsResponseSchema.parse(await (await send(app(), 'GET', '/api/credentials/own')).json()).data;
    const listed = own.credentials.find(item => item.type.id === certificate)!;
    expect(listed).toMatchObject({ state: 'pending', canSubmit: false, record: { id: sent.id } });
    // A second one waits for the first to be reviewed.
    const again = await submit(app(), { typeId: certificate, expiresOn: '2028-01-09' });
    expect(again.status).toBe(409);
    expect(await reason(again)).toEqual(['pending']);
  });

  it('refuses on the server what the type doesn\'t take, and stores no file for a refusal', async () => {
    const before = (await (await uploadsFor(gyms.a.gymId)).list(`${gyms.a.gymId}/credentials/`)).length;
    const cases: [Record<string, string>, Uint8Array | null, string][] = [
      [{ typeId: closed, expiresOn: '2027-01-01' }, null, 'no_submission'],
      [{ typeId: memberOnly, expiresOn: '2027-01-01' }, null, 'holder'],
      [{ typeId: plain }, png(), 'no_proof'],
      [{ typeId: plain, expiresOn: '2027-01-01' }, null, 'no_expiry'],
      [{ typeId: plain, number: '12' }, null, 'no_number'],
    ];
    for (const [fields, file, expected] of cases) {
      const response = await submit(app('front_desk'), fields, file);
      expect(response.status, expected).toBe(400);
      expect(await reason(response)).toEqual([expected]);
    }
    // Blank fields are none, also when an API client sends them.
    const blank = await submit(app('front_desk'), { typeId: plain, number: ' ', issuedOn: '', expiresOn: '' }, null);
    expect(blank.status).toBe(200);
    expect(c.ownCredentialSubmissionResponseSchema.parse(await blank.json()).data).toMatchObject({ status: 'pending', number: null, issuedOn: null });
    const missing = await submit(app('front_desk'), { typeId: certificate, expiresOn: '2027-01-01' }, null);
    expect(await reason(missing)).toEqual(['proof_required']);
    // A coach doesn't see the restricted type at all, so sending one is not found.
    expect((await submit(app('coach'), { typeId: check, expiresOn: '2027-01-01' }, null)).status).toBe(404);
    expect((await submit(app('owner'), { typeId: check, expiresOn: '2027-01-01' }, null)).status).toBe(400);
    // Another gym's type, even one that takes submissions, is not found.
    const elsewhere = (await gyms.factory('credentialTypes', gyms.b.gymId, { name: 'Other gym certificate', holders: 'staff', allowsSelfSubmission: true })).id;
    expect((await submit(app('owner'), { typeId: elsewhere }, null)).status).toBe(404);
    expect((await (await uploadsFor(gyms.a.gymId)).list(`${gyms.a.gymId}/credentials/`)).length).toBe(before);
    const json = await app().request('/api/credentials/own/submissions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ typeId: plain }) });
    expect(json.status).toBe(400);
  });

  it('shows a coach their own restricted credential as status and dates only, and never another gym\'s types', async () => {
    const profile = await profileOf('admin');
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: check, staffProfileId: profile.id, status: 'current', expiresOn: '2027-05-01',
      provider: 'Checks Ltd', reference: 'REF-9' });
    await gyms.factory('credentialTypes', gyms.b.gymId, { name: 'Elsewhere', holders: 'staff' });
    const response = await send(app('admin'), 'GET', '/api/credentials/own');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const own = c.ownCredentialsResponseSchema.parse(await response.json()).data;
    const restricted = own.credentials.find(item => item.type.id === check)!;
    expect(restricted).toMatchObject({ state: 'current', canSubmit: false, record: { expiresOn: '2027-05-01', number: null, hasProof: false } });
    expect(JSON.stringify(own)).not.toMatch(/Checks Ltd|REF-9|Elsewhere/);
    expect(own.credentials.map(item => item.type.id)).not.toContain(memberOnly);
    // A coach with no record of a restricted type never learns it exists.
    const coach = c.ownCredentialsResponseSchema.parse(await (await send(app('coach'), 'GET', '/api/credentials/own')).json()).data;
    expect(coach.credentials.map(item => item.type.id)).not.toContain(check);
    expect(JSON.stringify(coach)).not.toMatch(/Background check/);
    // A user with no staff profile in the gym has none.
    const other = app('coach', gyms.b);
    expect(c.ownCredentialsResponseSchema.parse(await (await send(other, 'GET', '/api/credentials/own')).json()).data.credentials
      .some(item => item.type.id === certificate)).toBe(false);
  });

  it('turns a type\'s submissions on for settings managers only, never on a restricted type', async () => {
    const [types] = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialTypes).where(eq(credentialTypes.id, closed)));
    if (!types) throw new Error('missing type');
    expect((await send(app('admin'), 'PUT', `/api/credentials/types/${closed}/submissions`, { revision: types.revision, allowsSelfSubmission: true })).status).toBe(200);
    expect((await send(app('coach'), 'PUT', `/api/credentials/types/${closed}/submissions`, { revision: types.revision + 1, allowsSelfSubmission: false })).status).toBe(403);
    expect((await send(app('owner', gyms.b), 'PUT', `/api/credentials/types/${closed}/submissions`, { revision: types.revision + 1, allowsSelfSubmission: false })).status).toBe(404);
    const stale = await send(app('owner'), 'PUT', `/api/credentials/types/${closed}/submissions`, { revision: types.revision, allowsSelfSubmission: false });
    expect(stale.status).toBe(409);
    const restricted = await send(app('owner'), 'PUT', `/api/credentials/types/${check}/submissions`, { revision: 1, allowsSelfSubmission: true });
    expect(restricted.status).toBe(400);
    expect(await reason(restricted)).toEqual(['restricted']);
    expect((await send(app('admin'), 'PUT', `/api/credentials/types/${check}/submissions`, { revision: 1, allowsSelfSubmission: false })).status).toBe(200);
  });

  it('a submission waiting on another profile linked to the same member blocks a second one, and shows as theirs', async () => {
    const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Ada', lastName: 'Admin' });
    const profile = await profileOf('admin');
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: member.id }).where(eq(staffProfiles.id, profile.id)));
    const other = await gyms.factory('staffProfiles', gyms.a.gymId, { displayName: 'Ada again' });
    const waiting = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: certificate, staffProfileId: other.id, status: 'pending', expiresOn: '2028-01-09' });
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: member.id }).where(eq(staffProfiles.id, other.id)));
    const own = c.ownCredentialsResponseSchema.parse(await (await send(app('admin'), 'GET', '/api/credentials/own')).json()).data;
    expect(own.credentials.find(item => item.type.id === certificate)).toMatchObject({ state: 'pending', canSubmit: false, record: { id: waiting.id } });
    const again = await submit(app('admin'), { typeId: certificate, expiresOn: '2028-01-09' });
    expect(again.status).toBe(409);
    expect(await reason(again)).toEqual(['pending']);
    // Another gym's admin can't reach gym A's type at all.
    expect((await submit(app('admin', gyms.b), { typeId: certificate, expiresOn: '2028-01-09' })).status).toBe(404);
  });
  it('a submission left on the profile from before it was linked to a member still blocks a second one', async () => {
    const profile = await profileOf('owner');
    const sent = await submit(app('owner'), { typeId: certificate, expiresOn: '2028-01-09' });
    expect(sent.status, await sent.clone().text()).toBe(200);
    const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Olga', lastName: 'Owner' });
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: member.id }).where(eq(staffProfiles.id, profile.id)));
    const own = c.ownCredentialsResponseSchema.parse(await (await send(app('owner'), 'GET', '/api/credentials/own')).json()).data;
    expect(own.credentials.find(item => item.type.id === certificate)).toMatchObject({ state: 'pending', canSubmit: false });
    const again = await submit(app('owner'), { typeId: certificate, expiresOn: '2028-01-09' });
    expect(again.status).toBe(409);
    expect(await reason(again)).toEqual(['pending']);
  });
});
