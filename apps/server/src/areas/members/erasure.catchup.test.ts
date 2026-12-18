// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures place audit rows and age a gym's marks by the database's own time.
import { asc, eq, getTableColumns, sql } from 'drizzle-orm';
import { attendances, auditCatchupMarks, auditEvents, erasureBillingEmailClears, erasureCustomerRedactions, erasureRedactionJobs, households, leads,
  memberRanks, members,
  privateCreditEntries, publicRequests, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup, type AuditCatchupStep } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { guardRedaction, queueEarlierRedactions, redactCustomerJob } from './erasure-redaction.js';
import { erasedCustomerOf, recordBillingEmailEvent } from './erasure-redaction.query.js';
import { erasedMemberLanguagesCatchup, erasedOverrideReasonsCatchup, erasureCatchup } from './erasure.catchup.js';
import { createMembersService } from './members.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-01T12:00:00Z');
const service = createMembersService({ scope: database.forGym, clock, pinSecret: async () => new Uint8Array(32).fill(7) });
const customer = () => `cus_${uuidv7().replaceAll('-', '')}`;
let gymId: string, otherGym: string, minutes: number;
beforeEach(async () => {
  gymId = uuidv7(); otherGym = uuidv7(); minutes = 600;
  for (const id of [gymId, otherGym]) await factory('gyms', id);
});

/** An audit row alone, as the earlier release left it; each is a minute later than the one before. */
async function audit(action: string, targetType: string, targetId: string, values: { before?: object; after?: object; ago?: number; gym?: string } = {}) {
  const id = uuidv7(), { gym = gymId, ago = minutes--, before, after } = values;
  await database.forGym(gym, tx => tx.insert(auditEvents).values({ id, gymId: gym, actorKind: 'system', action, targetType, targetId, before, after,
    occurredAt: new Date(Date.now() - ago * 60_000), createdAt: sql`now() - make_interval(mins => ${ago})` }));
  return id;
}
const erased = (householdId: string, stripeCustomerId: string, gym = gymId) =>
  audit('household.anonymized', 'household', householdId, { before: { stripeCustomerId }, gym });
const redacted = (stripeCustomerId: string, ago?: number) =>
  audit('members.erasure.customer_redacted', 'gym', gymId, { after: { stripeCustomerId }, ...ago === undefined ? {} : { ago } });
const unlinked = (householdId: string, ago?: number) => audit('billing.customer.unlinked', 'household', householdId,
  { after: { customerId: null, reason: 'unreadable' }, ...ago === undefined ? {} : { ago } });
const queued = (householdId: string, stripeCustomerId: string, erasure: string, key?: string) =>
  audit('members.erasure.redaction_queued', 'household', householdId, { after: { stripeCustomerId, erasure, ...key ? { key } : {} } });
const onMarker = (action: string, marker: string, after: object) => audit(`members.erasure.${action}`, 'audit_event', marker, { after });

const run = async (pageSize = 500, steps: readonly AuditCatchupStep[] = [erasureCatchup, erasedMemberLanguagesCatchup]) => {
  await database.forGym(gymId, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 day'` }));
  await createAuditCatchup({ steps: () => steps, scope: database.forGym, pageSize }).run(gymId);
};
const state = (gym = gymId) => database.forGym(gym, async tx => ({
  erasures: await tx.select().from(erasureCustomerRedactions).orderBy(asc(erasureCustomerRedactions.id)),
  jobs: await tx.select().from(erasureRedactionJobs).orderBy(asc(erasureRedactionJobs.id)),
  clears: await tx.select().from(erasureBillingEmailClears).orderBy(asc(erasureBillingEmailClears.id)),
}));
/** The daily check, without the queue's recovery: these jobs were never in the fake queue, so it would record them missing. */
const sweep = (jobs: FakeJobs) => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs: { enqueue: jobs.enqueue.bind(jobs) }, clock, scope: database.forGym });

