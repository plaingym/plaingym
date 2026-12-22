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
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads, type Uploads } from '../../infra/storage/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCredentialReviewRoutes } from './review.routes.js';
import { createCredentialReviewNotices } from './review.notices.js';
import { createCredentialReviewService, reviewNoticeJob } from './review.js';
import { credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';

const db = useTestDatabase();
let gyms: CredentialGyms, jobs: FakeJobs;
const stores = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string): Promise<Uploads> => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, gyms.clock));
  return stores.get(gymId)!;
};
let card: string, deleting: string, check: string;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  jobs = new FakeJobs(gyms.clock);
  const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => (await gyms.factory('credentialTypes', gymId, values)).id;
  card = await type({ name: 'Governing body membership', holders: 'both', hasNumber: true, expires: true, allowsProof: true, allowsSelfSubmission: true });
  deleting = await type({ name: 'Coaching certificate', holders: 'both', expires: true, allowsProof: true, allowsSelfSubmission: true, proofRetention: 'delete_on_approval' });
  check = await type({ name: 'Background check', holders: 'both', restricted: true, expires: true });
});

function app(role: StaffRole = 'front_desk', gym = gyms.a) {
  const hono = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  hono.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'review-test', clock: gyms.clock });
    await next();
  });
  hono.onError(errorHandler);
  createServerRegistry({ routes: [...createCredentialReviewRoutes(createCredentialReviewService({ scope: db.forGym, clock: gyms.clock, jobs, uploadsFor }))] })
    .mount(hono, authorize, new Set());
  return hono;
}
/** A submission as the portal leaves it: pending, sent by a household login, with a stored file. */
async function submitted(typeId: string, values: Record<string, unknown> = {}, gymId = gyms.a.gymId) {
  const login = await gyms.factory('authUser', gymId);
  const member = await gyms.factory('members', gymId, { firstName: 'Ana', lastName: 'Silva', email: `ana-${login.id}@example.test`, ...values });
  const key = `${gymId}/credentials/${login.id}/proof`;
  await (await uploadsFor(gymId)).put(key, new Uint8Array([1, 2, 3]), 'image/png');
  const record = await gyms.factory('credentialRecords', gymId, { typeId, memberId: member.id, status: 'pending', number: 'N-5',
    expiresOn: '2027-06-30', proofKey: key, submittedBy: login.id });
  return { member, record, key };
}
const reasonOf = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
const row = async (id: string) => (await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, id))))[0]!;
const settings = { get: async () => ({ memberEmailsEnabled: true }) } as unknown as GymSettingsAccessor;
function notices(email: FakeEmail, staffEmail: (gymId: string, userId: string) => Promise<string | null> = async () => 'coach@example.test') {
  return createCredentialReviewNotices({ scope: db.forGym, clock: gyms.clock, settings, mailer: async () => email, staffEmail });
}
const queued = (recordId: string) => jobs.jobs.filter(job => job.name === reviewNoticeJob && (job.payload as { recordId: string }).recordId === recordId);

