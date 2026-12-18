// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Fail and inspect the sweep's durable redaction job to prove its recovery.
import { auditEvents, erasureCustomerRedactions, erasureRedactionJobs, households, jobs as jobRows, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { healthTileSchema } from '@plaingym/shared/contracts';
import { createStatusProviders } from '../health/status.providers.js';
import { createMembersService } from './members.js';
import { createErasureJobs, redactCustomerJob } from './members.routes.js';
import { billingEmailMaxResets, billingEmailResetDelayMs, customerRedactedAction, givenUpRetryDelayMs, guardRedaction, queueEarlierRedactions, redactEarlierJob, redactionQueuedAction } from './erasure-redaction.js';
import { customerRedactionAbandonedAction, customerRedactionResetAction, customerRedactionRetriedAction, customerRedactionSkippedAction, customerRedactionsToRetry, recordCustomerRedacted } from './erasure-redaction.query.js';
import { FakePayments } from '../../infra/payments/index.js';
import { FakeJobs, PostgresJobs } from '../../infra/jobs/index.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-11-03T12:00:00Z');
const gymA = uuidv7(), gymB = uuidv7(), secret = new Uint8Array(32).fill(7);
const service = createMembersService({ scope: database.forGym, clock, pinSecret: async () => secret });
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

/** An erased household, as `eraseMember` leaves it: the audit keeps the cleared customer ID. */
async function erased(gymId: string, customerId: string | null) {
  const home = await factory('households', gymId), person = await factory('members', gymId, { householdId: home.id });
  if (customerId) await database.forGym(gymId, tx => tx.update(households).set({ stripeCustomerId: customerId }).where(eq(households.id, home.id)));
  await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  return home;
}
const customer = (tag: string) => `cus_${tag}_${uuidv7().replaceAll('-', '')}`;
const queue = (gymId: string, jobs: FakeJobs) => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym });

