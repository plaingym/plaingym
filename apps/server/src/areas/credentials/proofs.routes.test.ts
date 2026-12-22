// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, householdUsers, staffProfiles } from '@plaingym/db';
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
import { waiverDocumentFixture } from '../waivers/document.fixture.js';
import { eraseMemberCredentials } from './erasure.js';
import { createCredentialProofJobs } from './proofs.jobs.js';
import { createCredentialProofsRoutes } from './proofs.routes.js';
import { applyProofRetention, createCredentialProofsService, proofRetentionFromEnv, type ProofInstallRetention } from './proofs.js';
import { createCredentialRecordsRoutes } from './records.routes.js';
import { createCredentialRecordsService } from './records.js';
import { createCredentialTypesRoutes } from './types.routes.js';
import { createCredentialTypesService } from './types.js';
import { actorFor, credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
const stores = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string): Promise<Uploads> => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, gyms.clock));
  return stores.get(gymId)!;
};
let card: string, deleting: string, check: string, noFile: string;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => (await gyms.factory('credentialTypes', gymId, values)).id;
  card = await type({ name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, allowsProof: true });
  deleting = await type({ name: 'Coaching certificate', holders: 'members', hasNumber: true, expires: true, allowsProof: true, proofRetention: 'delete_on_approval' });
  check = await type({ name: 'Background check', holders: 'members', restricted: true, expires: true });
  noFile = await type({ name: 'First aid', holders: 'members', expires: false });
});

/** Every credentials route for one gym's staff user in `role`, with fake storage and the install setting given. */
function app(role: StaffRole = 'owner', gym = gyms.a, retention: ProofInstallRetention = 'keep') {
  const hono = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  hono.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'proofs-test', clock: gyms.clock });
    await next();
  });
  hono.onError(errorHandler);
  const options = { scope: db.forGym, clock: gyms.clock, uploadsFor };
  createServerRegistry({ routes: [...createCredentialTypesRoutes(createCredentialTypesService(options)),
    ...createCredentialRecordsRoutes(createCredentialRecordsService(options)),
    ...createCredentialProofsRoutes(createCredentialProofsService({ ...options, retention }))] }).mount(hono, authorize, new Set());
  return hono;
}
const png = () => { const bytes = new Uint8Array(64); bytes.set([137, 80, 78, 71, 13, 10, 26, 10]); return bytes; };
function upload(target: ReturnType<typeof app>, recordId: string, revision: number, bytes: Uint8Array, name = 'card.png') {
  const form = new FormData();
  form.set('revision', String(revision)); form.set('file', new Blob([Uint8Array.from(bytes)]), name);
  return target.request(`/api/credentials/proofs/${recordId}`, { method: 'PUT', body: form });
}
async function record(typeId: string, values: Record<string, unknown> = {}) {
  const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Ana', lastName: 'Silva', status: 'active' });
  const response = await send(app(), 'POST', '/api/credentials/records', { typeId, memberId: member.id, number: 'N-1', expiresOn: '2027-01-31', ...values });
  expect(response.status, await response.clone().text()).toBe(200);
  return { member, record: c.credentialRecordResponseSchema.parse(await response.json()).data };
}
async function attached(recordId: string, revision: number, bytes = png()) {
  const response = await upload(app(), recordId, revision, bytes);
  expect(response.status, await response.clone().text()).toBe(200);
  return c.credentialRecordResponseSchema.parse(await response.json()).data;
}
const keyOf = async (recordId: string) =>
  (await db.forGym(gyms.a.gymId, tx => tx.select({ key: credentialRecords.proofKey }).from(credentialRecords).where(eq(credentialRecords.id, recordId))))[0]?.key ?? null;
const deletions = (recordId: string) => db.forGym(gyms.a.gymId, tx => tx.select({ after: auditEvents.after }).from(auditEvents)
  .where(and(eq(auditEvents.targetId, recordId), eq(auditEvents.action, 'credential.proof.deleted'))));