describe('reviewing submissions against PostgreSQL and forced RLS', () => {
  it('lists waiting submissions oldest first for any staff role, never a restricted or another gym\'s one', async () => {
    const first = await submitted(card), second = await submitted(deleting);
    const restricted = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: check, status: 'pending' });
    const elsewhereType = await gyms.factory('credentialTypes', gyms.b.gymId, { name: 'Elsewhere', allowsSelfSubmission: true });
    await gyms.factory('credentialRecords', gyms.b.gymId, { typeId: elsewhereType.id, status: 'pending' });
    const response = await send(app('coach'), 'GET', '/api/credentials/submissions');
    expect(response.status).toBe(200);
    const list = c.credentialSubmissionListResponseSchema.parse(await response.json());
    const ids = list.data.map(item => item.record.id);
    expect(ids.indexOf(first.record.id)).toBeLessThan(ids.indexOf(second.record.id));
    expect(ids).not.toContain(restricted.id);
    expect(list.data.find(item => item.record.id === first.record.id)).toMatchObject({ typeName: 'Governing body membership',
      holder: { kind: 'member', id: first.member.id, name: 'Ana Silva' }, record: { state: 'pending', hasProof: true } });
    const owner = c.credentialSubmissionListResponseSchema.parse(await (await send(app('owner'), 'GET', '/api/credentials/submissions')).json());
    expect(owner.data.map(item => item.record.id)).toContain(restricted.id);
    expect(c.credentialSubmissionListResponseSchema.parse(await (await send(app('owner', gyms.b), 'GET', '/api/credentials/submissions')).json())
      .data.map(item => item.record.id)).not.toContain(first.record.id);
  });

  it('hides a kept number in the review list when the type takes none, while keeping a kept expiry visible', async () => {
    const plain = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Plain check', holders: 'both', hasNumber: false, expires: false,
      allowsProof: true, allowsSelfSubmission: true });
    const { record } = await submitted(plain.id);
    const list = c.credentialSubmissionListResponseSchema.parse(await (await send(app('owner'), 'GET', '/api/credentials/submissions')).json());
    const found = list.data.find(item => item.record.id === record.id);
    expect(found?.record).toMatchObject({ number: null, expiresOn: '2027-06-30' });
  });

  it('locks the type FOR SHARE during approval so a concurrent expiry change is seen before approving', async () => {
    const type = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Concurrent toggle', holders: 'both', expires: false,
      allowsProof: false, allowsSelfSubmission: true });
    const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Leo', lastName: 'Costa' });
    const record = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: type.id, memberId: member.id, status: 'pending', expiresOn: null });
    let markLocked!: () => void, release!: () => void;
    const locked = new Promise<void>(resolve => { markLocked = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const typeUpdate = db.forGym(gyms.a.gymId, async tx => {
      await tx.select().from(credentialTypes).where(eq(credentialTypes.id, type.id)).for('update');
      await tx.update(credentialTypes).set({ expires: true, revision: 2 }).where(eq(credentialTypes.id, type.id));
      markLocked();
      await hold;
      // As a switch to delete on approval goes on to do: an approval waiting for the type must not hold the record.
      await tx.select().from(credentialRecords).where(eq(credentialRecords.id, record.id)).for('update', { noWait: true });
    });
    await locked;
    const approval = send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    const raced = await Promise.race([Promise.resolve(approval).then(() => 'done'),
      new Promise<string>(resolve => { setTimeout(() => resolve('waiting'), 500); })]);
    expect(raced).toBe('waiting');
    release();
    await typeUpdate;
    const response = await approval;
    expect(response.status).toBe(409);
    expect(await reasonOf(response)).toEqual(['expiry_required']);
  });

  it('approves a renewal: current, checked now, the earlier file superseded, and the holder emailed in their language', async () => {
    const { member, record } = await submitted(card, { language: 'pt-BR' });
    const earlierKey = `${gyms.a.gymId}/credentials/earlier/proof`;
    await (await uploadsFor(gyms.a.gymId)).put(earlierKey, new Uint8Array([4]), 'image/png');
    const earlier = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: member.id, status: 'current',
      expiresOn: '2026-04-01', proofKey: earlierKey, verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-04-01Z') });
    // A coach reads the list but doesn't review; another gym's staff find nothing.
    expect((await send(app('coach'), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 })).status).toBe(403);
    expect((await send(app('owner', gyms.b), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 })).status).toBe(404);
    expect((await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 7 })).status).toBe(409);
    const response = await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    expect(response.status, await response.clone().text()).toBe(200);
    const approved = c.credentialRecordResponseSchema.parse(await response.json()).data;
    expect(approved).toMatchObject({ status: 'current', state: 'current', verifiedBy: gyms.a.users.front_desk, hasProof: true,
      verifiedByName: 'front_desk user' });
    expect((await row(earlier.id)).proofKey).toBeNull();
    expect((await (await uploadsFor(gyms.a.gymId)).head(earlierKey))?.deletedAt).toBeTruthy();
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, record.id)));
    expect(audits.map(audit => audit.action)).toContain('credential.record.approved');
    // Reviewed once: a second approval is a conflict and queues nothing more.
    const again = await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: approved.revision });
    expect(again.status).toBe(409);
    expect(await reasonOf(again)).toEqual(['not_pending']);
    expect(queued(record.id)).toHaveLength(1);
    const email = new FakeEmail();
    await notices(email).send(gyms.a.gymId, queued(record.id)[0]!.payload);
    await notices(email).send(gyms.a.gymId, queued(record.id)[0]!.payload);
    expect(email.messages).toHaveLength(1);
    expect(email.messages[0]!.to).toBe(member.email);
    expect(email.messages[0]!.subject).toBe('Governing body membership aprovada');
    expect(email.messages[0]!.text).toContain('Ana Silva');
  });

  it('lets only owners and admins approve a submission they hold or sent in; front desk may still reject one', async () => {
    const [desk] = await db.forGym(gyms.a.gymId, tx => tx.select().from(staffProfiles).where(eq(staffProfiles.userId, gyms.a.users.front_desk)));
    const approve = (id: string, role: StaffRole) => send(app(role), 'POST', `/api/credentials/submissions/${id}/approve`, { revision: 1 });
    const refused = async (id: string) => {
      const response = await approve(id, 'front_desk');
      expect(response.status).toBe(403);
      expect(await reasonOf(response)).toEqual(['own_credential']);
      expect(await row(id)).toMatchObject({ status: 'pending', verifiedBy: null, revision: 1 });
    };
    const pending = (values: Record<string, unknown>) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, status: 'pending', expiresOn: '2027-06-30', ...values });
    // Held by the reviewer, whoever sent it.
    const held = await pending({ staffProfileId: desk!.id, submittedBy: gyms.a.users.owner });
    await refused(held.id);
    expect((await approve(held.id, 'admin')).status).toBe(200);
    // Sent in by the reviewer for someone else, a child of their household say.
    const child = await gyms.factory('members', gyms.a.gymId, { firstName: 'Bia', lastName: 'Silva' });
    const sent = await pending({ memberId: child.id, submittedBy: gyms.a.users.front_desk });
    await refused(sent.id);
    expect((await send(app('front_desk'), 'POST', `/api/credentials/submissions/${sent.id}/reject`, { revision: 1, reason: 'Wrong card' })).status).toBe(200);
    // An owner may approve their own.
    const owners = await pending({ memberId: child.id, submittedBy: gyms.a.users.owner });
    expect((await approve(owners.id, 'owner')).status).toBe(200);
  });

  it('refuses front desk approving a submission for anyone in a household they have a portal login for, whoever sent it', async () => {
    const approve = (id: string, role: StaffRole) => send(app(role), 'POST', `/api/credentials/submissions/${id}/approve`, { revision: 1 });
    const pending = (memberId: string) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId, status: 'pending', expiresOn: '2027-06-30',
      submittedBy: gyms.a.users.coach });
    const home = await gyms.factory('households', gyms.a.gymId);
    const child = await gyms.factory('members', gyms.a.gymId, { firstName: 'Bia', lastName: 'Silva', householdId: home.id });
    const stranger = await gyms.factory('members', gyms.a.gymId, { firstName: 'Cai', lastName: 'Souza' });
    // A payer login that names no member, as the online sign-up leaves it.
    await gyms.factory('householdUsers', gyms.a.gymId, { householdId: home.id, userId: gyms.a.users.front_desk, scope: 'payer', memberId: null });
    const theirs = await pending(child.id), others = await pending(stranger.id);
    const refused = await approve(theirs.id, 'front_desk');
    expect(refused.status).toBe(403);
    expect(await reasonOf(refused)).toEqual(['own_credential']);
    expect(await row(theirs.id)).toMatchObject({ status: 'pending', verifiedBy: null, revision: 1 });
    expect((await approve(others.id, 'front_desk')).status).toBe(200);
    expect((await approve(theirs.id, 'admin')).status).toBe(200);
    expect((await send(app('admin', gyms.b), 'POST', `/api/credentials/submissions/${theirs.id}/approve`, { revision: 2 })).status).toBe(404);
  });

  it('refuses front desk approving a submission for the child of the member their staff profile is linked to, without a portal login', async () => {
    const approve = (id: string, role: StaffRole) => send(app(role), 'POST', `/api/credentials/submissions/${id}/approve`, { revision: 1 });
    const parent = await gyms.factory('members', gyms.a.gymId, { firstName: 'Ivo', lastName: 'Silva' });
    const child = await gyms.factory('members', gyms.a.gymId, { firstName: 'Bia', lastName: 'Silva', householdId: parent.householdId });
    const stranger = await gyms.factory('members', gyms.a.gymId, { firstName: 'Cai', lastName: 'Souza' });
    const pending = (memberId: string) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId, status: 'pending', expiresOn: '2027-06-30',
      submittedBy: gyms.a.users.coach });
    const theirs = await pending(child.id), others = await pending(stranger.id);
    const link = (memberId: string | null) => db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId })
      .where(eq(staffProfiles.userId, gyms.a.users.front_desk)));
    await link(parent.id);
    try {
      const refused = await approve(theirs.id, 'front_desk');
      expect(refused.status).toBe(403);
      expect(await reasonOf(refused)).toEqual(['own_credential']);
      expect(await row(theirs.id)).toMatchObject({ status: 'pending', verifiedBy: null, revision: 1 });
      expect((await approve(others.id, 'front_desk')).status).toBe(200);
      expect((await approve(theirs.id, 'admin')).status).toBe(200);
    } finally { await link(null); }
  });

  it('names the gym when it reads who approved, also where row-level security doesn\'t apply', async () => {
    const { record } = await submitted(card), login = await gyms.factory('authUser', gyms.a.gymId);
    // The same login is staff in both gyms; the other gym's profile is the older one.
    await gyms.factory('staffProfiles', gyms.b.gymId, { userId: login.id, displayName: 'Elsewhere' });
    await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Here' });
    const open = openConnection(db.maintenanceUrl, 1);
    try {
      const unguarded = createCredentialReviewService({ scope: scopedDatabase(open.db).forGym, clock: gyms.clock, jobs, uploadsFor });
      const { data } = await unguarded.approve({ gymId: gyms.a.gymId, userId: login.id, roles: ['front_desk'], timezone }, record.id, { revision: 1 });
      expect(data.verifiedByName).toBe('Here');
    } finally { await open.close(); }
  });

  it('approving an older card keeps the newer record\'s file, and clears only what it replaces, on linked profiles too', async () => {
    const { member, record } = await submitted(card);
    const store = await uploadsFor(gyms.a.gymId), stored = async (name: string) => {
      const key = `${gyms.a.gymId}/credentials/${name}-${record.id}/proof`;
      await store.put(key, new Uint8Array([5]), 'image/png');
      return key;
    };
    const login = await gyms.factory('authUser', gyms.a.gymId);
    const profile = await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Ana Silva', memberId: member.id });
    const current = (values: Record<string, unknown>) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, status: 'current',
      verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2026-01-01Z'), ...values });
    // The submission expires 2027-06-30: a newer certificate expiring later keeps its scan.
    const newer = await current({ memberId: member.id, expiresOn: '2028-06-30', proofKey: await stored('newer') });
    const sameDay = await current({ memberId: member.id, expiresOn: '2027-06-30', proofKey: await stored('same') });
    const onProfile = await current({ staffProfileId: profile.id, expiresOn: '2026-03-01', proofKey: await stored('profile') });
    const response = await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await row(newer.id)).proofKey).not.toBeNull();
    expect((await store.head((await row(newer.id)).proofKey!))?.deletedAt).toBeFalsy();
    expect((await row(sameDay.id)).proofKey).toBeNull();
    expect((await row(onProfile.id)).proofKey).toBeNull();
  });

  it('approving one profile\'s submission clears what it replaces on another profile linked to the same member', async () => {
    const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Ana', lastName: 'Silva' });
    const login = await gyms.factory('authUser', gyms.a.gymId);
    const first = await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Ana Silva', memberId: member.id });
    const second = await gyms.factory('staffProfiles', gyms.a.gymId, { displayName: 'Ana S.', memberId: member.id });
    const store = await uploadsFor(gyms.a.gymId), stored = async (name: string) => {
      const key = `${gyms.a.gymId}/credentials/${name}-${first.id}/proof`;
      await store.put(key, new Uint8Array([5]), 'image/png');
      return key;
    };
    // Each kept on its profile from before it was linked.
    const pending = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, staffProfileId: first.id, status: 'pending',
      expiresOn: '2027-06-30', proofKey: await stored('sent'), submittedBy: login.id });
    const older = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, staffProfileId: second.id, status: 'current',
      expiresOn: '2026-04-01', proofKey: await stored('older'), verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2026-01-01Z') });
    // Gym B's owner can't approve it.
    expect((await send(app('owner', gyms.b), 'POST', `/api/credentials/submissions/${pending.id}/approve`, { revision: 1 })).status).toBe(404);
    const response = await send(app(), 'POST', `/api/credentials/submissions/${pending.id}/approve`, { revision: 1 });
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await row(older.id)).proofKey).toBeNull();
    expect((await row(pending.id)).proofKey).not.toBeNull();
  });
  it('a record without an expiry replaces only those issued on or before it, and one with an expiry never replaces one without', async () => {
    const lifetime = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'First aid', holders: 'both', expires: false, allowsProof: true, allowsSelfSubmission: true });
    const store = await uploadsFor(gyms.a.gymId);
    const { member, record } = await submitted(lifetime.id, {}, gyms.a.gymId);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ expiresOn: null, issuedOn: '2025-06-01' }).where(eq(credentialRecords.id, record.id)));
    const current = async (name: string, issuedOn: string | null) => {
      const key = `${gyms.a.gymId}/credentials/${name}-${record.id}/proof`;
      await store.put(key, new Uint8Array([6]), 'image/png');
      return gyms.factory('credentialRecords', gyms.a.gymId, { typeId: lifetime.id, memberId: member.id, status: 'current', issuedOn,
        proofKey: key, verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-01-01Z') });
    };
    // The submission was issued 2025-06-01: an older certificate and one the same day give up their scans; a newer one,
    // sent in by mistake before the older one was approved, and one with no issue date keep theirs.
    const older = await current('older', '2024-06-01'), sameDay = await current('same', '2025-06-01');
    const newer = await current('newer', '2026-06-01'), undatedIssue = await current('undated', null);
    expect((await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 })).status).toBe(200);
    expect((await row(older.id)).proofKey).toBeNull();
    expect((await row(sameDay.id)).proofKey).toBeNull();
    expect((await row(newer.id)).proofKey).not.toBeNull();
    expect((await store.head((await row(newer.id)).proofKey!))?.deletedAt).toBeFalsy();
    expect((await row(undatedIssue.id)).proofKey).not.toBeNull();

    // Without an issue date of its own, it replaces none.
    const noDates = await submitted(lifetime.id);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ expiresOn: null }).where(eq(credentialRecords.id, noDates.record.id)));
    const keptKey = `${gyms.a.gymId}/credentials/kept-${noDates.record.id}/proof`;
    await store.put(keptKey, new Uint8Array([6]), 'image/png');
    const kept = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: lifetime.id, memberId: noDates.member.id, status: 'current',
      issuedOn: '2020-01-01', proofKey: keptKey, verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-01-01Z') });
    expect((await send(app(), 'POST', `/api/credentials/submissions/${noDates.record.id}/approve`, { revision: 1 })).status).toBe(200);
    expect((await row(kept.id)).proofKey).toBe(keptKey);

    const dated = await submitted(card);
    const keep = `${gyms.a.gymId}/credentials/undated-${dated.record.id}/proof`;
    await (await uploadsFor(gyms.a.gymId)).put(keep, new Uint8Array([7]), 'image/png');
    const undated = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: dated.member.id, status: 'current',
      proofKey: keep, verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-01-01Z') });
    expect((await send(app(), 'POST', `/api/credentials/submissions/${dated.record.id}/approve`, { revision: 1 })).status).toBe(200);
    expect((await row(undated.id)).proofKey).toBe(keep);
  });

  it('refuses to approve a submission whose expiry no longer fits its type, clearing nothing, until staff correct it', async () => {
    const store = await uploadsFor(gyms.a.gymId);
    // Sent with no expiry before its type started expiring: approving it would clear every dated record's scan.
    const { member, record } = await submitted(card);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ expiresOn: null }).where(eq(credentialRecords.id, record.id)));
    const datedKey = `${gyms.a.gymId}/credentials/dated-${record.id}/proof`;
    await store.put(datedKey, new Uint8Array([8]), 'image/png');
    const dated = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: member.id, status: 'current',
      expiresOn: '2026-12-31', proofKey: datedKey, verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-01-01Z') });
    const refused = await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    expect(refused.status).toBe(409);
    expect(await reasonOf(refused)).toEqual(['expiry_required']);
    expect(await row(record.id)).toMatchObject({ status: 'pending', revision: 1 });
    expect((await row(dated.id)).proofKey).toBe(datedKey);
    expect(queued(record.id)).toHaveLength(0);
    // Staff add the expiry date; then it approves and replaces what expires on or before it.
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ expiresOn: '2027-06-30', revision: 2 }).where(eq(credentialRecords.id, record.id)));
    expect((await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 2 })).status).toBe(200);
    expect((await row(dated.id)).proofKey).toBeNull();

    // Sent with an expiry before its type stopped expiring.
    const lifetime = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Lifetime card', holders: 'both', expires: false, allowsProof: true, allowsSelfSubmission: true });
    const stale = await submitted(lifetime.id);
    const noExpiry = await send(app(), 'POST', `/api/credentials/submissions/${stale.record.id}/approve`, { revision: 1 });
    expect(noExpiry.status).toBe(409);
    expect(await reasonOf(noExpiry)).toEqual(['no_expiry']);
    expect((await row(stale.record.id)).status).toBe('pending');
  });

  it('applies the type\'s retention at approval', async () => {
    const { record, key } = await submitted(deleting);
    const response = await send(app('admin'), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    expect(c.credentialRecordResponseSchema.parse(await response.json()).data).toMatchObject({ status: 'current', hasProof: false, number: 'N-5' });
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeTruthy();
    const deleted = await db.forGym(gyms.a.gymId, tx => tx.select({ after: auditEvents.after }).from(auditEvents)
      .where(and(eq(auditEvents.targetId, record.id), eq(auditEvents.action, 'credential.proof.deleted'))));
    expect(deleted.map(audit => audit.after)).toEqual([{ reason: 'approved' }]);
  });

  it('rejects with a reason, deletes the file, and emails the reason; an undeliverable address gets nothing', async () => {
    const { member, record, key } = await submitted(card);
    expect((await send(app(), 'POST', `/api/credentials/submissions/${record.id}/reject`, { revision: 1, reason: '  ' })).status).toBe(400);
    // Another gym's staff find nothing to reject.
    expect((await send(app('owner', gyms.b), 'POST', `/api/credentials/submissions/${record.id}/reject`, { revision: 1, reason: 'Not ours.' })).status).toBe(404);
    const response = await send(app(), 'POST', `/api/credentials/submissions/${record.id}/reject`, { revision: 1, reason: 'The photo is blurred.' });
    expect(c.credentialRecordResponseSchema.parse(await response.json()).data).toMatchObject({ status: 'rejected', state: null,
      rejectionReason: 'The photo is blurred.', hasProof: false });
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeTruthy();
    const email = new FakeEmail();
    await notices(email).send(gyms.a.gymId, queued(record.id)[0]!.payload);
    expect(email.messages).toHaveLength(1);
    expect(email.messages[0]).toMatchObject({ to: member.email, subject: 'Governing body membership not approved' });
    expect(email.messages[0]!.text).toContain('The photo is blurred.');
    const bounced = await submitted(card, { emailDeliverable: false });
    await send(app(), 'POST', `/api/credentials/submissions/${bounced.record.id}/reject`, { revision: 1, reason: 'Expired card.' });
    const none = new FakeEmail();
    await notices(none).send(gyms.a.gymId, queued(bounced.record.id)[0]!.payload);
    expect(none.messages).toHaveLength(0);
  });

  it('emails a staff holder at their login address', async () => {
    const login = await gyms.factory('authUser', gyms.a.gymId);
    const profile = await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Coach Kai' });
    const record = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, staffProfileId: profile.id, status: 'pending',
      expiresOn: '2027-01-01', submittedBy: login.id });
    await send(app(), 'POST', `/api/credentials/submissions/${record.id}/approve`, { revision: 1 });
    const email = new FakeEmail(), asked: string[] = [];
    await notices(email, async (_gymId, userId) => { asked.push(userId); return 'kai@example.test'; }).send(gyms.a.gymId, queued(record.id)[0]!.payload);
    // Read once to reserve the delivery and again right before sending.
    expect(new Set(asked)).toEqual(new Set([login.id]));
    expect(email.messages.map(message => [message.to, message.subject])).toEqual([['kai@example.test', 'Governing body membership approved']]);
    expect(email.messages[0]!.text).toContain('2027-01-01');
  });
});
