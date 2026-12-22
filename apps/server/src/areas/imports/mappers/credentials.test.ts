// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, credentialTypes, importRuns, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { ImportPlanRequest, ImportTargetField } from '@plaingym/shared/contracts';
import { TestClock } from '../../../core/clock.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { FakeUploads } from '../../../infra/storage/index.js';
import { autoMatch, csvLine, parseCsv } from '../pipeline.csv.js';
import { createImportPipeline } from '../pipeline.js';
import { reviewNoticeJob, reviewNoticeKey } from '../../credentials/review.js';
import { credentialsMapper } from './credentials.js';
import { message } from './credentials.parse.js';
import { ImportPreparationChanged, type MapperContext } from './registry.js';
import { createImportRetention, RUN_RETENTION_MS } from '../retention.js';
import type { MutationContext } from '../../../core/interfaces/common.js';

const commit = credentialsMapper.commit;
const database = useTestDatabase(), factory = createFactories(database);
let gymId: string, otherGym: string, clock: TestClock;
beforeEach(async () => {
  clock = new TestClock('2026-12-10T12:00:00Z'); gymId = uuidv7(); otherGym = uuidv7();
  await factory('gyms', gymId, { timezone: 'America/Vancouver' });
  await factory('gyms', otherGym);
});
type Cells = Partial<Record<ImportTargetField, string>>;
const csv = (records: Cells[]) => {
  const fields = [...new Set(records.flatMap(record => Object.keys(record)))];
  return csvLine(fields) + records.map(record => csvLine(fields.map(field => record[field as ImportTargetField] ?? ''))).join('');
};
async function fixture(gym = gymId) {
  const member = await factory('members', gym, { email: uuidv7() + '@example.test', firstName: 'Ana', lastName: uuidv7(), dateOfBirth: '2001-04-05' });
  const body = await factory('credentialTypes', gym, { name: 'Governing body membership', hasNumber: true, expires: true });
  const course = await factory('credentialTypes', gym, { name: 'Safeguarding course', expires: false });
  const check = await factory('credentialTypes', gym, { name: 'Background check', restricted: true, holders: 'both' });
  const coaching = await factory('credentialTypes', gym, { name: 'Coaching certificate', holders: 'staff', expires: true });
  return { member, body, course, check, coaching };
}
async function analyzed(records: Cells[], duplicatePolicy: ImportPlanRequest['duplicatePolicy'] = 'error') {
  const text = csv(records), document = parseCsv(text), context: MapperContext = {
    gymId, actor: { kind: 'system' }, clock, runId: uuidv7(), timezone: 'America/Vancouver', sourceRows: document.rows,
  };
  const plan: ImportPlanRequest = { uploadId: uuidv7(), mapper: 'credentials', mapping: autoMatch(document.columns), duplicatePolicy };
  return database.forGym(gymId, tx => credentialsMapper.analyze(tx, document.rows, plan, context));
}
function services() {
  const storage = new Map<string, FakeUploads>(), jobs = new FakeJobs(clock);
  const uploadsFor = async (gym: string) => {
    if (!storage.has(gym)) storage.set(gym, new FakeUploads(gym, clock));
    return storage.get(gym)!;
  };
  const pipeline = createImportPipeline({ scope: database.forGym, clock, jobs, uploadsFor });
  async function load(records: Cells[], options: { policy?: ImportPlanRequest['duplicatePolicy']; gym?: string; userId?: string } = {}) {
    const gym = options.gym ?? gymId, text = csv(records);
    const actor: MutationContext = { gymId: gym, actor: options.userId ? { kind: 'user', userId: options.userId } : { kind: 'system' } };
    const upload = await pipeline.upload(actor, new File([text], 'credentials.csv'));
    const plan: ImportPlanRequest = { uploadId: upload.id, mapper: 'credentials', duplicatePolicy: options.policy ?? 'error',
      mapping: autoMatch(parseCsv(text).columns) };
    return { preview: () => pipeline.preview(actor, plan, { limit: 100, offset: 0 }, 'America/Vancouver'),
      /** Starts the import and leaves it queued, for a test that delivers it itself. */
      start: async () => (await pipeline.start(actor, { ...plan, dryRun: false }, 'America/Vancouver')).id,
      /** Starts and runs the import; `waiting` happens between the two, while the run is queued. */
      async run(dryRun = false, waiting?: () => Promise<void>) {
        const job = await pipeline.start(actor, { ...plan, dryRun }, 'America/Vancouver');
        await waiting?.();
        await pipeline.run(gym, job.id);
        return { job: await pipeline.get(gym, job.id), errors: await pipeline.errors(gym, job.id, { limit: 100, offset: 0 }) };
      } };
  }
  return { load, storage, jobs, pipeline, uploadsFor };
}
/** A record holding a stored proof file, as staff attaching one leaves it, made before any run the test starts. */
async function withProof(storage: Map<string, FakeUploads>, fields: Partial<typeof credentialRecords.$inferInsert>) {
  const key = `${gymId}/credentials/${uuidv7()}`;
  if (!storage.has(gymId)) storage.set(gymId, new FakeUploads(gymId, clock));
  await storage.get(gymId)!.put(key, new Uint8Array([1]), 'image/png');
  const record = await factory('credentialRecords', gymId, { createdAt: new Date('2026-01-15T12:00:00Z'), ...fields, proofKey: key });
  return { record, key, deleted: async () => !!(await storage.get(gymId)!.head(key))?.deletedAt };
}
const audited = (action: string) => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
const records = (gym = gymId) => database.forGym(gym, tx => tx.select().from(credentialRecords).orderBy(asc(credentialRecords.id)));
const codes = (row: { issues: { code: string; message: string }[] }) => row.issues.map(issue => issue.code);