describe('erased customers', () => {
  it('queues an erasure known only from its audit once, in its own gym, and a second run changes nothing', async () => {
    const jobs = new FakeJobs(clock), customerId = customer(), erasure = await erased(uuidv7(), customerId);
    await erased(uuidv7(), customer(), otherGym);
    expect(await sweep(jobs)).toBe(0);

    await run();
    expect(await sweep(jobs)).toBe(1);
    expect(jobs.jobs.map(job => [job.name, job.options.idempotencyKey])).toEqual([[redactCustomerJob, `redact-earlier:${erasure}`]]);
    expect(jobs.jobs[0]!.payload).toMatchObject({ customerId, erasure });
    const before = await state();
    await run();
    expect(await state()).toEqual(before);
    expect(await sweep(jobs)).toBe(0);
    expect(await state(otherGym)).toEqual({ erasures: [], jobs: [], clears: [] });
  });

  it('queues none whose customer was redacted after it, but the one erased again later', async () => {
    const jobs = new FakeJobs(clock), customerId = customer(), home = uuidv7();
    const first = await erased(home, customerId);
    await redacted(customerId);
    const second = await erased(home, customerId);
    await run();
    expect((await state()).erasures).toMatchObject([
      { id: first, redactedAt: expect.any(Date), linkEndedAt: expect.any(Date) },
      { id: second, redactedAt: null, linkEndedAt: null },
    ]);
    expect(await sweep(jobs)).toBe(1);
    expect(jobs.jobs[0]!.options.idempotencyKey).toBe(`redact-earlier:${second}`);
  });

  it('ends an earlier erasure\'s link at an unlink, not at one before it', async () => {
    const home = uuidv7(), customerId = customer(), linkOf = () => database.forGym(gymId, tx => erasedCustomerOf(tx, gymId, home));
    await unlinked(home);
    await erased(home, customerId);
    await run();
    expect(await linkOf()).toBe(customerId);
    await unlinked(home);
    await run();
    expect(await linkOf()).toBeUndefined();
    // The redaction is still due.
    expect(await sweep(new FakeJobs(clock))).toBe(1);
  });

  it('passes over a value that is no Stripe customer, and an erasure a marker from before markers named theirs handled', async () => {
    const home = uuidv7(), customerId = customer();
    await erased(home, '../cus_x');
    await audit('household.anonymized', 'household', home);
    await erased(home, customerId);
    await audit('members.erasure.redaction_queued', 'household', home, { after: { stripeCustomerId: customerId } });
    await run();
    expect((await state()).erasures).toEqual([]);
  });

  it('keeps an erasure due whose transaction began before such a marker but wrote its row after it', async () => {
    const home = uuidv7(), customerId = customer();
    await audit('members.erasure.redaction_queued', 'household', home, { after: { stripeCustomerId: customerId }, ago: 60 });
    const erasure = await audit('household.anonymized', 'household', home, { before: { stripeCustomerId: customerId }, ago: 61 });
    await run();
    expect((await state()).erasures).toMatchObject([{ id: erasure, stripeCustomerId: customerId, redactedAt: null }]);
  });

  it('fills in a redaction the earlier release made of an erasure this one recorded, and leaves what this one wrote', async () => {
    const customerId = customer(), jobs = new FakeJobs(clock);
    const home = await factory('households', gymId, { stripeCustomerId: customerId }), person = await factory('members', gymId, { householdId: home.id });
    // Older rows about the same household and customer.
    await redacted(customerId); await unlinked(home.id);
    await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
    const before = await state();
    expect(before.erasures).toMatchObject([{ stripeCustomerId: customerId, redactedAt: null, linkEndedAt: null }]);
    await run();
    expect(await state()).toEqual(before);

    await redacted(customerId, 0);
    await run();
    expect((await state()).erasures).toEqual([{ ...before.erasures[0]!, redactedAt: expect.any(Date) }]);
  });

  it('never brings back a customer ID dropped after its redaction', async () => {
    const customerId = customer(), home = await factory('households', gymId, { stripeCustomerId: customerId });
    const person = await factory('members', gymId, { householdId: home.id });
    await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    await guardRedaction(async () => undefined, { clock, scope: database.forGym })(gymId, customerId);
    expect(await sweep(new FakeJobs(clock))).toBe(0);
    const before = await state();
    expect(before.erasures).toMatchObject([{ stripeCustomerId: null, redactedAt: clock.now() }]);
    await run();
    expect(await state()).toEqual(before);
    // Nor when the earlier release unlinks the household or redacts the customer again.
    await unlinked(home.id, 0); await redacted(customerId, 0);
    await run();
    expect((await state()).erasures).toEqual([{ ...before.erasures[0]!, linkEndedAt: expect.any(Date) }]);
  });
});