describe('credential proof files against PostgreSQL and forced RLS', () => {
  it('attaches a card photo to a recorded credential and serves it to the gym\'s staff only through the route', async () => {
    const { record: saved } = await record(card);
    const proof = await attached(saved.id, saved.revision);
    expect(proof).toMatchObject({ id: saved.id, hasProof: true, revision: saved.revision + 1, number: 'N-1' });
    const key = (await keyOf(saved.id))!;
    expect(key.startsWith(`${gyms.a.gymId}/credentials/${saved.id}/`)).toBe(true);
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) {
      const response = await app(role).request(`/api/credentials/proofs/${saved.id}`);
      expect(response.status, role).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('image/png');
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(png());
    }
    // A PDF passes the same check, and replacing a file releases the one it replaced.
    const pdf = await attached(saved.id, proof.revision, Uint8Array.from(await waiverDocumentFixture(1)));
    expect((await app().request(`/api/credentials/proofs/${saved.id}`)).headers.get('Content-Type')).toBe('application/pdf');
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeTruthy();
    // Coach reads but may not attach or remove.
    expect((await upload(app('coach'), saved.id, pdf.revision, png())).status).toBe(403);
    expect((await send(app('coach'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: pdf.revision })).status).toBe(403);
    const removed = await send(app('front_desk'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: pdf.revision });
    expect(c.credentialRecordResponseSchema.parse(await removed.json()).data).toMatchObject({ hasProof: false, number: 'N-1', expiresOn: '2027-01-31' });
    expect((await app().request(`/api/credentials/proofs/${saved.id}`)).status).toBe(404);
    expect(await deletions(saved.id)).toEqual([{ after: { reason: 'removed' } }]);
  });

  it('deletes the superseded record\'s file when a renewal becomes current, and keeps the record', async () => {
    const { member, record: first } = await record(card);
    const withFile = await attached(first.id, first.revision), key = (await keyOf(first.id))!;
    const renewal = await send(app(), 'POST', '/api/credentials/records', { typeId: card, memberId: member.id, number: 'N-2',
      expiresOn: '2028-01-31', renews: first.id });
    expect(renewal.status).toBe(200);
    expect(await keyOf(first.id)).toBeNull();
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeTruthy();
    const view = c.credentialHolderResponseSchema.parse(await (await app().request(`/api/credentials/members/${member.id}`)).json()).data;
    const old = view.credentials.find(item => item.type.id === card)!.history.find(row => row.id === first.id)!;
    expect(old).toMatchObject({ hasProof: false, number: 'N-1', revision: withFile.revision + 1 });
    expect(await deletions(first.id)).toEqual([{ after: { reason: 'superseded' } }]);
  });

  it('under delete on approval a staff-recorded record takes no file, and approval keeps the number and dates', async () => {
    const { record: saved } = await record(deleting);
    const refused = await upload(app(), saved.id, saved.revision, png());
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.details.reason).toEqual(['retention']);
    // A submission waiting for review holds its file until approval (the approval itself arrives with self-submission).
    const member = await gyms.factory('members', gyms.a.gymId, { firstName: 'Bo', lastName: 'Kim', status: 'active' });
    const pending = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: deleting, memberId: member.id, status: 'pending',
      number: 'P-1', expiresOn: '2027-06-30' });
    const sent = await attached(pending.id, pending.revision);
    const key = (await keyOf(pending.id))!;
    const actor = actorFor(gyms, 'owner'), type = { proofRetention: 'delete_on_approval' } as const;
    const keys = await db.forGym(gyms.a.gymId, async tx => {
      await tx.update(credentialRecords).set({ status: 'current', verifiedBy: actor.userId, verifiedAt: gyms.clock.now(), revision: sent.revision + 1 })
        .where(eq(credentialRecords.id, pending.id));
      return applyProofRetention(tx, { gymId: gyms.a.gymId, recordId: pending.id, type, actorUserId: actor.userId, now: gyms.clock.now() });
    });
    expect(keys).toEqual([key]);
    const [after] = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, pending.id)));
    expect(after).toMatchObject({ proofKey: null, number: 'P-1', expiresOn: '2027-06-30', status: 'current' });
    // A keep type's approval keeps the file.
    expect(await db.forGym(gyms.a.gymId, tx => applyProofRetention(tx, { gymId: gyms.a.gymId, recordId: pending.id,
      type: { proofRetention: 'keep' }, actorUserId: null, now: gyms.clock.now() }))).toEqual([]);
  });

  it('shows the forced install mode, refuses keep on any type, and treats a keep type as deleting on approval', async () => {
    const forced = app('owner', gyms.a, 'always-delete-on-approval');
    const options = c.credentialProofOptionsResponseSchema.parse(await (await forced.request('/api/credentials/proof-options')).json()).data;
    expect(options).toEqual({ install: 'always-delete-on-approval', maxBytes: 10 * 1024 * 1024, contentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'] });
    const fresh = (await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Forced type', holders: 'members', expires: false })) ;
    const keep = await send(forced, 'PUT', `/api/credentials/types/${fresh.id}/proofs`, { revision: fresh.revision, allowsProof: true, proofRetention: 'keep' });
    expect(keep.status).toBe(400);
    expect((await keep.json()).error.details.reason).toEqual(['forced']);
    const saved = await send(forced, 'PUT', `/api/credentials/types/${fresh.id}/proofs`, { revision: fresh.revision, allowsProof: true, proofRetention: 'delete_on_approval' });
    expect(c.credentialTypeResponseSchema.parse(await saved.json()).data).toMatchObject({ allowsProof: true, proofRetention: 'delete_on_approval' });
    const { record: saved2 } = await record(card);
    const refused = await upload(forced, saved2.id, saved2.revision, png());
    expect((await refused.json()).error.details.reason).toEqual(['retention']);
    expect(c.credentialProofOptionsResponseSchema.parse(await (await app('coach').request('/api/credentials/proof-options')).json()).data.install).toBe('keep');
  });

  it('switching a type to delete on approval deletes its approved records\' files; a restricted type takes none', async () => {
    const type = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Switching type', holders: 'members', hasNumber: true, expires: true, allowsProof: true });
    const { record: saved } = await record(type.id);
    await attached(saved.id, saved.revision);
    const key = (await keyOf(saved.id))!;
    const response = await send(app(), 'PUT', `/api/credentials/types/${type.id}/proofs`, { revision: type.revision, allowsProof: true, proofRetention: 'delete_on_approval' });
    expect(response.status).toBe(200);
    expect(await keyOf(saved.id)).toBeNull();
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeTruthy();
    expect(await deletions(saved.id)).toEqual([{ after: { reason: 'retention' } }]);
    const restricted = await send(app(), 'PUT', `/api/credentials/types/${check}/proofs`, { revision: 1, allowsProof: true, proofRetention: 'keep' });
    expect((await restricted.json()).error.details.reason).toEqual(['restricted']);
    // Coach and front desk can't change a type; neither sees a restricted one.
    expect((await send(app('front_desk'), 'PUT', `/api/credentials/types/${noFile}/proofs`, { revision: 1, allowsProof: true, proofRetention: 'keep' })).status).toBe(403);
  });

  it('refuses an oversize file, a file of another type, and a type that takes no file', async () => {
    const { record: saved } = await record(card);
    const big = new Uint8Array(10 * 1024 * 1024 + 1); big.set(png());
    const tooBig = await upload(app(), saved.id, saved.revision, big);
    expect(tooBig.status).toBe(400);
    const text = await upload(app(), saved.id, saved.revision, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'card.png');
    expect(text.status).toBe(400);
    expect((await text.json()).error.details.reason).toEqual(['file_type']);
    const json = await send(app(), 'PUT', `/api/credentials/proofs/${saved.id}`, { revision: saved.revision });
    expect(json.status).toBe(400);
    const { record: plain } = await record(noFile, { number: undefined, expiresOn: undefined });
    const none = await upload(app(), plain.id, plain.revision, png());
    expect((await none.json()).error.details.reason).toEqual(['no_proof']);
    expect(await keyOf(saved.id)).toBeNull();
  });

  it('keeps front desk staff from changing the file of a checked record in their own household, but not of another household or a waiting one', async () => {
    const { member, record: saved } = await record(card);
    const withFile = await attached(saved.id, saved.revision), heldKey = await keyOf(saved.id);
    const refusedReason = async (response: Response) => {
      expect(response.status).toBe(403);
      return ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
    };
    // Their portal login is a payer's that names no member: the child's record is in the household all the same.
    const login = await gyms.factory('householdUsers', gyms.a.gymId, { householdId: member.householdId, userId: gyms.a.users.front_desk, scope: 'payer', memberId: null });
    expect(await refusedReason(await upload(app('front_desk'), saved.id, withFile.revision, png(), 'other.png'))).toEqual(['own_credential']);
    expect(await refusedReason(await send(app('front_desk'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision }))).toEqual(['own_credential']);
    expect((await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, saved.id))))[0])
      .toMatchObject({ proofKey: heldKey, revision: withFile.revision });
    // An admin still can, and a record waiting for review takes the household's own file.
    const swapped = c.credentialRecordResponseSchema.parse(await (await upload(app('admin'), saved.id, withFile.revision, png(), 'admin.png')).json()).data;
    const waiting = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: member.id, status: 'pending', expiresOn: '2027-06-01',
      submittedBy: gyms.a.users.front_desk });
    expect((await upload(app('front_desk'), waiting.id, waiting.revision, png())).status).toBe(200);
    // Another household's checked record is theirs to change.
    const { record: stranger } = await record(card);
    const strangerFile = await attached(stranger.id, stranger.revision);
    expect((await upload(app('front_desk'), stranger.id, strangerFile.revision, png())).status).toBe(200);
    // Without the login the same record is no longer theirs.
    await db.forGym(gyms.a.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.id, login.id)));
    const removed = await send(app('front_desk'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: swapped.revision });
    expect(removed.status).toBe(200);
    expect(await keyOf(saved.id)).toBeNull();
  });

  it('keeps front desk staff from changing the file of their own checked record, the member their staff profile is linked to', async () => {
    const { member, record: saved } = await record(card);
    const withFile = await attached(saved.id, saved.revision), heldKey = await keyOf(saved.id);
    const own = and(eq(staffProfiles.gymId, gyms.a.gymId), eq(staffProfiles.userId, gyms.a.users.front_desk));
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: member.id }).where(own));
    try {
      for (const response of [await upload(app('front_desk'), saved.id, withFile.revision, png(), 'other.png'),
        await send(app('front_desk'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision })]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { details: { reason: ['own_credential'] } } });
      }
      expect(await keyOf(saved.id)).toBe(heldKey);
      expect((await send(app('admin'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision })).status).toBe(200);
      expect(await keyOf(saved.id)).toBeNull();
    } finally {
      await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: null }).where(own));
    }
  });

  it('keeps front desk staff from changing the file of a checked record of the child of the member their staff profile is linked to', async () => {
    const { member: child, record: saved } = await record(card);
    const withFile = await attached(saved.id, saved.revision), heldKey = await keyOf(saved.id);
    const parent = await gyms.factory('members', gyms.a.gymId, { householdId: child.householdId });
    const own = and(eq(staffProfiles.gymId, gyms.a.gymId), eq(staffProfiles.userId, gyms.a.users.front_desk));
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: parent.id }).where(own));
    try {
      for (const response of [await upload(app('front_desk'), saved.id, withFile.revision, png(), 'other.png'),
        await send(app('front_desk'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision })]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { details: { reason: ['own_credential'] } } });
      }
      expect(await keyOf(saved.id)).toBe(heldKey);
      // Another household's record stays theirs to change.
      const { record: stranger } = await record(card);
      const strangerFile = await attached(stranger.id, stranger.revision);
      expect((await upload(app('front_desk'), stranger.id, strangerFile.revision, png())).status).toBe(200);
      expect((await send(app('admin'), 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision })).status).toBe(200);
    } finally {
      await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: null }).where(own));
    }
  });

  it('answers another gym\'s record with 404 on every proof route, whatever the body', async () => {
    const { record: saved } = await record(card);
    const withFile = await attached(saved.id, saved.revision);
    const other = app('owner', gyms.b);
    expect((await other.request(`/api/credentials/proofs/${saved.id}`)).status).toBe(404);
    expect((await upload(other, saved.id, withFile.revision, png())).status).toBe(404);
    expect((await send(other, 'PUT', `/api/credentials/proofs/${saved.id}`, {})).status).toBe(404);
    expect((await send(other, 'DELETE', `/api/credentials/proofs/${saved.id}`, { revision: withFile.revision })).status).toBe(404);
    expect((await send(other, 'PUT', `/api/credentials/types/${card}/proofs`, { revision: 1, allowsProof: false, proofRetention: 'keep' })).status).toBe(404);
    expect(await keyOf(saved.id)).not.toBeNull();
  });

  it('sweeps orphaned and retired files hourly, and erasure hands the file to the member\'s cleanup', async () => {
    const uploads = await uploadsFor(gyms.a.gymId);
    const orphan = `${gyms.a.gymId}/credentials/${crypto.randomUUID()}/orphan`;
    await uploads.put(orphan, png(), 'image/png');
    const { member, record: saved } = await record(card);
    await attached(saved.id, saved.revision);
    const kept = (await keyOf(saved.id))!;
    // A rejected submission's file goes in either mode.
    const rejectedMember = await gyms.factory('members', gyms.a.gymId, { firstName: 'Cy', lastName: 'Ng', status: 'active' });
    const rejected = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: rejectedMember.id, status: 'pending' });
    await attached(rejected.id, rejected.revision);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ status: 'rejected', rejectionReason: 'Unreadable' })
      .where(eq(credentialRecords.id, rejected.id)));
    const rejectedKey = (await keyOf(rejected.id))!;
    gyms.clock.advance(2 * 3_600_000);
    const [job] = createCredentialProofJobs(uploadsFor, db.forGym);
    await job!.handler({}, { jobId: 'sweep', gymId: gyms.a.gymId, timezone, attempt: 1, clock: gyms.clock });
    expect((await uploads.head(orphan))?.deletedAt).toBeTruthy();
    expect((await uploads.head(rejectedKey))?.deletedAt).toBeTruthy();
    expect(await deletions(rejected.id)).toEqual([{ after: { reason: 'rejected' } }]);
    expect(await uploads.head(kept)).toMatchObject({ key: kept });
    expect((await uploads.head(kept))?.deletedAt).toBeFalsy();
    const erased = await db.forGym(gyms.a.gymId, tx => eraseMemberCredentials(tx, gyms.a.gymId, member.id));
    expect(erased.files).toEqual([kept]);
  });

  it('lists only the files no record names when it sweeps, and never deletes a named one a store lists anyway', async () => {
    const uploads = await uploadsFor(gyms.a.gymId);
    // Files other tests left in the shared store with no record (an erased member's) go first, so the counts below are this test's.
    gyms.clock.advance(2 * 3_600_000);
    await createCredentialProofsService({ scope: db.forGym, clock: gyms.clock, retention: 'keep', uploadsFor }).sweep(gyms.a.gymId);
    const { record: saved } = await record(card);
    await attached(saved.id, saved.revision);
    const kept = (await keyOf(saved.id))!, orphan = `${gyms.a.gymId}/credentials/${crypto.randomUUID()}/unnamed`;
    await uploads.put(orphan, png(), 'image/png');
    gyms.clock.advance(2 * 3_600_000);
    const listed: string[] = [];
    const sweep = (list: Uploads['list']) => createCredentialProofsService({ scope: db.forGym, clock: gyms.clock, retention: 'keep',
      uploadsFor: async () => new Proxy(uploads, { get(target, name) {
        if (name === 'list') return list;
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) }).sweep(gyms.a.gymId);
    expect(await sweep(async (prefix, options) => {
      const files = await uploads.list(prefix, options);
      listed.push(...files.map(file => file.key));
      return files;
    })).toBe(1);
    expect(listed).toContain(orphan);
    expect(listed).not.toContain(kept);
    expect((await uploads.head(orphan))?.deletedAt).toBeTruthy();
    expect(await sweep(prefix => uploads.list(prefix))).toBe(0);
    expect((await uploads.head(kept))?.deletedAt).toBeFalsy();
  });

  it('names the gym when it reads who checked the record, also where row-level security doesn\'t apply', async () => {
    const { record: saved } = await record(card), login = await gyms.factory('authUser', gyms.a.gymId);
    // The same login is staff in both gyms; the other gym's profile is the older one.
    await gyms.factory('staffProfiles', gyms.b.gymId, { userId: login.id, displayName: 'Elsewhere' });
    await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Here' });
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialRecords).set({ verifiedBy: login.id }).where(eq(credentialRecords.id, saved.id)));
    const open = openConnection(db.maintenanceUrl, 1);
    try {
      const unguarded = createCredentialProofsService({ scope: scopedDatabase(open.db).forGym, clock: gyms.clock, uploadsFor, retention: 'keep' });
      expect((await unguarded.attach(actorFor(gyms, 'owner'), saved.id, saved.revision, png())).data.verifiedByName).toBe('Here');
    } finally { await open.close(); }
  });

  it('revoking a waiting submission deletes its file like a rejection; a revoked checked record keeps its own', async () => {
    const uploads = await uploadsFor(gyms.a.gymId);
    const holder = await gyms.factory('members', gyms.a.gymId, { firstName: 'Di', lastName: 'Lo', status: 'active' });
    const login = await gyms.factory('authUser', gyms.a.gymId);
    const pending = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: holder.id, status: 'pending',
      expiresOn: '2027-06-30', submittedBy: login.id });
    const sent = await attached(pending.id, pending.revision), key = (await keyOf(pending.id))!;
    // Another gym's staff find nothing to revoke, and the file stays.
    expect((await send(app('owner', gyms.b), 'POST', `/api/credentials/records/${pending.id}/revoke`, { revision: sent.revision })).status).toBe(404);
    expect(await keyOf(pending.id)).toBe(key);
    const response = await send(app('front_desk'), 'POST', `/api/credentials/records/${pending.id}/revoke`, { revision: sent.revision });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(c.credentialRecordResponseSchema.parse(await response.json()).data).toMatchObject({ status: 'revoked', hasProof: false, revision: sent.revision + 2 });
    expect(await keyOf(pending.id)).toBeNull();
    expect((await uploads.head(key))?.deletedAt).toBeTruthy();
    expect(await deletions(pending.id)).toEqual([{ after: { reason: 'revoked' } }]);
    // A record staff recorded (checked when recorded) keeps its file when revoked, under a type that keeps files.
    const { record: saved } = await record(card);
    const withFile = await attached(saved.id, saved.revision), keptKey = (await keyOf(saved.id))!;
    expect((await send(app(), 'POST', `/api/credentials/records/${saved.id}/revoke`, { revision: withFile.revision })).status).toBe(200);
    expect(await keyOf(saved.id)).toBe(keptKey);
    expect(await deletions(saved.id)).toEqual([]);
  });

  it('the sweep deletes a file a submission revoked while waiting still holds, and keeps an approved record\'s', async () => {
    const uploads = await uploadsFor(gyms.a.gymId);
    const holder = await gyms.factory('members', gyms.a.gymId, { firstName: 'Ed', lastName: 'Ma', status: 'active' });
    const login = await gyms.factory('authUser', gyms.a.gymId);
    const submission = (values: Record<string, unknown>) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: card, memberId: holder.id,
      status: 'pending', expiresOn: '2027-06-30', submittedBy: login.id, ...values });
    // Revoked before this change cleared files at revoking: never checked, so its file goes.
    const withdrawn = await submission({});
    await attached(withdrawn.id, withdrawn.revision);
    const withdrawnKey = (await keyOf(withdrawn.id))!;
    // Approved (checked by staff), then revoked: a type that keeps files keeps it.
    const approved = await submission({});
    await attached(approved.id, approved.revision);
    const approvedKey = (await keyOf(approved.id))!;
    await db.forGym(gyms.a.gymId, async tx => {
      await tx.update(credentialRecords).set({ status: 'revoked' }).where(eq(credentialRecords.id, withdrawn.id));
      await tx.update(credentialRecords).set({ status: 'revoked', verifiedBy: gyms.a.users.owner, verifiedAt: gyms.clock.now() })
        .where(eq(credentialRecords.id, approved.id));
    });
    gyms.clock.advance(2 * 3_600_000);
    const [job] = createCredentialProofJobs(uploadsFor, db.forGym);
    await job!.handler({}, { jobId: 'sweep', gymId: gyms.a.gymId, timezone, attempt: 1, clock: gyms.clock });
    expect(await keyOf(withdrawn.id)).toBeNull();
    expect((await uploads.head(withdrawnKey))?.deletedAt).toBeTruthy();
    expect(await deletions(withdrawn.id)).toEqual([{ after: { reason: 'revoked' } }]);
    expect(await keyOf(approved.id)).toBe(approvedKey);
    expect((await uploads.head(approvedKey))?.deletedAt).toBeFalsy();
    expect(await deletions(approved.id)).toEqual([]);
  });

  it('a type that stops taking files keeps the files its records already hold', async () => {
    const type = await gyms.factory('credentialTypes', gyms.a.gymId, { name: 'Stopping type', holders: 'members', hasNumber: true, expires: true, allowsProof: true });
    const { record: saved } = await record(type.id);
    await attached(saved.id, saved.revision);
    const key = (await keyOf(saved.id))!;
    const response = await send(app(), 'PUT', `/api/credentials/types/${type.id}/proofs`, { revision: type.revision, allowsProof: false, proofRetention: 'keep' });
    expect(c.credentialTypeResponseSchema.parse(await response.json()).data).toMatchObject({ allowsProof: false });
    expect(await keyOf(saved.id)).toBe(key);
    expect((await (await uploadsFor(gyms.a.gymId)).head(key))?.deletedAt).toBeFalsy();
    expect(await deletions(saved.id)).toEqual([]);
    // Staff still read the file, and can remove it.
    expect((await app('coach').request(`/api/credentials/proofs/${saved.id}`)).status).toBe(200);
  });

  it('reads the install setting once at start', () => {
    expect(proofRetentionFromEnv({})).toBe('keep');
    expect(proofRetentionFromEnv({ CREDENTIAL_PROOF_RETENTION: ' ' })).toBe('keep');
    expect(proofRetentionFromEnv({ CREDENTIAL_PROOF_RETENTION: 'Delete-On-Approval' })).toBe('delete-on-approval');
    expect(proofRetentionFromEnv({ CREDENTIAL_PROOF_RETENTION: 'always-delete-on-approval' })).toBe('always-delete-on-approval');
    expect(() => proofRetentionFromEnv({ CREDENTIAL_PROOF_RETENTION: 'never' })).toThrow('CREDENTIAL_PROOF_RETENTION must be');
  });
});