describe('redaction of customers erased earlier', () => {
  it('queues each erased customer of the gym once, never another gym’s, and a rerun queues nothing new', async () => {
    const [one, two, other] = [customer('one'), customer('two'), customer('other')];
    await erased(gymA, one); await erased(gymA, two); await erased(gymA, null); await erased(gymB, other);
    const jobs = new FakeJobs(clock);
    expect(await queue(gymA, jobs)).toBe(2);
    expect(jobs.jobs.map(job => ({ name: job.name, payload: job.payload, gymId: job.options.gymId, key: job.options.idempotencyKey })))
      .toEqual(expect.arrayContaining([one, two].map(customerId => ({ name: redactCustomerJob,
        payload: { customerId, erasure: expect.stringMatching(/^[0-9a-f-]{36}$/), marker: expect.stringMatching(/^[0-9a-f-]{36}$/) }, gymId: gymA,
        key: expect.stringMatching(/^redact-earlier:[0-9a-f-]{36}$/) }))));
    expect(jobs.jobs).toHaveLength(2);
    // The payload names the erasure the key does.
    for (const job of jobs.jobs) expect(job.options.idempotencyKey).toBe(`redact-earlier:${(job.payload as { erasure: string }).erasure}`);
    // Each queued customer is marked on its household's audit trail, so the check survives the queue pruning its finished jobs.
    const markers = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)));
    expect(markers.map(marker => (marker.after as { stripeCustomerId: string }).stripeCustomerId).sort()).toEqual([one, two].sort());
    expect(markers.every(marker => marker.actorKind === 'system' && marker.targetType === 'household')).toBe(true);
    // Each marker and job key names its erasure (the household.anonymized audit), not the customer alone.
    const erasures = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'household.anonymized')));
    expect(markers.map(marker => (marker.after as { erasure: string }).erasure).sort())
      .toEqual(erasures.filter(row => [one, two].includes((row.before as { stripeCustomerId?: string } | null)?.stripeCustomerId ?? '')).map(row => row.id).sort());
    expect(jobs.jobs.map(job => job.options.idempotencyKey).sort()).toEqual(markers.map(marker => 'redact-earlier:' + (marker.after as { erasure: string }).erasure).sort());
    // Each payload names the marker committed with its job.
    expect(jobs.jobs.map(job => (job.payload as { marker: string }).marker).sort()).toEqual(markers.map(marker => marker.id).sort());
    expect(await queue(gymA, jobs)).toBe(0);
    const pruned = new FakeJobs(clock);
    expect(await queue(gymA, pruned)).toBe(0);
    expect(pruned.jobs).toEqual([]);
    // A household erased afterwards is picked up by the next check, on top of the two already queued.
    const later = customer('later');
    await erased(gymA, later);
    expect(await queue(gymA, jobs)).toBe(1);
    expect(jobs.jobs.map(job => (job.payload as { customerId: string }).customerId)).toContain(later);
    // The other gym's customer was never read for gym A, and is queued only for gym B.
    expect(jobs.jobs.map(job => (job.payload as { customerId: string }).customerId)).not.toContain(other);
    const jobsB = new FakeJobs(clock);
    expect(await queue(gymB, jobsB)).toBe(1);
    expect(jobsB.jobs.map(job => ({ payload: job.payload, gymId: job.options.gymId }))).toEqual([{ payload: { customerId: other, erasure: expect.any(String), marker: expect.any(String) }, gymId: gymB }]);
    const marked = await database.forGym(gymB, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, redactionQueuedAction))));
    expect(marked.map(marker => (marker.after as { stripeCustomerId: string }).stripeCustomerId)).toEqual([other]);
  });
  it('is a daily job that queues the customers and whose redactions clear what the first release left at the provider', async () => {
    const leftover = customer('leftover');
    await erased(gymA, leftover);
    const payments = new FakePayments(gymA, clock), jobs = new FakeJobs(clock);
    // Erased by an earlier release: renamed and emptied, but still holding a phone, an individual name, custom fields and a tax ID.
    payments.seedCustomer({ id: leftover, email: 'payer@example.invalid', phone: '+15555550100', individualName: 'Pat Payer',
      customFields: [{ name: 'Member', value: 'Pat' }], taxIds: ['DE123456789'] });
    const registrations = createErasureJobs({ redactCustomer: (_gymId, id) => payments.redactCustomer(id), jobs, scope: database.forGym });
    const check = registrations.find(registration => registration.id === redactEarlierJob)!;
    expect(check.cron).toMatch(/^\S+ \S+ \S+ \S+ \S+$/);
    await check.handler({}, { jobId: 'check', gymId: gymA, timezone: 'UTC', attempt: 1, clock });
    const queued = jobs.jobs.filter(job => (job.payload as { customerId: string }).customerId === leftover);
    expect(queued).toHaveLength(1);
    const redact = registrations.find(registration => registration.id === redactCustomerJob)!;
    for (let run = 1; run <= 2; run++) await redact.handler(queued[0]!.payload, { jobId: 'redact', gymId: gymA, timezone: 'UTC', attempt: run, clock });
    expect(payments.customer(leftover)).toEqual({ name: 'Erased member', email: null, phone: null, address: null, shipping: null, description: null,
      individualName: null, businessName: null, customFields: null, taxIds: [] });
    // A check that runs again queues nothing, and one without a queue says so instead of passing silently.
    const before = jobs.jobs.length;
    await check.handler({}, { jobId: 'check', gymId: gymA, timezone: 'UTC', attempt: 2, clock });
    expect(jobs.jobs).toHaveLength(before);
    await expect(createErasureJobs({ redactCustomer: async () => undefined }).find(registration => registration.id === redactEarlierJob)!
      .handler({}, { jobId: 'check', gymId: gymA, timezone: 'UTC', attempt: 1, clock })).rejects.toThrow('not configured');
  });
  it('leaves a customer a household of the gym links today, and continues past the batch size on the next run', async () => {
    const reused = customer('reused'), [a, b, c] = [customer('a'), customer('b'), customer('c')];
    await erased(gymB, reused); await erased(gymB, a); await erased(gymB, b); await erased(gymB, c);
    // The gym has since linked the erased customer to another household (a restored or re-imported customer).
    const live = await factory('households', gymB);
    await database.forGym(gymB, tx => tx.update(households).set({ stripeCustomerId: reused }).where(eq(households.id, live.id)));
    const jobs = new FakeJobs(clock), pendingFor = (id: string) => jobs.jobs.filter(job => (job.payload as { customerId: string }).customerId === id);
    const done = jobs.jobs.length;
    expect(await queueEarlierRedactions({ gymId: gymB, timezone: 'UTC', jobs, clock, scope: database.forGym, batch: 2 })).toBe(2);
    expect(await queueEarlierRedactions({ gymId: gymB, timezone: 'UTC', jobs, clock, scope: database.forGym, batch: 2 })).toBe(1);
    expect(await queueEarlierRedactions({ gymId: gymB, timezone: 'UTC', jobs, clock, scope: database.forGym, batch: 2 })).toBe(0);
    expect([a, b, c].map(id => pendingFor(id).length)).toEqual([1, 1, 1]);
    expect(pendingFor(reused)).toEqual([]);
    expect(jobs.jobs.length).toBeGreaterThan(done);
    // Once the household lets the customer go, the next run queues it.
    await database.forGym(gymB, tx => tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, live.id)));
    expect(await queue(gymB, jobs)).toBe(1);
    expect(pendingFor(reused)).toHaveLength(1);
  });
  it('queues a customer erased, reused for another household and erased again, for its second erasure', async () => {
    const reused = customer('again');
    await erased(gymA, reused);
    const jobs = new FakeJobs(clock), pendingFor = () => jobs.jobs.filter(job => (job.payload as { customerId: string }).customerId === reused);
    await queue(gymA, jobs);
    expect(pendingFor()).toHaveLength(1);
    // Re-imported for another household, which is erased in turn.
    await erased(gymA, reused);
    // The first erasure's job finished without redacting (the fake's `jobs` is a copy, so it runs through the fake's worker).
    jobs.handle(redactCustomerJob, async () => undefined);
    expect(await jobs.runNext()).toBe(true);
    expect(pendingFor().map(job => job.status)).toEqual(['completed']);
    await queue(gymA, jobs);
    expect(pendingFor()).toHaveLength(2);
    expect(new Set(pendingFor().map(job => job.options.idempotencyKey)).size).toBe(2);
    expect(await queue(gymA, jobs)).toBe(0);
  });
  it('gives each erasure its own customer job even while the first finished job remains', async () => {
    const reused = customer('ownjob'), later = new TestClock(clock.now()), jobs = new FakeJobs(later);
    for (let index = 0; index < 2; index++) {
      const home = await factory('households', gymA, { stripeCustomerId: reused });
      const person = await factory('members', gymA, { householdId: home.id });
      await service.eraseMember({ gymId: gymA, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
      if (index === 0) {
        // `jobs.jobs` is a copy, so the first job finishes through the fake's worker, once its minute's delay has passed.
        later.advance(60_000);
        jobs.handle(redactCustomerJob, async () => undefined);
        expect(await jobs.runNext()).toBe(true);
      }
    }
    const redactions = jobs.jobs.filter(job => job.name === redactCustomerJob);
    expect(redactions.map(job => job.status)).toEqual(['completed', 'queued']);
    const audits = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'household.anonymized')));
    const ids = audits.filter(row => (row.before as { stripeCustomerId?: string } | null)?.stripeCustomerId === reused).map(row => row.id);
    expect(redactions.map(job => job.options.idempotencyKey).sort()).toEqual(ids.map(id => 'redact:' + id).sort());
  });
  it('logs a link made during the provider call without recording personal data', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const customerId = customer('gap'), home = await factory('households', gymId), lines: string[] = [];
    const previous = setLogSink(line => lines.push(line));
    try {
      await guardRedaction(async () => {
        await database.forGym(gymId, tx => tx.update(households).set({ stripeCustomerId: customerId }).where(eq(households.id, home.id)));
      }, { clock, scope: database.forGym })(gymId, customerId);
    } finally { setLogSink(previous); }
    expect(lines.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ level: 'error', event: 'members.erasure.redaction_relinked', gymId, householdId: home.id }));
    expect(lines.join('')).not.toContain(customerId);
  });
  it('reads a marker from before markers named the erasure as covering only the erasures before it', async () => {
    const legacy = customer('legacy');
    const home = await erased(gymA, legacy);
    clock.advance(1000);
    // An erasure such a marker covers needs no redaction row: the upgrade's backfill leaves none for it
    // (`erasure-redactions-upgrade.test.ts`), as here.
    await database.forGym(gymA, async tx => {
      await tx.insert(auditEvents).values({ gymId: gymA, actorKind: 'system', action: redactionQueuedAction,
        targetType: 'household', targetId: home.id, after: { stripeCustomerId: legacy }, occurredAt: clock.now() });
      await tx.delete(erasureCustomerRedactions).where(eq(erasureCustomerRedactions.householdId, home.id));
    });
    const jobs = new FakeJobs(clock), pendingFor = () => jobs.jobs.filter(job => (job.payload as { customerId: string }).customerId === legacy);
    await queue(gymA, jobs);
    expect(pendingFor()).toHaveLength(0);
    clock.advance(1000);
    await erased(gymA, legacy);
    await queue(gymA, jobs);
    expect(pendingFor()).toHaveLength(1);
  });
  it('skips the redaction of a customer the gym linked after it was queued, and needs no check run for one it redacted', async () => {
    const relinked = customer('relinked'), redacted = customer('redacted');
    await erased(gymB, relinked); await erased(gymB, redacted);
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const guarded = guardRedaction(redact, { clock, scope: database.forGym });
    const registrations = createErasureJobs({ redactCustomer: guarded, scope: database.forGym });
    const handler = registrations.find(registration => registration.id === redactCustomerJob)!.handler;
    const context = { jobId: 'redact', gymId: gymB, timezone: 'UTC', attempt: 1, clock };
    // Linked to a household between the queue and a retried run: never renamed or cleared at the provider.
    const live = await factory('households', gymB);
    await database.forGym(gymB, tx => tx.update(households).set({ stripeCustomerId: relinked }).where(eq(households.id, live.id)));
    await handler({ customerId: relinked }, context);
    expect(redact).not.toHaveBeenCalled();
    // Another gym linking the same ID changes nothing for this gym.
    await guardRedaction(redact, { clock, scope: database.forGym })(gymA, relinked);
    expect(redact).toHaveBeenCalledWith(gymA, relinked);
    redact.mockClear();
    await handler({ customerId: redacted }, context);
    expect(redact).toHaveBeenCalledWith(gymB, redacted);
    expect((await database.forGym(gymB, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerRedactedAction))))
      .map(row => row.after)).toEqual([{ stripeCustomerId: redacted }]);
    // The redacted erasure needs no queued redaction; the relinked one stays out while the household holds it.
    const jobs = new FakeJobs(clock);
    await queue(gymB, jobs);
    expect(jobs.jobs.map(job => (job.payload as { customerId: string }).customerId)).not.toContain(redacted);
    expect(jobs.jobs.map(job => (job.payload as { customerId: string }).customerId)).not.toContain(relinked);
  });
  it('ignores audits whose recorded customer ID is not a Stripe customer ID', async () => {
    const home = await erased(gymA, null);
    await database.forGym(gymA, tx => tx.insert(auditEvents).values({ gymId: gymA, actorKind: 'system', action: 'household.anonymized', targetType: 'household',
      targetId: home.id, before: { stripeCustomerId: '../cus_x' }, occurredAt: clock.now() }));
    const jobs = new FakeJobs(clock), before = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)));
    await queue(gymA, jobs);
    expect(jobs.jobs.every(job => /^cus_[A-Za-z0-9_]+$/.test((job.payload as { customerId: string }).customerId))).toBe(true);
    // Every marker written is for a job queued; the malformed ID got neither.
    expect((await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)))).length - before.length).toBe(jobs.jobs.length);
  });
});