describe('the daily check\'s jobs', () => {
  it.each([500, 1])('rebuilds each job with its end, release and resets, %i audit rows to a page', async pageSize => {
    const home = uuidv7(), customerId = customer(), erasure = await erased(home, customerId);
    const first = await queued(home, customerId, erasure);
    await onMarker('customer_redaction_reset', first, { erasure });
    await onMarker('customer_redaction_reset', first, { erasure });
    const skip = await onMarker('customer_redaction_skipped', first, { erasure, reason: 'linked' });
    const key = `redact-earlier:${erasure}:${skip}`, second = await queued(home, customerId, erasure, key);
    await run(pageSize);
    expect((await state()).jobs).toMatchObject([
      { id: first, erasureId: erasure, jobKey: `redact-earlier:${erasure}`, endedReason: 'linked', releasedBy: skip, resets: 2 },
      { id: second, erasureId: erasure, jobKey: key, endedAt: null, endedReason: null, releasedBy: null, resets: 0 },
    ]);
    // The second job still stands for the erasure.
    expect(await sweep(new FakeJobs(clock))).toBe(0);

    // A gym-wide linked skip releases both; the customer is due again under its ID.
    const gymSkip = await audit('members.erasure.customer_redaction_skipped', 'gym', gymId, { after: { stripeCustomerId: customerId, reason: 'linked' } });
    await run(pageSize);
    expect((await state()).jobs).toMatchObject([{ releasedBy: gymSkip, resets: 2 }, { endedReason: 'linked', releasedBy: gymSkip }]);
    const jobs = new FakeJobs(clock);
    expect(await sweep(jobs)).toBe(1);
    expect(jobs.jobs[0]!.options.idempotencyKey).toBe(`redact-earlier:${erasure}:${gymSkip}`);
  });

  it('brings an erasure\'s jobs with it when a page names only its household or its customer', async () => {
    for (const about of ['household', 'customer'] as const) {
      const home = uuidv7(), customerId = customer();
      // Both come before the erasure, so it is still due.
      const named = about === 'household' ? await unlinked(home) : await redacted(customerId);
      const erasure = await erased(home, customerId), marker = await queued(home, customerId, erasure);
      // That page alone, as when the next one fails.
      await database.forGym(gymId, async tx => erasureCatchup.apply(tx, gymId, await tx.select().from(auditEvents).where(eq(auditEvents.id, named))));
      const { erasures, jobs } = await state();
      expect(erasures.find(row => row.id === erasure)).toMatchObject({ redactedAt: null, linkEndedAt: null });
      expect(jobs.filter(row => row.erasureId === erasure).map(row => row.id)).toEqual([marker]);
      expect(await sweep(new FakeJobs(clock))).toBe(0);
    }
  });

  it('only adds to a job this release recorded: an end it lacks, a newer release and a larger count', async () => {
    const home = uuidv7(), customerId = customer(), erasure = await erased(home, customerId);
    await run();
    expect(await sweep(new FakeJobs(clock))).toBe(1);
    const [job] = (await state()).jobs, newest = 'ffffffff-ffff-7fff-bfff-ffffffffffff';
    await onMarker('customer_redaction_reset', job!.id, { erasure });
    const gone = await onMarker('customer_redaction_abandoned', job!.id, { erasure });
    await run();
    const [goneAt] = await database.forGym(gymId, tx => tx.select({ at: auditEvents.createdAt }).from(auditEvents).where(eq(auditEvents.id, gone)));
    expect((await state()).jobs).toEqual([{ ...job!, endedAt: goneAt!.at, endedReason: 'abandoned', resets: 1 }]);

    const kept = { endedAt: clock.now(), endedReason: 'missing_job', releasedBy: newest, resets: 4 };
    await database.forGym(gymId, tx => tx.update(erasureRedactionJobs).set(kept).where(eq(erasureRedactionJobs.id, job!.id)));
    await onMarker('customer_redaction_skipped', job!.id, { erasure, reason: 'linked' });
    await run();
    expect((await state()).jobs).toEqual([{ ...job!, ...kept }]);
  });

  it('leaves a recorded job alone once its erasure is redacted', async () => {
    const home = uuidv7(), customerId = customer();
    await erased(home, customerId);
    await run();
    await sweep(new FakeJobs(clock));
    await guardRedaction(async () => undefined, { clock, scope: database.forGym })(gymId, customerId);
    const before = await state();
    await audit('members.erasure.customer_redaction_skipped', 'gym', gymId, { after: { stripeCustomerId: customerId, reason: 'linked' }, ago: 0 });
    await run();
    expect(await state()).toEqual(before);
  });
});