describe('credential records from a CSV', () => {
  it('previews each row with the member it matched, or the row error', async () => {
    const f = await fixture();
    const twin = await factory('members', gymId, { email: 'shared@example.test', firstName: 'Bo', lastName: 'Twin' });
    await factory('members', gymId, { email: 'shared@example.test', firstName: 'Cy', lastName: 'Twin' });
    const planned = await analyzed([
      { email: f.member.email!.toUpperCase(), credentialType: 'governing body MEMBERSHIP', credentialNumber: 'GB-1', expiresOn: '2027-06-30' },
      { firstName: 'ana', lastName: f.member.lastName, dateOfBirth: '2001-04-05', credentialType: f.course.id.toUpperCase(), issuedOn: '2026-01-10' },
      { firstName: 'ana', lastName: f.member.lastName, credentialType: 'Safeguarding course' },
      { email: f.member.email!, credentialType: 'Background check', expiresOn: '2027-01-01' },
      { email: f.member.email!, credentialType: 'First aid', expiresOn: '2027-01-01' },
      { email: 'shared@example.test', credentialType: 'Governing body membership', expiresOn: '2027-01-01' },
      { email: f.member.email!, credentialType: 'Governing body membership', expiresOn: '2027-02-30' },
      { email: f.member.email!, credentialType: 'Governing body membership', issuedOn: '2027-03-01', expiresOn: '2027-01-01' },
      { email: f.member.email!, credentialType: 'Safeguarding course', credentialNumber: 'X1' },
      { email: f.member.email!, credentialType: 'Governing body membership' },
      { email: f.member.email!, credentialType: 'Safeguarding course', expiresOn: '2027-01-01' },
      { email: f.member.email!, credentialType: 'Governing body membership', expiresOn: '2027-06-30' },
      { email: f.member.email!, credentialType: 'Coaching certificate', expiresOn: '2027-06-30' },
      { email: 'nobody@example.test', credentialType: 'Governing body membership', expiresOn: '2027-06-30' },
    ]);
    expect(planned[0]).toMatchObject({ action: 'create', issues: [], values: { member: `Ana ${f.member.lastName}`,
      memberId: f.member.id, typeId: f.body.id, credentialType: 'Governing body membership', credentialNumber: 'GB-1', expiresOn: '2027-06-30' } });
    expect(planned[1]).toMatchObject({ action: 'create', issues: [], values: { memberId: f.member.id, typeId: f.course.id, issuedOn: '2026-01-10' } });
    expect(planned.slice(2).map(codes)).toEqual([
      ['missing_required'], ['invalid_value'], ['unknown_reference'], ['unknown_reference'], ['invalid_value'], ['invalid_value'],
      // A row that matched the same member and type earlier in the file (row 3) also makes this one a duplicate.
      ['invalid_value', 'duplicate'], ['missing_required'], ['invalid_value'], ['duplicate'], ['invalid_value'], ['unknown_reference'],
    ]);
    expect(planned[3]!.issues[0]!.message).toBe(message('restrictedType'));
    expect(planned[3]!.values).not.toHaveProperty('memberId');
    expect(planned[5]!.issues[0]!.message).toBe(message('ambiguousMember'));
    expect(planned[11]!.issues[0]!.message).toBe(message('duplicateRow', { row: planned[0]!.rowNumber }));
    expect(planned[12]!.issues[0]!.message).toBe(message('staffOnly'));
    expect(twin.id).toBeTruthy();
    expect(await records()).toEqual([]);
  });

  it('creates current records with an audit naming the import, and never a restricted one', async () => {
    const f = await fixture(), user = await factory('authUser', gymId);
    const profile = await factory('staffProfiles', gymId, { memberId: f.member.id });
    const source = await services().load([
      { email: f.member.email!, credentialType: 'Governing body membership', credentialNumber: 'GB-1', issuedOn: '2026-07-01', expiresOn: '2027-06-30' },
      { email: f.member.email!, credentialType: 'Coaching certificate', expiresOn: '2027-03-31' },
      { email: f.member.email!, credentialType: 'Background check', expiresOn: '2027-01-01' },
    ], { userId: user.id });
    const preview = await source.preview();
    expect(preview.summary).toMatchObject({ create: 2, errors: 1 });
    const dry = await source.run(true);
    expect(dry.job).toMatchObject({ status: 'failed', committedRows: 0, errorCount: 1 });
    expect(await records()).toEqual([]);
    const { job, errors } = await source.run();
    expect(job).toMatchObject({ committedRows: 2, errorCount: 1 });
    expect(errors.data).toEqual([expect.objectContaining({ rowNumber: 4, code: 'invalid_value' })]);
    const saved = await records();
    expect(saved).toEqual([
      expect.objectContaining({ typeId: f.body.id, memberId: f.member.id, staffProfileId: null, number: 'GB-1', issuedOn: '2026-07-01',
        expiresOn: '2027-06-30', status: 'current', verifiedBy: user.id, provider: null, reference: null }),
      expect.objectContaining({ typeId: f.coaching.id, memberId: f.member.id, expiresOn: '2027-03-31', status: 'current' }),
    ]);
    expect(saved.some(row => row.typeId === f.check.id)).toBe(false);
    const audits = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'credential.record.added')));
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ actorUserId: user.id, targetType: 'credential_record', after: expect.objectContaining({ importId: job.id }) });
    expect(JSON.stringify(audits)).not.toContain('GB-1');
    expect(profile.memberId).toBe(f.member.id);
  });

  it('treats a live record of the same type and expiry as a duplicate, by the chosen policy', async () => {
    const f = await fixture();
    const profile = await factory('staffProfiles', gymId, { memberId: f.member.id });
    const earlier = await factory('credentialRecords', gymId, { typeId: f.body.id, staffProfileId: profile.id, memberId: null,
      number: 'OLD', issuedOn: '2025-07-01', expiresOn: '2026-06-30' });
    await factory('credentialRecords', gymId, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2025-06-30', status: 'revoked' });
    const row = { email: f.member.email!, credentialType: 'Governing body membership', credentialNumber: 'NEW', issuedOn: '2025-07-02', expiresOn: '2026-06-30' };
    expect(await analyzed([row])).toMatchObject([{ duplicateIds: [earlier.id], values: { recordId: earlier.id } }]);
    expect((await (await services().load([row])).run()).job).toMatchObject({ committedRows: 0, errorCount: 1 });
    expect((await (await services().load([row], { policy: 'skip' })).run()).job).toMatchObject({ committedRows: 0, errorCount: 0 });
    expect((await (await services().load([row, { ...row, issuedOn: '2024-07-01', expiresOn: '2025-06-30' }], { policy: 'update' })).run()).job)
      .toMatchObject({ committedRows: 2, errorCount: 0 });
    const saved = await records();
    expect(saved.find(item => item.id === earlier.id)).toMatchObject({ number: 'NEW', issuedOn: '2025-07-02', revision: 2, staffProfileId: profile.id });
    // A revoked record is history, not a duplicate: the second row added a new one.
    expect(saved.filter(item => item.expiresOn === '2025-06-30').map(item => item.status).sort()).toEqual(['current', 'revoked']);
    // A replay adds nothing more.
    expect((await (await services().load([row], { policy: 'skip' })).run()).job).toMatchObject({ committedRows: 0 });
    // An update with no number or issue date in the row changes nothing: same revision, no audit.
    const bare = { email: row.email, credentialType: row.credentialType, expiresOn: row.expiresOn };
    expect((await (await services().load([bare], { policy: 'update' })).run()).job).toMatchObject({ errorCount: 0 });
    expect((await records()).find(item => item.id === earlier.id)).toMatchObject({ number: 'NEW', revision: 2 });
    const updates = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'credential.record.updated')));
    expect(updates).toHaveLength(1);
  });

  it('verifies a matched record waiting for review when it updates it, and Skip leaves it waiting', async () => {
    const f = await fixture(), user = await factory('authUser', gymId), source = services();
    const older = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-06-30' });
    const later = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2028-06-30' });
    const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30',
      status: 'pending', number: 'SENT' });
    // Nothing to write beyond the match: the update still verifies it.
    const row = { email: f.member.email!, credentialType: 'Governing body membership', expiresOn: '2027-06-30' };
    expect((await (await source.load([row], { policy: 'skip', userId: user.id })).run()).job).toMatchObject({ committedRows: 0 });
    expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'pending', verifiedBy: null, revision: 1 });
    await (await source.load([row], { policy: 'update', userId: user.id })).run(true);
    expect(await audited('credential.record.approved')).toEqual([]);
    const { job } = await (await source.load([row], { policy: 'update', userId: user.id })).run();
    expect(job).toMatchObject({ committedRows: 1, errorCount: 0 });
    const saved = await records();
    expect(saved).toHaveLength(3);
    expect(saved.find(item => item.id === pending.record.id)).toMatchObject({ status: 'current', number: 'SENT', verifiedBy: user.id,
      verifiedAt: clock.now(), proofKey: pending.key, revision: 2 });
    // As approving it does: the current record it replaces gives up its file, the one expiring later keeps it.
    expect([await older.deleted(), await pending.deleted(), await later.deleted()]).toEqual([true, false, false]);
    expect(await audited('credential.record.approved')).toEqual([expect.objectContaining({ actorUserId: user.id, targetId: pending.record.id,
      before: expect.objectContaining({ status: 'pending' }), after: expect.objectContaining({ status: 'current', importId: job.id }) })]);
    expect(await audited('credential.record.updated')).toEqual([]);
  });

  it('keeps a newer record\'s file when the waiting one it verifies never expires', async () => {
    const f = await fixture(), source = services();
    // The course stopped expiring, and its earlier records kept the dates they had.
    const record = (issuedOn: string, expiresOn: string | null, status: 'current' | 'pending' = 'current') =>
      withProof(source.storage, { typeId: f.course.id, memberId: f.member.id, issuedOn, expiresOn, status });
    const older = await record('2024-03-01', '2025-03-01'), newer = await record('2026-03-01', '2027-03-01');
    const pending = await record('2025-03-01', null, 'pending');
    const { job } = await (await source.load([{ email: f.member.email!, credentialType: f.course.id }], { policy: 'update' })).run();
    expect(job).toMatchObject({ committedRows: 1, errorCount: 0 });
    expect([await older.deleted(), await pending.deleted(), await newer.deleted()]).toEqual([true, false, false]);
  });

  it('deletes a verified record\'s own file when its type deletes on approval', async () => {
    const f = await fixture(), source = services();
    await database.forGym(gymId, tx => tx.update(credentialTypes).set({ proofRetention: 'delete_on_approval' }).where(eq(credentialTypes.id, f.body.id)));
    const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
    await (await source.load([{ email: f.member.email!, credentialType: f.body.id, credentialNumber: 'GB-7', expiresOn: '2027-06-30' }],
      { policy: 'update' })).run();
    expect(await records()).toEqual([expect.objectContaining({ status: 'current', number: 'GB-7', proofKey: null })]);
    expect(await pending.deleted()).toBe(true);
  });

  it('renews the latest earlier record with a later one, releasing its file after the commit', async () => {
    const f = await fixture(), source = services();
    const older = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2025-06-30' });
    const latest = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-06-30' });
    const revoked = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-09-30', status: 'revoked' });
    const submitted = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-12-31', status: 'pending' });
    const load = await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }]);
    await load.preview();
    await load.run(true);
    expect(await latest.deleted()).toBe(false);
    const { job } = await load.run();
    expect(job).toMatchObject({ committedRows: 1, errorCount: 0 });
    const saved = await records();
    expect(saved.find(item => item.id === latest.record.id)).toMatchObject({ status: 'current', proofKey: null, revision: 2 });
    expect([await older.deleted(), await latest.deleted(), await revoked.deleted(), await submitted.deleted()]).toEqual([false, true, false, false]);
    const added = saved.find(item => item.expiresOn === '2027-06-30')!;
    expect(await audited('credential.record.renewed')).toEqual([expect.objectContaining({ targetId: added.id, before: { renews: latest.record.id } })]);
    expect(await audited('credential.record.added')).toEqual([]);
    expect(await audited('credential.proof.deleted')).toEqual([expect.objectContaining({ targetId: latest.record.id, after: { reason: 'superseded' } })]);
  });

  it('renews in expiry order whatever the file\'s order', async () => {
    const f = await fixture(), source = services();
    const current = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-06-30' });
    const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
    expect((await (await source.load([row('2028-06-30'), row('2027-06-30')])).run()).job).toMatchObject({ committedRows: 2, errorCount: 0 });
    const saved = await records(), id = (expiresOn: string) => saved.find(item => item.expiresOn === expiresOn)!.id;
    expect((await audited('credential.record.renewed')).map(event => [event.targetId, event.before]).sort()).toEqual([
      [id('2027-06-30'), { renews: current.record.id }], [id('2028-06-30'), { renews: id('2027-06-30') }]].sort());
    expect(await current.deleted()).toBe(true);
  });

  it('keeps the file of a record expiring after the imported one', async () => {
    const f = await fixture(), source = services();
    const current = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2028-06-30' });
    await (await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }])).run();
    expect(await current.deleted()).toBe(false);
    expect(await audited('credential.record.renewed')).toEqual([]);
    expect(await audited('credential.record.added')).toHaveLength(1);
  });

  it('keeps the file when the chunk that would supersede it rolls back', async () => {
    const f = await fixture(), source = services();
    const current = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-06-30' });
    const failing = vi.spyOn(credentialsMapper, 'commit').mockImplementationOnce(async (tx, rows, context) => {
      await commit(tx, rows, context);
      throw new Error('after the writes');
    });
    const { job } = await (await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }])).run();
    failing.mockRestore();
    expect(job).toMatchObject({ committedRows: 0, errorCount: 1 });
    expect(await records()).toEqual([expect.objectContaining({ id: current.record.id, proofKey: current.key })]);
    expect(await current.deleted()).toBe(false);
  });

  describe('a holder\'s rows more than a chunk apart', () => {
    /** Rows that fill the rest of a chunk of 100 with errors, so the next row opens the following chunk. */
    const filler = (count: number): Cells[] => Array.from({ length: count }, (_, index) =>
      ({ email: `nobody-${index}@example.test`, credentialType: 'Governing body membership', expiresOn: '2027-01-01' }));

    it('releases a verified submission\'s file when a later record from the file committed in an earlier chunk', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      // Row 1 is the later record (chunk one); the submission it renews is verified 101 rows on (chunk two).
      const { job } = await (await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id })).run();
      expect(job).toMatchObject({ totalRows: 101, committedRows: 2, errorCount: 99 });
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'current', proofKey: null });
      expect(await pending.deleted()).toBe(true);
      expect((await records()).map(item => item.importRunId)).toEqual([job.id, job.id]);
    });

    it('keeps the file when the file\'s record in the earlier chunk expires before the verified one', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      await (await source.load([row('2026-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id })).run();
      expect(await pending.deleted()).toBe(false);
    });

    it('keeps the file when the earlier chunk only touched a record that was already current', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const held = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2028-06-30' });
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      await (await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id })).run();
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'current', proofKey: pending.key });
      expect([await held.deleted(), await pending.deleted()]).toEqual([false, false]);
    });

    it('keeps the file when the earlier chunk\'s new record renewed a different record', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const renewed = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-12-31' });
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      await (await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id })).run();
      expect([await renewed.deleted(), await pending.deleted()]).toEqual([true, false]);
    });

    it('releases the file a submission verified in the earlier chunk replaces, as approving both in one chunk does', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const later = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2028-06-30', status: 'pending' });
      const earlier = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      await (await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id })).run();
      expect([await later.deleted(), await earlier.deleted()]).toEqual([false, true]);
    });

    it('releases that file also when the later submission was sent in after the run was started', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-12-31' });
      const earlier = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      const loaded = await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')], { policy: 'update', userId: user.id });
      await loaded.run(false, async () => {
        clock.advance(60_000);
        await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2028-06-30', status: 'pending', createdAt: clock.now() });
        clock.advance(60_000);
      });
      expect(await earlier.deleted()).toBe(true);
    });

    it('releases the file of the record they renew once, whatever order the file gives them', async () => {
      const f = await fixture(), source = services();
      const current = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2026-06-30' });
      const row = (expiresOn: string) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn });
      await (await source.load([row('2028-06-30'), ...filler(99), row('2027-06-30')])).run();
      expect((await records()).map(item => item.expiresOn).sort()).toEqual(['2026-06-30', '2027-06-30', '2028-06-30']);
      expect(await current.deleted()).toBe(true);
      expect(await audited('credential.proof.deleted')).toHaveLength(1);
    });
  });

  describe('the records a run takes for its own', () => {
    const rows = (f: Awaited<ReturnType<typeof fixture>>, ...dates: string[]) =>
      dates.map(expiresOn => ({ email: f.member.email!, credentialType: f.body.id, expiresOn }));
    const waiting = (source: ReturnType<typeof services>, f: Awaited<ReturnType<typeof fixture>>) =>
      withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
    /** Rows of unknown members, so the row after them opens the run's second chunk. */
    const filler: Cells[] = Array.from({ length: 99 }, (_, index) =>
      ({ email: `nobody-${index}@example.test`, credentialType: 'Governing body membership', expiresOn: '2027-01-01' }));

    it.each(['the importer', 'a colleague'])('keeps the file when %s adds or approves a later record by hand while the run waits', async who => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const other = who === 'the importer' ? user : await factory('authUser', gymId);
      const pending = await waiting(source, f);
      const { job } = await (await source.load(rows(f, '2027-06-30'), { policy: 'update', userId: user.id })).run(false, async () => {
        clock.advance(60_000);
        const byHand = { typeId: f.body.id, memberId: f.member.id, verifiedBy: other.id, verifiedAt: clock.now() };
        // Added by hand (created and verified at once), and approved (sent in long before).
        await factory('credentialRecords', gymId, { ...byHand, expiresOn: '2028-06-30', createdAt: clock.now() });
        await factory('credentialRecords', gymId, { ...byHand, expiresOn: '2029-06-30', createdAt: new Date('2026-01-15T12:00:00Z') });
        clock.advance(60_000);
      });
      expect(job).toMatchObject({ committedRows: 1, errorCount: 0 });
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'current', proofKey: pending.key });
      expect(await pending.deleted()).toBe(false);
    });

    it('marks what it creates or verifies, not what it only updates, and renews a verified submission within one chunk', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const touched = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2029-06-30' });
      const pending = await waiting(source, f);
      const load = await source.load(rows(f, '2028-06-30', '2027-06-30', '2029-06-30').map(row => ({ ...row, credentialNumber: 'GB-9' })),
        { policy: 'update', userId: user.id });
      const { job } = await load.run();
      expect(job).toMatchObject({ committedRows: 3, errorCount: 0 });
      expect((await records()).map(item => [item.expiresOn, item.importRunId]).sort()).toEqual([
        ['2027-06-30', job.id], ['2028-06-30', job.id], ['2029-06-30', null]]);
      expect([await pending.deleted(), await touched.deleted()]).toEqual([true, false]);
    });

    it('does not take a record an earlier run wrote', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      await (await source.load(rows(f, '2028-06-30'), { userId: user.id })).run();
      const pending = await waiting(source, f);
      await (await source.load(rows(f, '2027-06-30'), { policy: 'update', userId: user.id })).run();
      expect(await pending.deleted()).toBe(false);
    });

    it('takes nothing for a system run, which verifies nobody', async () => {
      const f = await fixture(), source = services(), pending = await waiting(source, f);
      const { job } = await (await source.load([...rows(f, '2028-06-30'), ...filler, ...rows(f, '2027-06-30')], { policy: 'update' })).run();
      expect(job).toMatchObject({ committedRows: 2 });
      expect(await pending.deleted()).toBe(false);
    });

    /** A two-chunk run whose second chunk rolls back once and is delivered again; `between` happens before it is. */
    async function redelivered(source: ReturnType<typeof services>, f: Awaited<ReturnType<typeof fixture>>, between?: () => Promise<unknown>) {
      const user = await factory('authUser', gymId), pending = await waiting(source, f);
      const load = await source.load([...rows(f, '2028-06-30'), ...filler, ...rows(f, '2027-06-30')], { policy: 'update', userId: user.id });
      const failing = vi.spyOn(credentialsMapper, 'commit').mockImplementationOnce(commit).mockImplementationOnce(async (tx, planned, context) => {
        await commit(tx, planned, context);
        throw new ImportPreparationChanged('delivered again');
      });
      const id = await load.start();
      await expect(source.pipeline.run(gymId, id)).rejects.toThrow(ImportPreparationChanged);
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'pending', importRunId: null });
      await between?.();
      await source.pipeline.run(gymId, id, 2);
      failing.mockRestore();
      expect(await source.pipeline.get(gymId, id)).toMatchObject({ committedRows: 2, errorCount: 99 });
      return { id, pending };
    }

    it('gives the same result when its second chunk is delivered again', async () => {
      const f = await fixture(), source = services(), { id, pending } = await redelivered(source, f);
      expect((await records()).map(item => item.importRunId)).toEqual([id, id]);
      expect(await pending.deleted()).toBe(true);
      expect(await audited('credential.proof.deleted')).toHaveLength(1);
    });

    it('keeps the file when the earlier chunk\'s records were written before runs were recorded', async () => {
      const f = await fixture(), source = services();
      // The upgrade adds the column empty, between the two chunks of a run under way.
      const { pending } = await redelivered(source, f, () => database.forGym(gymId, tx => tx.update(credentialRecords).set({ importRunId: null })));
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'current', proofKey: pending.key });
      expect(await pending.deleted()).toBe(false);
    });

    it('lets a run be pruned, leaving its records as they were', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const { job } = await (await source.load(rows(f, '2028-06-30'), { userId: user.id })).run();
      clock.advance(RUN_RETENTION_MS + 60_000);
      await createImportRetention({ uploadsFor: source.uploadsFor, clock, scope: database.forGym }).expire(gymId);
      expect(await database.forGym(gymId, tx => tx.select().from(importRuns))).toEqual([]);
      expect((await records()).map(item => item.importRunId)).toEqual([job.id]);
      const pending = await waiting(source, f);
      await (await source.load(rows(f, '2027-06-30'), { policy: 'update', userId: user.id })).run();
      expect(await pending.deleted()).toBe(false);
    });
  });

  describe('a record that never expires', () => {
    const dated = (source: ReturnType<typeof services>, f: Awaited<ReturnType<typeof fixture>>, issuedOn: string, expiresOn: string) =>
      withProof(source.storage, { typeId: f.course.id, memberId: f.member.id, issuedOn, expiresOn });
    // The course stopped expiring, and its earlier records kept the dates they had.
    it('renews only a dated record issued on or before it', async () => {
      const f = await fixture(), source = services();
      const older = await dated(source, f, '2024-03-01', '2025-03-01'), newer = await dated(source, f, '2026-03-01', '2027-03-01');
      const { job } = await (await source.load([{ email: f.member.email!, credentialType: f.course.id, issuedOn: '2025-06-01' }])).run();
      expect(job).toMatchObject({ committedRows: 1, errorCount: 0 });
      expect([await older.deleted(), await newer.deleted()]).toEqual([true, false]);
      const renewed = await audited('credential.record.renewed');
      expect(renewed).toEqual([expect.objectContaining({ before: { renews: older.record.id } })]);
    });

    it('renews nothing when it has no issue date', async () => {
      const f = await fixture(), source = services();
      const older = await dated(source, f, '2024-03-01', '2025-03-01'), newer = await dated(source, f, '2026-03-01', '2027-03-01');
      await (await source.load([{ email: f.member.email!, credentialType: f.course.id }])).run();
      expect([await older.deleted(), await newer.deleted()]).toEqual([false, false]);
      expect(await audited('credential.record.renewed')).toEqual([]);
      expect(await audited('credential.record.added')).toHaveLength(1);
    });

    it('renews nothing when the dated record has no issue date', async () => {
      const f = await fixture(), source = services();
      const undated = await withProof(source.storage, { typeId: f.course.id, memberId: f.member.id, issuedOn: null, expiresOn: '2025-03-01' });
      await (await source.load([{ email: f.member.email!, credentialType: f.course.id, issuedOn: '2026-01-01' }])).run();
      expect(await undated.deleted()).toBe(false);
    });
  });

  describe('the notice to a holder whose submission an import verifies', () => {
    const notices = (jobs: FakeJobs) => jobs.jobs.filter(job => job.name === reviewNoticeJob);

    it('is queued once the chunk has committed, and not for a record that stays waiting', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const row = { email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' };
      await (await source.load([row], { policy: 'skip', userId: user.id })).run();
      await (await source.load([row], { policy: 'update', userId: user.id })).run(true);
      expect(notices(source.jobs)).toEqual([]);
      await (await source.load([row], { policy: 'update', userId: user.id })).run();
      expect(notices(source.jobs)).toEqual([expect.objectContaining({ payload: { recordId: pending.record.id },
        options: expect.objectContaining({ gymId, idempotencyKey: reviewNoticeKey(pending.record.id) }) })]);
    });

    it('is not queued when the chunk rolls back', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const failing = vi.spyOn(credentialsMapper, 'commit').mockImplementationOnce(async (tx, rows, context) => {
        await commit(tx, rows, context);
        throw new Error('after the writes');
      });
      await (await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }],
        { policy: 'update', userId: user.id })).run();
      failing.mockRestore();
      expect(notices(source.jobs)).toEqual([]);
    });

    it('is not queued for a system import, which verifies nobody', async () => {
      const f = await fixture(), source = services();
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const queued = vi.fn(async () => undefined);
      const document = parseCsv(csv([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }]));
      const plan: ImportPlanRequest = { uploadId: uuidv7(), mapper: 'credentials', mapping: autoMatch(document.columns), duplicatePolicy: 'update' };
      const context: MapperContext = { gymId, actor: { kind: 'system' }, clock, runId: uuidv7(), timezone: 'America/Vancouver',
        sourceRows: document.rows, enqueue: queued };
      await database.forGym(gymId, async tx => {
        const planned = (await credentialsMapper.analyze(tx, document.rows, plan, context)).map(row => ({ ...row, action: 'update' as const }));
        await commit(tx, planned, context);
      });
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'current' });
      expect(queued).not.toHaveBeenCalled();
    });

    it('goes once when the run is delivered again after its chunk committed', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      const { job } = await (await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }],
        { policy: 'update', userId: user.id })).run();
      await source.pipeline.run(gymId, job.id);
      await source.pipeline.run(gymId, job.id);
      expect(notices(source.jobs)).toEqual([expect.objectContaining({ payload: { recordId: pending.record.id } })]);
    });

    it('is queued with the chunk: a queue that fails keeps the submission waiting and no notice is lost', async () => {
      const f = await fixture(), source = services(), user = await factory('authUser', gymId);
      const pending = await withProof(source.storage, { typeId: f.body.id, memberId: f.member.id, expiresOn: '2027-06-30', status: 'pending' });
      // The import's own job is queued as usual; the first notice fails.
      const original = source.jobs.enqueue.bind(source.jobs);
      let failed = false;
      const failing = vi.spyOn(source.jobs, 'enqueue').mockImplementation(async (name, payload, options, transaction) => {
        if (name === reviewNoticeJob && !failed) { failed = true; throw new Error('queue down'); }
        return original(name, payload, options, transaction);
      });
      const loaded = await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }],
        { policy: 'update', userId: user.id });
      const first = await loaded.run();
      failing.mockRestore();
      expect(first.job).toMatchObject({ committedRows: 0, errorCount: 1 });
      expect((await records()).find(item => item.id === pending.record.id)).toMatchObject({ status: 'pending', proofKey: pending.key });
      expect(notices(source.jobs)).toEqual([]);
      // Importing the row again verifies it and queues its notice in the same transaction.
      await (await source.load([{ email: f.member.email!, credentialType: f.body.id, expiresOn: '2027-06-30' }],
        { policy: 'update', userId: user.id })).run();
      expect(notices(source.jobs)).toHaveLength(1);
    });
  });

  it('keeps a preview row the same size however many rows the file has for one holder', async () => {
    const f = await fixture();
    const day = (index: number) => new Date(Date.UTC(2030, 0, 1 + index)).toISOString().slice(0, 10);
    const planned = await analyzed(Array.from({ length: 250 }, (_, index) => ({ email: f.member.email!, credentialType: f.body.id, expiresOn: day(index) })));
    const sizes = planned.map(row => JSON.stringify(row.values).length);
    expect(Math.max(...sizes)).toBe(Math.min(...sizes));
  });

  it('never matches another gym\'s members or types, and writes only to its own gym', async () => {
    const mine = await fixture(), theirs = await fixture(otherGym);
    await database.forGym(otherGym, tx => tx.update(credentialTypes).set({ name: 'Their membership' }).where(eq(credentialTypes.id, theirs.body.id)));
    const planned = await analyzed([
      { email: theirs.member.email!, credentialType: 'Governing body membership', expiresOn: '2027-01-01' },
      { email: mine.member.email!, credentialType: theirs.body.id, expiresOn: '2027-01-01' },
      { email: mine.member.email!, credentialType: 'Their membership', expiresOn: '2027-01-01' },
    ]);
    expect(planned.map(codes)).toEqual([['unknown_reference'], ['unknown_reference'], ['unknown_reference']]);
    const { job } = await (await services().load([{ email: mine.member.email!, credentialType: 'Governing body membership', expiresOn: '2027-01-01' }])).run();
    expect(job.committedRows).toBe(1);
    expect(await records(otherGym)).toEqual([]);
    expect(await records()).toEqual([expect.objectContaining({ memberId: mine.member.id, typeId: mine.body.id })]);
  });

  it('refuses archived types and erased members', async () => {
    const f = await fixture();
    await database.forGym(gymId, tx => tx.update(credentialTypes).set({ archivedAt: clock.now() }).where(eq(credentialTypes.id, f.course.id)));
    const erased = await factory('members', gymId, { email: 'gone@example.test', anonymizedAt: clock.now() });
    const planned = await analyzed([
      { email: f.member.email!, credentialType: 'Safeguarding course' },
      { email: erased.email!, credentialType: 'Governing body membership', expiresOn: '2027-01-01' },
    ]);
    expect(planned.map(item => item.issues[0]?.message)).toEqual([message('unknownType'), message('unknownMember')]);
  });
});
