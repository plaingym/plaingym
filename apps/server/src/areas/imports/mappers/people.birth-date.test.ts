// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { householdUsers, households, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { ImportPlanRequest } from '@plaingym/shared/contracts';
import { TestClock } from '../../../core/clock.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { FakeUploads } from '../../../infra/storage/index.js';
import { autoMatch, csvLine, parseCsv } from '../pipeline.csv.js';
import { createImportPipeline } from '../pipeline.js';
import { peopleMapper } from './people.js';
import { ImportPreparationChanged, type MapperContext } from './registry.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-21T12:00:00Z');
let gym: string, otherGym: string;
beforeEach(async () => { gym = uuidv7(); otherGym = uuidv7(); await factory('gyms', gym); await factory('gyms', otherGym); });

const child = '2015-04-25', adult = '1990-05-01', message = 'This member has their own portal login, which needs a date of birth showing they are at least 18. Revoke that login under Portal access first.';
const refused = { column: 'Date of birth', code: 'invalid_value', message };
/** A member the file finds by name and email, with an adult birth date and, unless told otherwise, their own login. */
async function person(firstName: string, { gymId = gym, login = 'member' as 'member' | 'payer' | 'none', dateOfBirth = adult as string | null } = {}) {
  const member = await factory('members', gymId, { firstName, lastName: 'Fields', email: `${firstName.toLowerCase()}@example.test`, dateOfBirth });
  if (login !== 'none') await factory('householdUsers', gymId, { householdId: member.householdId, scope: login, memberId: member.id });
  return member;
}
const file = (...rows: [firstName: string, dateOfBirth: string][]) => csvLine(['First Name', 'Last Name', 'Email', 'Date of birth'])
  + rows.map(([name, date]) => csvLine([name, 'Fields', `${name.toLowerCase()}@example.test`, date])).join('');
async function load(csv: string, { timezone = 'UTC', ...options }: Partial<ImportPlanRequest> & { timezone?: string } = {}) {
  const uploads = new FakeUploads(gym, clock), actor = { gymId: gym, actor: { kind: 'system' } } as const;
  const pipeline = createImportPipeline({ scope: database.forGym, clock, jobs: new FakeJobs(clock), uploadsFor: async () => uploads });
  const upload = await pipeline.upload(actor, new File([csv], 'members.csv'));
  const plan: ImportPlanRequest = { uploadId: upload.id, mapper: 'people', mapping: autoMatch(parseCsv(csv).columns), duplicatePolicy: 'update', ...options };
  return {
    preview: async () => (await pipeline.preview(actor, plan, { limit: 100, offset: 0 }, timezone)).data.map(row => row.action),
    async run(dryRun = false) {
      const job = await pipeline.start(actor, { ...plan, dryRun }, timezone);
      await pipeline.run(gym, job.id);
      return { job: await pipeline.get(gym, job.id), issues: (await pipeline.errors(gym, job.id, { limit: 100, offset: 0 })).data };
    },
  };
}
const birthDate = async (id: string, gymId = gym) => (await database.forGym(gymId, tx => tx.select({ date: members.dateOfBirth }).from(members).where(eq(members.id, id))))[0]!.date;