describe('billing email clears', () => {
  it('rebuilds a clear with its outcomes, retired method and resets, and only adds to one already there', async () => {
    const home = await factory('households', gymId), method = await factory('paymentMethods', gymId, { householdId: home.id });
    const erasure = uuidv7(), ran = uuidv7(), email = (name: string, id: string) =>
      audit(`members.erasure.billing_email_${name}`, 'household', home.id, { after: { erasure: id } });
    const clear = await email('queued', erasure);
    await email('no_match', erasure);
    await onMarker('billing_email_reset', clear, { erasure });
    await audit('billing.card.revoked', 'payment_method', method.id, { after: { reason: 'notice_email_erased', erasure } });
    // A card revoked for another reason, and a marker whose erasure is no ID.
    await audit('billing.card.revoked', 'payment_method', method.id);
    await email('queued', 'f'.repeat(36));
    // This clear's job ran in this release before the catch-up, so its row has an ID of its own.
    const other = await email('queued', ran);
    await database.forGym(gymId, tx => recordBillingEmailEvent(tx, gymId, { erasureId: ran, householdId: home.id }, 'members.erasure.billing_email_cleared', clock.now()));
    await onMarker('billing_email_reset', other, { erasure: ran });
    await run();
    const clears = (await state()).clears;
    expect(clears).toHaveLength(2);
    expect(clears.find(row => row.erasureId === erasure)).toMatchObject({ id: clear, householdId: home.id, clearedAt: null,
      noMatchAt: expect.any(Date), skippedAt: null, missingAt: null, abandonedAt: null, retiredAt: expect.any(Date), resets: 1 });
    expect(clears.find(row => row.erasureId === ran)).toMatchObject({ clearedAt: clock.now(), noMatchAt: null, resets: 1 });

    await email('cleared', erasure); await email('cleared', ran);
    await run();
    const after = (await state()).clears;
    expect(after.find(row => row.erasureId === erasure)).toMatchObject({ clearedAt: expect.any(Date), resets: 1 });
    expect(after.find(row => row.erasureId === ran)).toEqual(clears.find(row => row.erasureId === ran));
    await run();
    expect((await state()).clears).toEqual(after);
  });
});