describe('recovery of exhausted customer redactions', () => {
  async function queued() {
    const gymId = uuidv7(), otherGym = uuidv7(), customerId = customer('exhausted');
    await factory('gyms', gymId); await factory('gyms', otherGym);
    const home = await erased(gymId, customerId);
    const recoveryClock = new TestClock(clock.now()), jobs = new PostgresJobs({ database, clock: recoveryClock });
    const sweep = (gym = gymId) => queueEarlierRedactions({ gymId: gym, timezone: 'UTC', jobs, clock: recoveryClock, scope: database.forGym });
    expect(await sweep()).toBe(1);
    const [marker] = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)));
    // The gym's one queue row: the sweep's `redact-earlier:<erasure>` job (the queue stores its key hashed).
    const [job, ...others] = await database.forGym(gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob)));
    expect(others).toEqual([]);
    const fail = () => database.forGym(gymId, tx => tx.update(jobRows).set({ status: 'failed', attempts: 12, runAt: recoveryClock.now() })
      .where(eq(jobRows.id, job!.id)));
    const row = async () => (await database.forGym(gymId, tx => tx.select().from(jobRows).where(eq(jobRows.id, job!.id))))[0]!;
    const audits = (action: string) => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
    return { gymId, otherGym, customerId, home, marker: marker!, recoveryClock, sweep, fail, row, audits };
  }

  it('resets an exhausted job after each backoff, at most four times, then abandons it with identifiers only', async () => {
    const f = await queued();
    for (let reset = 0; reset < billingEmailMaxResets; reset++) {
      await f.fail();
      f.recoveryClock.advance(billingEmailResetDelayMs * 2 ** reset - 1);
      expect(await f.sweep()).toBe(0);
      expect(await f.row()).toMatchObject({ status: 'failed' });
      // Another gym's sweep resets nothing of this gym's.
      f.recoveryClock.advance(1);
      expect(await f.sweep(f.otherGym)).toBe(0);
      expect(await f.row()).toMatchObject({ status: 'failed' });
      expect(await f.sweep()).toBe(1);
      expect(await f.row()).toMatchObject({ status: 'pending', attempts: 0, runAt: f.recoveryClock.now() });
    }
    const resets = await f.audits(customerRedactionResetAction);
    expect(resets).toHaveLength(billingEmailMaxResets);
    expect(resets.every(event => event.targetType === 'audit_event' && event.targetId === f.marker.id)).toBe(true);
    expect(resets.map(event => (event.after as { delayMs: number }).delayMs)).toEqual([1, 2, 4, 8].map(days => days * billingEmailResetDelayMs));
    expect(JSON.stringify(resets.map(event => event.after))).not.toContain(f.customerId);
    await f.fail();
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { expect(await f.sweep()).toBe(0); } finally { setLogSink(previous); }
    const abandoned = await f.audits(customerRedactionAbandonedAction);
    expect(abandoned).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: f.marker.id,
      after: { erasure: (f.marker.after as { erasure: string }).erasure, jobId: (await f.row()).id } })]);
    expect(lines.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ level: 'error',
      event: 'members.erasure.customer_redaction_abandoned', gymId: f.gymId, householdId: f.home.id,
      erasureId: (f.marker.after as { erasure: string }).erasure, jobId: (await f.row()).id }));
    expect(lines.join('')).not.toContain(f.customerId);
    // An abandoned marker is never selected again.
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).not.toContain(f.marker.id);
    f.recoveryClock.advance(givenUpRetryDelayMs - 1);
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(customerRedactionAbandonedAction)).toHaveLength(1);
    expect(await f.audits(customerRedactionResetAction)).toHaveLength(billingEmailMaxResets);
  });
  /** The fixture's job given up: out of attempts with every reset used. */
  async function givenUp() {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    await f.fail();
    await database.forGym(f.gymId, tx => tx.update(erasureRedactionJobs).set({ resets: billingEmailMaxResets }).where(eq(erasureRedactionJobs.id, f.marker.id)));
    f.recoveryClock.advance(100 * billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(customerRedactionAbandonedAction)).toHaveLength(1);
    const tile = async (gymId = f.gymId) => healthTileSchema.parse(await createStatusProviders({ env: {}, scope: database.forGym })
      .find(provider => provider.id === 'customer_redactions')!.read({ gymId, roles: ['owner'], clock: f.recoveryClock }));
    return { ...f, erasure, tile };
  }
  it('shows a given-up redaction on Health, queues it again a week later, and clears once the customer is redacted', async () => {
    const f = await givenUp();
    expect(await f.tile()).toMatchObject({ status: 'error', details: { abandoned: 1 }, message: expect.stringContaining(f.customerId) });
    expect((await f.tile()).message).toContain('delete the customer in Stripe');
    // Another gym's Health shows nothing of it.
    expect(await f.tile(f.otherGym)).toMatchObject({ status: 'healthy', details: { abandoned: 0 } });
    f.recoveryClock.advance(givenUpRetryDelayMs - 1);
    expect(await f.sweep()).toBe(0);
    f.recoveryClock.advance(1);
    expect(await f.sweep(f.otherGym)).toBe(0);
    expect(await f.sweep()).toBe(1);
    const [retry, ...others] = await f.audits(customerRedactionRetriedAction);
    expect(others).toEqual([]);
    expect(retry).toMatchObject({ actorKind: 'system', targetType: 'audit_event', targetId: f.marker.id, after: { erasure: f.erasure } });
    const again = (await f.audits(redactionQueuedAction)).find(marker => marker.id !== f.marker.id)!;
    expect(again.after).toEqual({ stripeCustomerId: f.customerId, erasure: f.erasure, key: `redact-earlier:${f.erasure}:${retry!.id}` });
    // It stays on Health while the new job waits, and no later sweep queues another beside it.
    expect(await f.sweep()).toBe(0);
    expect(await f.tile()).toMatchObject({ status: 'error', details: { abandoned: 1 } });
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    await handler({ customerId: f.customerId, erasure: f.erasure, marker: again.id }, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
    expect(redact).toHaveBeenCalledWith(f.gymId, f.customerId);
    expect(await f.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0 } });
    f.recoveryClock.advance(givenUpRetryDelayMs);
    await f.sweep();
    expect(await f.audits(customerRedactionRetriedAction)).toHaveLength(1);
  });
  it('leaves a given-up customer a household links again off Health, and never queues it while linked', async () => {
    const f = await givenUp(), live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    await link(f.customerId);
    expect(await f.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0 } });
    f.recoveryClock.advance(givenUpRetryDelayMs);
    expect(await f.sweep()).toBe(0);
    await link(null);
    expect(await f.tile()).toMatchObject({ status: 'error', details: { abandoned: 1 } });
    expect(await f.sweep()).toBe(1);
  });
  it('never resets a marker whose customer was redacted after it', async () => {
    const f = await queued();
    await f.fail();
    await database.forGym(f.gymId, async tx => {
      await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: customerRedactedAction, targetType: 'gym',
        targetId: f.gymId, after: { stripeCustomerId: f.customerId }, occurredAt: f.recoveryClock.now() });
      await recordCustomerRedacted(tx, f.gymId, f.customerId, f.recoveryClock.now());
    });
    f.recoveryClock.advance(100 * billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    expect(await f.audits(customerRedactionAbandonedAction)).toEqual([]);
  });
  it('settles a marker whose job skipped its customer as linked, and never redacts that customer', async () => {
    const f = await queued();
    const live = await factory('households', f.gymId);
    await database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: f.customerId }).where(eq(households.id, live.id)));
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    // The sweep's job runs and finishes without a redaction. Its payload names the erasure its key does, and its marker.
    const { id: jobId, payload: stored } = await f.row(), erasure = (f.marker.after as { erasure: string }).erasure;
    const payload = (stored as { value: unknown }).value;
    expect(payload).toEqual({ customerId: f.customerId, erasure, marker: f.marker.id });
    await handler(payload, { jobId, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, jobId)));
    expect(redact).not.toHaveBeenCalled();
    // The skip settles the job's own marker, with identifiers only.
    const skipped = await f.audits(customerRedactionSkippedAction);
    expect(skipped).toEqual([expect.objectContaining({ actorKind: 'system', targetType: 'audit_event', targetId: f.marker.id,
      after: { erasure, reason: 'linked' } })]);
    expect(await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).toEqual([]);
    // Even if the job failed after all, the next sweeps leave the settled marker alone.
    await f.fail();
    f.recoveryClock.advance(100 * billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    expect(await f.audits(customerRedactionSkippedAction)).toHaveLength(1);
  });
  it('leaves an exhausted marker beside the erasure it queues again after another job\'s linked skip, once the household lets go of the customer', async () => {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    await f.fail();
    // The customer is reused for another household and erased again: the sweep queues that erasure with its own marker.
    await erased(f.gymId, f.customerId);
    expect(await f.sweep()).toBe(1);
    const markers = await f.audits(redactionQueuedAction), second = markers.find(marker => marker.id !== f.marker.id)!;
    const exhausted = (await f.row()).id;
    const [other, ...more] = (await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob))))
      .filter(row => row.id !== exhausted);
    expect(more).toEqual([]);
    // The queue stores the payload in an envelope; the worker hands the handler its value.
    const payload = (other!.payload as { value: unknown }).value;
    expect(payload).toEqual({ customerId: f.customerId, erasure: (second.after as { erasure: string }).erasure, marker: second.id });
    // A third household links the customer while that job runs: it skips, and settles only its own marker.
    const live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    await link(f.customerId);
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    await handler(payload, { jobId: other!.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, other!.id)));
    expect(redact).not.toHaveBeenCalled();
    expect(await f.audits(customerRedactionSkippedAction)).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: second.id,
      after: { erasure: (second.after as { erasure: string }).erasure, reason: 'linked' } })]);
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).toEqual([f.marker.id]);
    // The household lets go of the customer without an erasure; the next sweep queues the second erasure again and
    // leaves the exhausted marker while that job waits; once it has finished, a sweep resets the marker.
    await link(null);
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(1);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    expect((await f.audits(redactionQueuedAction)).map(marker => (marker.after as { erasure: string }).erasure).sort())
      .toEqual([erasure, (second.after as { erasure: string }).erasure, (second.after as { erasure: string }).erasure].sort());
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' })
      .where(and(eq(jobRows.name, redactCustomerJob), eq(jobRows.status, 'pending'))));
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(1);
    expect(await f.row()).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await f.audits(customerRedactionResetAction)).toEqual([expect.objectContaining({ targetId: f.marker.id, after: expect.objectContaining({ erasure }) })]);
  });
  it('queues a lone marker\'s erasure again after its own job\'s linked skip once the household lets go of the customer', async () => {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    const live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    await link(f.customerId);
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    const runJob = async (id: string) => {
      const [stored] = await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.id, id)));
      await handler((stored!.payload as { value: unknown }).value, { jobId: id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
      await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, id)));
    };
    // The sweep's job skips the linked customer and settles its marker: while the household links it, no sweep queues it.
    await runJob((await f.row()).id);
    expect(redact).not.toHaveBeenCalled();
    const [skip] = await f.audits(customerRedactionSkippedAction);
    expect(skip).toMatchObject({ targetType: 'audit_event', targetId: f.marker.id, after: { erasure, reason: 'linked' } });
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    expect(await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).toEqual([]);
    // The household lets go of the customer without an erasure: the skip releases the marker's erasure, and the first job
    // keeps its key, so the sweep queues the erasure again under a key of its own, named in a new marker. The skip still
    // settles the first marker for the reset sweep.
    await link(null);
    expect(await f.sweep()).toBe(1);
    const key = `redact-earlier:${erasure}:${skip!.id}`;
    const again = (await f.audits(redactionQueuedAction)).find(marker => marker.id !== f.marker.id)!;
    expect(again.after).toEqual({ stripeCustomerId: f.customerId, erasure, key });
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => ({ id: row.id, key: row.key })))
      .toEqual([{ id: again.id, key }]);
    expect(await f.sweep()).toBe(0);
    const [next, ...more] = (await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob))))
      .filter(row => row.status === 'pending');
    expect(more).toEqual([]);
    expect((next!.payload as { value: unknown }).value).toEqual({ customerId: f.customerId, erasure, marker: again.id });
    // Its job redacts the customer, and no later sweep queues the erasure again.
    await runJob(next!.id);
    expect(redact).toHaveBeenCalledWith(f.gymId, f.customerId);
    expect(await f.audits(customerRedactedAction)).toEqual([expect.objectContaining({ after: { stripeCustomerId: f.customerId } })]);
    expect(await f.sweep()).toBe(0);
    expect(await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).toEqual([]);
  });
  it('queues an erasure again only once a linked skip of its newest marker\'s job stops holding', async () => {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    const live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    const handler = createErasureJobs({ redactCustomer: guardRedaction(async () => undefined, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    const skipAgain = async () => {
      await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(and(eq(jobRows.name, redactCustomerJob), eq(jobRows.status, 'pending'))));
      await link(f.customerId);
      await handler({ customerId: f.customerId, erasure }, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
      await link(null);
    };
    // Two rounds of a linked skip and a release: each queues the erasure once more, and each skip settles the newest marker.
    await skipAgain();
    expect(await f.sweep()).toBe(1);
    await skipAgain();
    const markers = await f.audits(redactionQueuedAction), skips = await f.audits(customerRedactionSkippedAction);
    expect(skips.map(skip => skip.targetId)).toEqual(expect.arrayContaining(markers.map(marker => marker.id)));
    expect(await f.sweep()).toBe(1);
    const keys = (await f.audits(redactionQueuedAction)).map(marker => (marker.after as { key?: string }).key ?? null);
    expect(new Set(keys).size).toBe(3);
    expect(await f.sweep()).toBe(0);
  });
  it('settles every earlier marker on a linked skip by a redaction with no marker, then queues the erasure again and leaves the exhausted job', async () => {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    await f.fail();
    const live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    await link(f.customerId);
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    // The erasure's own job (or one the sweep queued before its payload named the erasure) carries the customer only.
    await handler({ customerId: f.customerId }, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
    expect(await f.audits(customerRedactionSkippedAction)).toEqual([expect.objectContaining({ targetType: 'gym', targetId: f.gymId,
      after: { stripeCustomerId: f.customerId, reason: 'linked' } })]);
    expect(await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).toEqual([]);
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    // The household lets go of the customer without an erasure. The gym-wide skip came after the marker, so it releases
    // the marker's erasure, which is queued again under the skip's ID; it still settles the marker for the reset sweep,
    // so the exhausted job is left and one job redacts the customer.
    await link(null);
    const [skip] = await f.audits(customerRedactionSkippedAction);
    expect(await f.sweep()).toBe(1);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    const key = `redact-earlier:${erasure}:${skip!.id}`;
    expect((await f.audits(redactionQueuedAction)).map(marker => (marker.after as { key?: string }).key ?? '').sort())
      .toEqual(['', key]);
    const again = (await f.audits(redactionQueuedAction)).find(marker => marker.id !== f.marker.id)!;
    const [next, ...more] = (await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob))))
      .filter(row => row.status === 'pending');
    expect(more).toEqual([]);
    expect((next!.payload as { value: unknown }).value).toEqual({ customerId: f.customerId, erasure, marker: again.id });
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).toEqual([again.id]);
    // A second sweep queues and resets nothing: the new marker handles the erasure.
    expect(await f.sweep()).toBe(0);
    // Once the new job runs out of attempts, the sweep resets it, not the first one.
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'failed', attempts: 12, runAt: f.recoveryClock.now() })
      .where(eq(jobRows.id, next!.id)));
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(1);
    const [reset] = await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.id, next!.id)));
    expect(reset).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: again.id })]);
  });
  /** The sweep's first marker and job, a household that can link its customer, and a guarded redaction job handler. */
  async function linkable() {
    const f = await queued(), erasure = (f.marker.after as { erasure: string }).erasure;
    const live = await factory('households', f.gymId);
    const link = (value: string | null) => database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    const handler = createErasureJobs({ redactCustomer: guardRedaction(redact, { clock: f.recoveryClock, scope: database.forGym }), scope: database.forGym })
      .find(registration => registration.id === redactCustomerJob)!.handler;
    const run = (payload: unknown, jobId: string = uuidv7()) => handler(payload, { jobId, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.recoveryClock });
    const finish = (jobId: string) => database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, jobId)));
    return { ...f, erasure, link, redact, run, finish };
  }
  it('queues an erasure again after a job queued without its erasure skipped on the gym, once the household lets go', async () => {
    const f = await linkable();
    await f.link(f.customerId);
    // A job queued before payloads named the erasure carries the customer only: its linked skip is on the gym.
    const { id: jobId } = await f.row();
    await f.run({ customerId: f.customerId }, jobId);
    await f.finish(jobId);
    const [skip, ...others] = await f.audits(customerRedactionSkippedAction);
    expect(others).toEqual([]);
    expect(skip).toMatchObject({ targetType: 'gym', targetId: f.gymId, after: { stripeCustomerId: f.customerId, reason: 'linked' } });
    await f.link(null);
    expect(await f.sweep()).toBe(1);
    const key = `redact-earlier:${f.erasure}:${skip!.id}`;
    const again = (await f.audits(redactionQueuedAction)).find(marker => marker.id !== f.marker.id)!;
    expect(again.after).toEqual({ stripeCustomerId: f.customerId, erasure: f.erasure, key });
    // A second sweep queues nothing more: the new marker handles the erasure.
    expect(await f.sweep()).toBe(0);
    const pending = (await database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob))))
      .filter(row => row.status === 'pending');
    expect(pending).toHaveLength(1);
    expect((pending[0]!.payload as { value: unknown }).value).toEqual({ customerId: f.customerId, erasure: f.erasure, marker: again.id });
    expect(await f.audits(redactionQueuedAction)).toHaveLength(2);
    await f.run((pending[0]!.payload as { value: unknown }).value, pending[0]!.id);
    expect(f.redact).toHaveBeenCalledTimes(1);
    expect(f.redact).toHaveBeenCalledWith(f.gymId, f.customerId);
  });
  it('queues nothing after a gym-wide linked skip while the household still links the customer', async () => {
    const f = await linkable();
    await f.link(f.customerId);
    const { id: jobId } = await f.row();
    await f.run({ customerId: f.customerId }, jobId);
    await f.finish(jobId);
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(1);
    expect(f.redact).not.toHaveBeenCalled();
  });
  /** Two markers for one erasure: the first job's linked skip, an unlink, and the sweep queuing the erasure again. */
  async function twoMarkers() {
    const f = await linkable();
    await f.link(f.customerId);
    await f.run({ customerId: f.customerId, erasure: f.erasure, marker: f.marker.id });
    await f.finish((await f.row()).id);
    await f.link(null);
    expect(await f.sweep()).toBe(1);
    const newer = (await f.audits(redactionQueuedAction)).find(marker => marker.id !== f.marker.id)!;
    const before = (await f.audits(customerRedactionSkippedAction)).map(skip => skip.id);
    await f.link(f.customerId);
    const added = async () => (await f.audits(customerRedactionSkippedAction)).filter(skip => !before.includes(skip.id));
    return { ...f, newer, added };
  }
  it('settles the marker a job names, not the erasure\'s newer one', async () => {
    const f = await twoMarkers();
    await f.run({ customerId: f.customerId, erasure: f.erasure, marker: f.marker.id });
    expect(f.redact).not.toHaveBeenCalled();
    expect(await f.added()).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: f.marker.id, after: { erasure: f.erasure, reason: 'linked' } })]);
    // The newer marker has no skip of its own, so it is still open to a reset.
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).toContain(f.newer.id);
  });
  it('settles the erasure\'s newest marker for a job that names no marker', async () => {
    const f = await twoMarkers();
    await f.run({ customerId: f.customerId, erasure: f.erasure });
    expect(await f.added()).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: f.newer.id, after: { erasure: f.erasure, reason: 'linked' } })]);
  });
  it('resets nothing beside the erasure it queues again after an older job\'s linked skip on the newest marker', async () => {
    const f = await twoMarkers();
    // The first marker's queue row, finished as its job's skip leaves it.
    await f.finish((await f.row()).id);
    // A job queued before payloads named their marker skips on the erasure's newest marker.
    await f.run({ customerId: f.customerId, erasure: f.erasure });
    const [skip, ...others] = await f.added();
    expect(others).toEqual([]);
    expect(skip).toMatchObject({ targetType: 'audit_event', targetId: f.newer.id, after: { erasure: f.erasure, reason: 'linked' } });
    // The newer marker's own job runs out of attempts, then the household lets go of the customer.
    const redactions = () => database.forGym(f.gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob)));
    const exhausted = (await redactions()).find(row => (row.payload as { value: { marker?: string } }).value.marker === f.newer.id)!;
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'failed', attempts: 12, runAt: f.recoveryClock.now() })
      .where(eq(jobRows.id, exhausted.id)));
    await f.link(null);
    f.recoveryClock.advance(billingEmailResetDelayMs);
    // One sweep queues the erasure again under the skip's ID and leaves the exhausted job, which the skip settled.
    expect(await f.sweep()).toBe(1);
    expect((await redactions()).find(row => row.id === exhausted.id)).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    const markers = await f.audits(redactionQueuedAction);
    expect(markers).toHaveLength(3);
    const newest = markers.find(marker => marker.id !== f.marker.id && marker.id !== f.newer.id)!;
    expect(newest.after).toEqual({ stripeCustomerId: f.customerId, erasure: f.erasure, key: `redact-earlier:${f.erasure}:${skip!.id}` });
    const [pending, ...more] = (await redactions()).filter(row => row.status === 'pending');
    expect(more).toEqual([]);
    const payload = (pending!.payload as { value: unknown }).value;
    expect(payload).toEqual({ customerId: f.customerId, erasure: f.erasure, marker: newest.id });
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).toEqual([newest.id]);
    expect(await f.sweep()).toBe(0);
    // That one job redacts the customer.
    await f.run(payload, pending!.id);
    expect(f.redact).toHaveBeenCalledTimes(1);
    expect(f.redact).toHaveBeenCalledWith(f.gymId, f.customerId);
  });
  it('settles a marker whose job the queue no longer holds, and still resets one whose job failed', async () => {
    const gone = await queued(), failed = await queued();
    await database.forGym(gone.gymId, tx => tx.delete(jobRows).where(eq(jobRows.name, redactCustomerJob)));
    await failed.fail();
    gone.recoveryClock.advance(billingEmailResetDelayMs); failed.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await gone.sweep()).toBe(0);
    expect(await failed.sweep()).toBe(1);
    expect(await failed.row()).toMatchObject({ status: 'pending' });
    expect(await failed.audits(customerRedactionSkippedAction)).toEqual([]);
    const missing = await gone.audits(customerRedactionSkippedAction);
    expect(missing).toEqual([expect.objectContaining({ actorKind: 'system', targetType: 'audit_event', targetId: gone.marker.id,
      after: { erasure: (gone.marker.after as { erasure: string }).erasure, reason: 'missing_job' } })]);
    expect(JSON.stringify(missing.map(event => event.after))).not.toContain(gone.customerId);
    expect(await database.forGym(gone.gymId, tx => customerRedactionsToRetry(tx, gone.gymId, 1000))).toEqual([]);
    // A later sweep neither reads the marker again nor records it twice, and the erasure is not queued again.
    expect(await gone.sweep()).toBe(0);
    expect(await gone.audits(customerRedactionSkippedAction)).toHaveLength(1);
    expect(await gone.audits(redactionQueuedAction)).toHaveLength(1);
  });
  it('lets a linked skip settle only the markers written before it', async () => {
    const gymId = uuidv7(), customerId = customer('reused');
    await factory('gyms', gymId);
    await erased(gymId, customerId);
    const live = await factory('households', gymId);
    const link = (value: string | null) => database.forGym(gymId, tx => tx.update(households).set({ stripeCustomerId: value }).where(eq(households.id, live.id)));
    await link(customerId);
    const redact = vi.fn(async (_gymId: string, _customerId: string) => undefined);
    await guardRedaction(redact, { clock, scope: database.forGym })(gymId, customerId);
    expect(redact).not.toHaveBeenCalled();
    // The household lets go of the customer; the erasure is queued afterwards, so the earlier skip doesn't settle its marker.
    await link(null);
    const jobs = new PostgresJobs({ database, clock });
    expect(await queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym })).toBe(1);
    const [marker] = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)));
    expect((await database.forGym(gymId, tx => customerRedactionsToRetry(tx, gymId, 1000))).map(row => row.id)).toEqual([marker!.id]);
    // Nor does the gym-wide skip release that marker: written before it, it isn't the marker's own, so no sweep queues the erasure again.
    expect(await queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym })).toBe(0);
    expect(await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, redactionQueuedAction)))).toHaveLength(1);
  });
  const redactionRows = (gymId: string) => database.forGym(gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob)));
  /** The newest marker's own queue row, given a retry backoff: its job waits to run again. */
  async function retrying(f: Awaited<ReturnType<typeof twoMarkers>>) {
    const own = (await redactionRows(f.gymId)).find(row => (row.payload as { value: { marker?: string } }).value.marker === f.newer.id)!;
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'pending', attempts: 3, runAt: new Date(f.recoveryClock.now().getTime() + 60_000) })
      .where(eq(jobRows.id, own.id)));
    return { id: own.id, value: (own.payload as { value: unknown }).value };
  }
  /** Two markers, an older job's linked skip on the newest one while its own job waits on a retry, then an unlink. */
  async function waitingOnRetry() {
    const f = await twoMarkers();
    await f.finish((await f.row()).id);
    // A job queued before payloads named their marker skips on the erasure's newest marker.
    await f.run({ customerId: f.customerId, erasure: f.erasure });
    expect(await f.added()).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: f.newer.id, after: { erasure: f.erasure, reason: 'linked' } })]);
    const own = await retrying(f);
    await f.link(null);
    f.recoveryClock.advance(billingEmailResetDelayMs);
    return { ...f, own };
  }
  it('queues nothing beside the newest marker\'s own job while it waits on a retry, and that job redacts the customer once', async () => {
    const f = await waitingOnRetry();
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(2);
    expect((await redactionRows(f.gymId)).filter(row => row.status === 'pending').map(row => row.id)).toEqual([f.own.id]);
    // The waiting job runs and redacts the customer; no later sweep queues the erasure again.
    await f.run(f.own.value, f.own.id);
    await f.finish(f.own.id);
    expect(f.redact).toHaveBeenCalledTimes(1);
    expect(f.redact).toHaveBeenCalledWith(f.gymId, f.customerId);
    expect(await f.audits(customerRedactedAction)).toHaveLength(1);
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(2);
    expect(f.redact).toHaveBeenCalledTimes(1);
  });
  it('queues the erasure again once the newest marker\'s own job runs out of attempts after a gym-wide linked skip', async () => {
    const f = await twoMarkers();
    await f.finish((await f.row()).id);
    // A job whose payload names no erasure skips on the gym, after the newest marker.
    await f.run({ customerId: f.customerId });
    const [gymSkip, ...others] = await f.added();
    expect(others).toEqual([]);
    expect(gymSkip).toMatchObject({ targetType: 'gym', targetId: f.gymId, after: { stripeCustomerId: f.customerId, reason: 'linked' } });
    const own = await retrying(f);
    await f.link(null);
    // While the newest marker's own job waits, the sweep leaves the erasure to it.
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(2);
    // That job runs out of attempts without a redaction: the next sweep queues the erasure again and leaves the job.
    await database.forGym(f.gymId, tx => tx.update(jobRows).set({ status: 'failed', attempts: 12, runAt: f.recoveryClock.now() }).where(eq(jobRows.id, own.id)));
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(1);
    expect((await redactionRows(f.gymId)).find(row => row.id === own.id)).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    const markers = await f.audits(redactionQueuedAction);
    expect(markers).toHaveLength(3);
    const newest = markers.find(marker => marker.id !== f.marker.id && marker.id !== f.newer.id)!;
    expect(newest.after).toEqual({ stripeCustomerId: f.customerId, erasure: f.erasure, key: `redact-earlier:${f.erasure}:${gymSkip!.id}` });
    const [next, ...more] = (await redactionRows(f.gymId)).filter(row => row.status === 'pending');
    expect(more).toEqual([]);
    const payload = (next!.payload as { value: unknown }).value;
    expect(payload).toEqual({ customerId: f.customerId, erasure: f.erasure, marker: newest.id });
    await f.run(payload, next!.id);
    expect(f.redact).toHaveBeenCalledTimes(1);
  });
  it('queues nothing when the job it waited for redacts the customer between the erasure read and the job check', async () => {
    const f = await waitingOnRetry();
    const queue = new PostgresJobs({ database, clock: f.recoveryClock });
    // The newest marker's own job runs and finishes just before the check reads the queue.
    const racing = {
      enqueue: queue.enqueue.bind(queue), failedJobs: queue.failedJobs.bind(queue), retryFailed: queue.retryFailed.bind(queue),
      existingJobs: queue.existingJobs.bind(queue),
      unfinishedJobs: async (name: string, keys: readonly string[], options: { gymId: string }) => {
        await f.run(f.own.value, f.own.id);
        await f.finish(f.own.id);
        return queue.unfinishedJobs(name, keys, options);
      },
    };
    expect(await queueEarlierRedactions({ gymId: f.gymId, timezone: 'UTC', jobs: racing, clock: f.recoveryClock, scope: database.forGym })).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(2);
    expect((await redactionRows(f.gymId)).filter(row => row.status === 'pending')).toEqual([]);
    expect(f.redact).toHaveBeenCalledTimes(1);
  });
  /** A household with the customer, erased through this queue: the erasure's own `redact:<erasure>` job waits there. */
  async function erasedWithQueue(gymId: string, customerId: string, jobs: PostgresJobs) {
    const home = await factory('households', gymId, { stripeCustomerId: customerId }), person = await factory('members', gymId, { householdId: home.id });
    await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
    return home;
  }
  const erasureOf = async (gymId: string, householdId: string) => (await database.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, 'household.anonymized'), eq(auditEvents.targetId, householdId)))))[0]!;
  const markersOf = (gymId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, redactionQueuedAction)).orderBy(auditEvents.id));
  const setRow = (gymId: string, id: string, values: Partial<typeof jobRows.$inferInsert>) =>
    database.forGym(gymId, tx => tx.update(jobRows).set(values).where(eq(jobRows.id, id)));
  const valueOf = (row: { payload: unknown }) => (row.payload as { value: unknown }).value;
  it('leaves an erasure\'s first queuing to its own job while that job waits or runs', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const recoveryClock = new TestClock(clock.now()), jobs = new PostgresJobs({ database, clock: recoveryClock }), customerId = customer('own');
    const home = await erasedWithQueue(gymId, customerId, jobs);
    const sweep = () => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock: recoveryClock, scope: database.forGym });
    const [own, ...others] = await redactionRows(gymId);
    expect(others).toEqual([]);
    expect(valueOf(own!)).toEqual({ customerId });
    // The erasure's own job waits out its delay: the check leaves the erasure to it.
    expect(await sweep()).toBe(0);
    expect(await markersOf(gymId)).toEqual([]);
    await setRow(gymId, own!.id, { status: 'running' });
    expect(await sweep()).toBe(0);
    // It runs out of attempts without a redaction: the check queues the erasure.
    await setRow(gymId, own!.id, { status: 'failed', attempts: 12, runAt: recoveryClock.now() });
    expect(await sweep()).toBe(1);
    const erasure = await erasureOf(gymId, home.id), [marker, ...more] = await markersOf(gymId);
    expect(more).toEqual([]);
    expect(marker!.after).toEqual({ stripeCustomerId: customerId, erasure: erasure.id });
    const pending = (await redactionRows(gymId)).filter(row => row.status === 'pending');
    expect(pending.map(valueOf)).toEqual([{ customerId, erasure: erasure.id, marker: marker!.id }]);
  });
  it('waits for another erasure\'s own job of the same customer before queuing an erasure again, and one job redacts the customer for both', async () => {
    const f = await linkable();
    await f.link(f.customerId);
    const first = (await f.row()).id;
    await f.run({ customerId: f.customerId, erasure: f.erasure, marker: f.marker.id }, first);
    await f.finish(first);
    const [skip] = await f.audits(customerRedactionSkippedAction);
    await f.link(null);
    // The customer is reused for another household, which is erased: its own job waits in the queue.
    const home = await erasedWithQueue(f.gymId, f.customerId, new PostgresJobs({ database, clock: f.recoveryClock }));
    const own = (await redactionRows(f.gymId)).find(row => row.status === 'pending')!;
    expect(valueOf(own)).toEqual({ customerId: f.customerId });
    expect(await f.sweep()).toBe(0);
    expect(await f.audits(redactionQueuedAction)).toHaveLength(1);
    expect((await redactionRows(f.gymId)).filter(row => row.status === 'pending').map(row => row.id)).toEqual([own.id]);
    // That job runs out of attempts without a redaction: the first erasure is queued again, and the second waits on it.
    await setRow(f.gymId, own.id, { status: 'failed', attempts: 12, runAt: f.recoveryClock.now() });
    expect(await f.sweep()).toBe(1);
    const markers = await markersOf(f.gymId);
    expect(markers).toHaveLength(2);
    const newer = markers.find(marker => marker.id !== f.marker.id)!;
    expect(newer.after).toEqual({ stripeCustomerId: f.customerId, erasure: f.erasure, key: `redact-earlier:${f.erasure}:${skip!.id}` });
    const second = await erasureOf(f.gymId, home.id);
    expect(markers.map(marker => (marker.after as { erasure: string }).erasure)).not.toContain(second.id);
    expect(await f.sweep()).toBe(0);
    expect(await markersOf(f.gymId)).toHaveLength(2);
    const [pending, ...more] = (await redactionRows(f.gymId)).filter(row => row.status === 'pending');
    expect(more).toEqual([]);
    expect(valueOf(pending!)).toEqual({ customerId: f.customerId, erasure: f.erasure, marker: newer.id });
    // Its job redacts the customer, which covers the second erasure too.
    await f.run(valueOf(pending!), pending!.id);
    await f.finish(pending!.id);
    expect(f.redact).toHaveBeenCalledTimes(1);
    expect(await f.sweep()).toBe(0);
    expect(await markersOf(f.gymId)).toHaveLength(2);
  });
  it('keeps no batch place for an erasure left waiting for its own job', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const jobs = new PostgresJobs({ database, clock }), waiting = customer('waiting'), next = customer('next');
    await erasedWithQueue(gymId, waiting, jobs);
    await erased(gymId, next);
    const run = () => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym, batch: 1 });
    // The older erasure waits on its own job; the run reads on past it and queues the newer one.
    expect(await run()).toBe(1);
    expect((await markersOf(gymId)).map(marker => (marker.after as { stripeCustomerId: string }).stripeCustomerId)).toEqual([next]);
    expect(await run()).toBe(0);
    expect(await markersOf(gymId)).toHaveLength(1);
    const own = (await redactionRows(gymId)).find(row => JSON.stringify(valueOf(row)) === JSON.stringify({ customerId: waiting }))!;
    await setRow(gymId, own.id, { status: 'failed', attempts: 12, runAt: clock.now() });
    expect(await run()).toBe(1);
    const markers = await markersOf(gymId);
    expect(markers).toHaveLength(2);
    expect((markers[1]!.after as { stripeCustomerId: string }).stripeCustomerId).toBe(waiting);
  });
  it('resets no exhausted marker while another redaction job for its customer waits, in a later run', async () => {
    const f = await queued();
    await f.fail();
    await erased(f.gymId, f.customerId);
    // The second erasure is queued; the first marker's job is still within its backoff.
    expect(await f.sweep()).toBe(1);
    const second = (await redactionRows(f.gymId)).find(row => row.status === 'pending')!;
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(0);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect(await f.audits(customerRedactionResetAction)).toEqual([]);
    await setRow(f.gymId, second.id, { status: 'running' });
    expect(await f.sweep()).toBe(0);
    // Once that job has finished without redacting, the exhausted marker is reset.
    await setRow(f.gymId, second.id, { status: 'succeeded' });
    expect(await f.sweep()).toBe(1);
    expect(await f.row()).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await f.audits(customerRedactionResetAction)).toEqual([expect.objectContaining({ targetId: f.marker.id })]);
  });
  it('resets one of two exhausted markers of one customer in the same run', async () => {
    const f = await queued();
    await f.fail();
    await erased(f.gymId, f.customerId);
    await f.sweep();
    const second = (await redactionRows(f.gymId)).find(row => row.status === 'pending')!;
    await setRow(f.gymId, second.id, { status: 'failed', attempts: 12, runAt: f.recoveryClock.now() });
    f.recoveryClock.advance(4 * billingEmailResetDelayMs);
    expect(await f.sweep()).toBe(1);
    expect((await redactionRows(f.gymId)).filter(row => row.status === 'pending')).toHaveLength(1);
    const resets = await f.audits(customerRedactionResetAction), secondMarker = (await markersOf(f.gymId)).find(marker => marker.id !== f.marker.id)!;
    expect(resets).toHaveLength(1);
    expect([f.marker.id, secondMarker.id]).toContain(resets[0]!.targetId);
  });
  it('abandons no marker out of resets while another redaction job for its customer waits, and abandons it once none does', async () => {
    const f = await queued();
    for (let reset = 0; reset < billingEmailMaxResets; reset++) {
      await f.fail();
      f.recoveryClock.advance(billingEmailResetDelayMs * 2 ** reset);
      expect(await f.sweep()).toBe(1);
    }
    await f.fail();
    await erased(f.gymId, f.customerId);
    const jobId = (await f.row()).id, erasureId = (f.marker.after as { erasure: string }).erasure;
    async function logged(run: () => Promise<number>, queuedOrReset: number) {
      const lines: string[] = [], previous = setLogSink(line => lines.push(line));
      try { expect(await run()).toBe(queuedOrReset); } finally { setLogSink(previous); }
      expect(lines.join('')).not.toContain(f.customerId);
      return lines.map(line => JSON.parse(line) as Record<string, unknown>);
    }
    const deferred = { time: expect.any(String), level: 'info', event: 'members.erasure.customer_redaction_abandon_deferred',
      gymId: f.gymId, householdId: f.home.id, erasureId, jobId };
    // The run queues the second erasure, whose job then waits: the first marker is only logged as held, once.
    expect(await logged(f.sweep, 1)).toEqual([deferred]);
    const second = (await redactionRows(f.gymId)).find(row => row.status === 'pending')!;
    await setRow(f.gymId, second.id, { status: 'running' });
    expect(await logged(f.sweep, 0)).toEqual([deferred]);
    expect(await f.audits(customerRedactionAbandonedAction)).toEqual([]);
    expect(await f.row()).toMatchObject({ status: 'failed' });
    expect((await database.forGym(f.gymId, tx => customerRedactionsToRetry(tx, f.gymId, 1000))).map(row => row.id)).toContain(f.marker.id);
    // That job finishes without redacting. A job another gym holds for the same customer ID holds nothing back here.
    await setRow(f.gymId, second.id, { status: 'succeeded' });
    await erasedWithQueue(f.otherGym, f.customerId, new PostgresJobs({ database, clock: f.recoveryClock }));
    expect(await logged(f.sweep, 0)).toEqual([{ time: expect.any(String), level: 'error',
      event: 'members.erasure.customer_redaction_abandoned', gymId: f.gymId, householdId: f.home.id, erasureId, jobId }]);
    expect(await f.audits(customerRedactionAbandonedAction)).toEqual([expect.objectContaining({ targetType: 'audit_event', targetId: f.marker.id,
      after: { erasure: erasureId, jobId } })]);
    expect(await database.forGym(f.otherGym, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerRedactionAbandonedAction)))).toEqual([]);
    expect((await redactionRows(f.otherGym)).map(row => row.status)).toEqual(['pending']);
  });
  it.each(['first', 'last'])('abandons no marker out of resets while another job for its customer failed with resets left, read %s', async order => {
    const f = await queued();
    await f.fail();
    await erased(f.gymId, f.customerId);
    expect(await f.sweep()).toBe(1);
    const second = (await redactionRows(f.gymId)).find(row => row.status === 'pending')!;
    const secondMarker = (await markersOf(f.gymId)).find(marker => marker.id !== f.marker.id)!;
    const resets = (id: string, count: number) => database.forGym(f.gymId, tx => tx.update(erasureRedactionJobs).set({ resets: count })
      .where(eq(erasureRedactionJobs.id, id)));
    const failSecond = () => setRow(f.gymId, second.id, { status: 'failed', attempts: 12, runAt: f.recoveryClock.now() });
    await failSecond();
    await resets(f.marker.id, billingEmailMaxResets);
    // The queue returns failed jobs in no set order: read the marker out of resets first, then last.
    const queue = new PostgresJobs({ database, clock: f.recoveryClock }), firstId = (await f.row()).id;
    const jobs = { enqueue: queue.enqueue.bind(queue), retryFailed: queue.retryFailed.bind(queue), existingJobs: queue.existingJobs.bind(queue),
      unfinishedJobs: queue.unfinishedJobs.bind(queue),
      failedJobs: async (...args: Parameters<typeof queue.failedJobs>) => (await queue.failedJobs(...args))
        .sort((a, b) => (Number(b.jobId === firstId) - Number(a.jobId === firstId)) * (order === 'first' ? 1 : -1)) };
    const run = () => queueEarlierRedactions({ gymId: f.gymId, timezone: 'UTC', jobs, clock: f.recoveryClock, scope: database.forGym });
    // Within the other job's backoff nothing is reset, and the marker isn't given up either.
    expect(await run()).toBe(0);
    expect(await f.audits(customerRedactionAbandonedAction)).toEqual([]);
    f.recoveryClock.advance(billingEmailResetDelayMs);
    expect(await run()).toBe(1);
    expect(await f.audits(customerRedactionAbandonedAction)).toEqual([]);
    expect(await f.audits(customerRedactionResetAction)).toEqual([expect.objectContaining({ targetId: secondMarker.id })]);
    expect((await redactionRows(f.gymId)).filter(row => row.status === 'pending').map(row => row.id)).toEqual([second.id]);
    // Once the other job is out of resets too, both are given up.
    await failSecond();
    await resets(secondMarker.id, billingEmailMaxResets);
    expect(await run()).toBe(0);
    expect((await f.audits(customerRedactionAbandonedAction)).map(audit => audit.targetId).sort()).toEqual([f.marker.id, secondMarker.id].sort());
  });
});