it('refuses a birth date under 18 for a member with their own login in the preview, dry run and commit, and imports the other rows', async () => {
  const own = await person('Own'), undated = await person('Undated', { dateOfBirth: null }), payer = await person('Payer', { login: 'payer' });
  const none = await person('None', { login: 'none' }), corrected = await person('Corrected'), kept = await person('Kept', { dateOfBirth: child });
  // The same person with their own login in another gym changes nothing here.
  const foreign = await person('None', { gymId: otherGym });
  const source = await load(file(['Own', child], ['Undated', child], ['Payer', child], ['None', child], ['Corrected', '1991-06-02'], ['Kept', child], ['New', child]));
  expect(await source.preview()).toEqual(['error', 'error', 'update', 'update', 'update', 'update', 'create']);
  expect((await source.run(true)).issues).toMatchObject([refused, refused]);
  const { job, issues } = await source.run();
  expect(job).toMatchObject({ committedRows: 5, errorCount: 2 });
  expect(issues).toMatchObject([{ rowNumber: 2, ...refused }, { rowNumber: 3, ...refused }]);
  expect(await Promise.all([own, undated, payer, none, corrected, kept].map(row => birthDate(row.id)))).toEqual([adult, null, child, child, '1991-06-02', child]);
  expect(await birthDate(foreign.id, otherGym)).toBe(adult);
});
it('counts 18 on the gym\'s own date', async () => {
  await person('Own');
  // Eighteen on the 22nd, which has begun in Auckland and not in UTC.
  const csv = file(['Own', '2008-12-22']);
  expect(await (await load(csv)).preview()).toEqual(['error']);
  const auckland = await load(csv, { timezone: 'Pacific/Auckland' });
  expect(await auckland.preview()).toEqual(['update']);
  expect((await auckland.run()).job).toMatchObject({ committedRows: 1, errorCount: 0 });
});
it('reports a row that takes back the adult date an earlier row gives the same member, and imports the others', async () => {
  // Each row finds the member its own way: the first by email, the second by the birth date on record.
  const own = await person('Own', { dateOfBirth: child }), none = await person('None', { login: 'none', dateOfBirth: child });
  const csv = csvLine(['First Name', 'Last Name', 'Email', 'Date of birth']) + [['Own', 'own@example.test', adult], ['Own', '', child],
    ['None', 'none@example.test', adult], ['None', '', child], ['New', 'new@example.test', adult]]
    .map(([name, email, date]) => csvLine([name!, 'Fields', email!, date!])).join('');
  const source = await load(csv);
  expect(await source.preview()).toEqual(['update', 'error', 'update', 'update', 'create']);
  const { job, issues } = await source.run();
  expect(job).toMatchObject({ committedRows: 4, errorCount: 1 });
  expect(issues).toMatchObject([{ rowNumber: 3, ...refused }]);
  expect(await Promise.all([own, none].map(row => birthDate(row.id)))).toEqual([adult, child]);
});
it('leaves a row that updates nobody alone', async () => {
  const own = await person('Own');
  expect(await (await load(file(['Own', child]), { duplicatePolicy: 'skip' })).preview()).toEqual(['skip']);
  expect(await birthDate(own.id)).toBe(adult);
});
it('checks again at commit for a login made after the preview', async () => {
  const own = await person('Own', { login: 'none' }), source = await load(file(['Own', child], ['New', adult]));
  expect(await source.preview()).toEqual(['update', 'create']);
  await factory('householdUsers', gym, { householdId: own.householdId, scope: 'member', memberId: own.id });
  const { job, issues } = await source.run();
  expect(job).toMatchObject({ committedRows: 1, errorCount: 1 });
  expect(issues).toMatchObject([refused]);
  expect(await birthDate(own.id)).toBe(adult);
});
it('prepares the rows again when a login is made while the commit waits for the household', async () => {
  const own = await person('Own', { login: 'none' }), rows = parseCsv(file(['Own', child])).rows;
  const plan: ImportPlanRequest = { uploadId: uuidv7(), mapper: 'people', duplicatePolicy: 'update', mapping: autoMatch(Object.keys(rows[0]!.values)) };
  const context: MapperContext = { gymId: gym, actor: { kind: 'system' }, runId: uuidv7(), clock, timezone: 'UTC', sourceRows: rows };
  const analyze = () => database.forGym(gym, tx => peopleMapper.analyze(tx, rows, plan, context));
  const planned = (await analyze()).map(row => ({ ...row, action: 'update' as const }));
  expect(planned[0]!.issues).toEqual([]);
  const userId = (await factory('authUser', gym)).id, locked = Promise.withResolvers<void>(), link = Promise.withResolvers<void>();
  const holder = database.forGym(gym, async tx => {
    await tx.select({ id: households.id }).from(households).where(eq(households.id, own.householdId)).for('update');
    locked.resolve();
    await link.promise;
    await tx.insert(householdUsers).values({ gymId: gym, householdId: own.householdId, userId, scope: 'member', memberId: own.id, createdAt: clock.now() });
  });
  try {
    await locked.promise;
    const committing = database.forGym(gym, tx => peopleMapper.commit(tx, planned, context));
    const rejected = expect(committing).rejects.toThrow(ImportPreparationChanged);
    await expect.poll(async () => (await database.system.sql`select exists (select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query ilike ${'%"households"%'}) as waiting`)[0]!.waiting, { timeout: 5000 }).toBe(true);
    link.resolve();
    await holder;
    await rejected;
  } finally { link.resolve(); await holder.catch(() => undefined); }
  expect(await birthDate(own.id)).toBe(adult);
  // The next attempt reads the login and reports the row.
  expect((await analyze())[0]!.issues).toMatchObject([refused]);
});