describe('removed private lesson credits', () => {
  /** A member with a lot of private lesson credits and a staff removal from it. */
  async function removed(reason: string, gym = gymId) {
    const person = await factory('members', gym), sale = await factory('privateLessonPackSales', gym, { memberId: person.id });
    const lot = await factory('privateCreditEntries', gym, { memberId: person.id, lessonTypeId: sale.lessonTypeId, saleId: sale.id });
    const entry = await factory('privateCreditEntries', gym, { memberId: person.id, lessonTypeId: sale.lessonTypeId, lotId: lot.id,
      saleId: null, kind: 'remove', credits: -1, reason });
    return { memberId: person.id, lot, entry };
  }
  const named = (memberId: string, gym = gymId) => audit('member.anonymized', 'member', memberId, { gym });
  /** What a release without removal reasons leaves of an erasure: the member and its audit, the reasons as they were. */
  async function erasedWithoutBlanking(memberId: string, gym = gymId) {
    await database.forGym(gym, tx => tx.update(members).set({ anonymizedAt: clock.now() }).where(eq(members.id, memberId)));
    await named(memberId, gym);
  }
  /** Every entry with its row version, which any write changes. */
  const ledger = (gym = gymId) => database.forGym(gym, tx => tx.select({ ...getTableColumns(privateCreditEntries), version: sql<string>`xmin::text` })
    .from(privateCreditEntries).orderBy(asc(privateCreditEntries.id)));
  const entries = async (gym = gymId) => (await ledger(gym)).map(({ version: _, ...entry }) => entry);

  it.each([500, 1])('blanks the reasons of members erased without it, once, %i audit rows to a page', async pageSize => {
    const first = await removed('Private removal detail'), second = await removed('Another private detail');
    const current = await removed('A current member'), foreign = await removed('Another gym', otherGym);
    await erasedWithoutBlanking(first.memberId);
    await erasedWithoutBlanking(second.memberId);
    await erasedWithoutBlanking(foreign.memberId, otherGym);
    // Named by an audit, but not erased now.
    await named(current.memberId);
    const kept = await ledger(otherGym);

    await run(pageSize);
    expect(await entries()).toEqual([first.lot, { ...first.entry, reason: '' }, second.lot, { ...second.entry, reason: '' },
      current.lot, current.entry]);
    expect(await ledger(otherGym)).toEqual(kept);
    const after = await ledger();
    await run(pageSize);
    expect(await ledger()).toEqual(after);
  });
});

it.each([500, 1])('clears the languages and public request of members erased without it, once, %i audit rows to a page', async pageSize => {
  async function prospect(values: { erased: boolean; gym?: string }) {
    const gym = values.gym ?? gymId, person = await factory('members', gym, { language: 'pt-BR', anonymizedAt: values.erased ? clock.now() : null });
    await factory('leads', gym, { memberId: person.id, language: 'pt-BR' });
    await factory('publicRequests', gym, { memberId: person.id });
    await audit('member.anonymized', 'member', person.id, { gym });
    return person.id;
  }
  /** Each with its row version, which any write changes. */
  const rows = (gym = gymId) => database.forGym(gym, async tx => ({
    members: await tx.select({ id: members.id, language: members.language, version: sql<string>`xmin::text` }).from(members).orderBy(asc(members.id)),
    leads: await tx.select({ id: leads.memberId, language: leads.language, version: sql<string>`xmin::text` }).from(leads).orderBy(asc(leads.memberId)),
    requests: await tx.select({ id: publicRequests.memberId, version: sql<string>`xmin::text` }).from(publicRequests).orderBy(asc(publicRequests.memberId)),
  }));
  const first = await prospect({ erased: true }), second = await prospect({ erased: true });
  // Named by an audit, but not erased now; and an erased member of another gym.
  const current = await prospect({ erased: false });
  await prospect({ erased: true, gym: otherGym });
  const kept = await rows(otherGym);

  await run(pageSize);
  const after = await rows(), version = expect.any(String) as string;
  const languages = [{ id: first, language: null, version }, { id: second, language: null, version }, { id: current, language: 'pt-BR', version }];
  expect(after).toEqual({ members: languages, leads: languages, requests: [{ id: current, version }] });
  expect(await rows(otherGym)).toEqual(kept);
  await run(pageSize);
  expect(await rows()).toEqual(after);
});

it.each([500, 1])('clears the override reasons of members erased without it, once, %i audit rows to a page', async pageSize => {
  async function overridden(values: { erased: boolean; gym?: string }) {
    const gym = values.gym ?? gymId, person = await factory('members', gym, { anonymizedAt: values.erased ? clock.now() : null });
    const reason = { memberId: person.id, credentialOverrideReason: 'Renewal shown on paper' };
    const visit = await factory('attendances', gym, reason), promotion = await factory('memberRanks', gym, reason);
    await audit('member.anonymized', 'member', person.id, { gym });
    return { visit, promotion };
  }
  const rows = (gym = gymId) => database.forGym(gym, async tx => ({
    visits: await tx.select().from(attendances).orderBy(asc(attendances.id)), promotions: await tx.select().from(memberRanks).orderBy(asc(memberRanks.id)) }));
  // Two erased members, one named by an audit but not erased now, and an erased member of another gym.
  const first = await overridden({ erased: true }), second = await overridden({ erased: true }), current = await overridden({ erased: false });
  await overridden({ erased: true, gym: otherGym });
  const kept = await rows(otherGym);
  await run(pageSize, [erasedOverrideReasonsCatchup]);
  const after = await rows();
  expect(after.visits).toHaveLength(3);
  expect(after.visits).toEqual(expect.arrayContaining([{ ...first.visit, credentialOverrideReason: null }, { ...second.visit, credentialOverrideReason: null }, current.visit]));
  expect(after.promotions).toHaveLength(3);
  expect(after.promotions).toEqual(expect.arrayContaining([...[first, second].map(({ promotion }) =>
    ({ ...promotion, credentialOverrideReason: null, revision: promotion.revision + 1 })), current.promotion]));
  expect(await rows(otherGym)).toEqual(kept);
  // Reading the audits again writes nothing more.
  await run(pageSize, [erasedOverrideReasonsCatchup]);
  expect(await rows()).toEqual(after);
});

it('clears the languages and public request of a member an earlier run of the erasure step already passed, once', async () => {
  const person = await factory('members', gymId, { language: 'pt-BR', anonymizedAt: clock.now() });
  await factory('leads', gymId, { memberId: person.id, language: 'pt-BR' });
  await factory('publicRequests', gymId, { memberId: person.id });
  await audit('member.anonymized', 'member', person.id);
  const snapshot = () => database.forGym(gymId, async tx => ({
    member: await tx.select({ language: members.language, version: sql<string>`xmin::text` }).from(members).where(eq(members.id, person.id)),
    lead: await tx.select({ language: leads.language, version: sql<string>`xmin::text` }).from(leads).where(eq(leads.memberId, person.id)),
    requests: await tx.select({ id: publicRequests.id }).from(publicRequests).where(eq(publicRequests.memberId, person.id)),
  }));

  // The erasure step alone, as a release that ran it before the languages were cleared: its mark moves past the row.
  await run(500, [erasureCatchup]);
  const marks = await database.forGym(gymId, tx => tx.select({ step: auditCatchupMarks.step, id: auditCatchupMarks.readId }).from(auditCatchupMarks));
  expect(marks).toEqual([{ step: 'erasure', id: expect.any(String) as string }]);
  expect((await snapshot()).requests).toHaveLength(1);
  expect((await snapshot()).member[0]!.language).toBe('pt-BR');

  const both = createAuditCatchup({ steps: () => [erasureCatchup, erasedMemberLanguagesCatchup], scope: database.forGym });
  await both.run(gymId);
  const after = await snapshot();
  expect(after).toEqual({ member: [{ language: null, version: expect.any(String) }], lead: [{ language: null, version: expect.any(String) }], requests: [] });
  expect((await database.forGym(gymId, tx => tx.select({ step: auditCatchupMarks.step }).from(auditCatchupMarks))).map(mark => mark.step).sort())
    .toEqual(['erased_member_languages', 'erasure']);
  // Both marks moved back a day, so the second run reads the row again.
  await run();
  expect(await snapshot()).toEqual(after);
});

it('skips a customer a household links, and queues its erasure once none does', async () => {
  const customerId = customer(), home = await factory('households', gymId, { stripeCustomerId: customerId });
  await erased(uuidv7(), customerId);
  await run();
  expect(await sweep(new FakeJobs(clock))).toBe(0);
  await database.forGym(gymId, tx => tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, home.id)));
  expect(await sweep(new FakeJobs(clock))).toBe(1);
});
