// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Reads backend PIDs to see the erasure wait for the catch-up's lock.
import { and, eq, sql } from 'drizzle-orm';
import { auditEvents, households, invoices, members, paymentMethods, signedLinks, uuidv7, waiverSignatures, type Transaction } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- One app-role connection beside the test pool's two, to hold an invoice in this disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { CatchupAuditRow } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { revokeBankMethod } from '../billing/transitions/bank.js';
import { paymentIntentsCatchup } from '../billing/transitions/intents.catchup.js';
import { createInvoiceVoid } from '../billing/transitions/void.js';
import { createSignedLinksIn } from '../links/service.js';
import { createWaiversService } from '../waivers/waivers.js';
import { assertPortalLoginTarget } from './household-users.js';
import { createMembersService } from './members.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-01T12:00:00Z');
/** Without plain index scans PostgreSQL reads a table's rows in their stored order, as it may choose to at any size. */
const storedOrder: typeof database.forGym = (gymId, fn) => database.forGym(gymId, async tx => {
  // eslint-disable-next-line database/system-tables -- A planner setting for this transaction only.
  await tx.execute(sql`set local enable_indexscan = off`);
  return fn(tx);
});
const service = createMembersService({ scope: storedOrder, clock, pinSecret: async () => new Uint8Array(32).fill(7) });

/** Erases the member while backend `pid` runs `other`, which goes on once the erasure waits for it. Both must finish. */
async function erasedBeside(gymId: string, memberId: string, pid: number, goOn: () => void, other: Promise<unknown>) {
  const erasing = service.eraseMember({ gymId, actor: { kind: 'system' } }, memberId, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  const settled = Promise.allSettled([other, erasing]);
  try {
    await expect.poll(async () => {
      // eslint-disable-next-line database/system-tables -- The lock-wait probe.
      const [waiting] = await database.system.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
      return waiting!.n;
    }, { timeout: 5000, interval: 10 }).toBeGreaterThan(0);
  } finally { goOn(); }
  expect((await settled).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
}

it('locks a household’s invoices in the catch-up’s order, so neither is aborted as a deadlock', async () => {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const home = await factory('households', gymId), person = await factory('members', gymId, { householdId: home.id });
  // Stored in the reverse of their ID order, so an update that sets no order reaches the higher ID first.
  const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
  await factory('invoices', gymId, { id: high, householdId: home.id, status: 'open', number: 2 });
  await factory('invoices', gymId, { id: low, householdId: home.id, status: 'past_due', number: 1 });
  const page: CatchupAuditRow[] = [low, high].map(invoiceId => ({ id: uuidv7(), action: 'billing.invoice.processing', targetType: 'invoice',
    targetId: invoiceId, before: null, after: null, occurredAt: clock.now() }));

  // The step is between its two invoice locks when the erasure arrives.
  const locked = Promise.withResolvers<number>(), goOn = Promise.withResolvers<void>();
  const step = database.forGym(gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- The step's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, low)).for('update');
    locked.resolve(pid);
    await goOn.promise;
    await paymentIntentsCatchup.apply(tx, gymId, page);
  });
  await erasedBeside(gymId, person.id, await locked.promise, goOn.resolve, step);

  const after = await database.forGym(gymId, async tx => ({
    invoices: await tx.select({ id: invoices.id, needsReview: invoices.needsReview }).from(invoices).orderBy(invoices.id),
    held: await tx.select({ id: auditEvents.targetId }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, 'billing.invoice.held'))),
  }));
  expect(after.invoices).toEqual([{ id: low, needsReview: true }, { id: high, needsReview: true }]);
  expect(after.held.map(audit => audit.id).sort()).toEqual([low, high]);
});

it('locks a household’s links in a void’s order, so neither is aborted as a deadlock', async () => {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const user = await factory('authUser', gymId), home = await factory('households', gymId);
  const person = await factory('members', gymId, { householdId: home.id });
  const bill = await factory('invoices', gymId, { householdId: home.id, status: 'open', currency: 'USD', number: 1 });
  // Stored in the reverse of their ID order, as the invoices above.
  const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
  for (const id of [high, low]) await factory('signedLinks', gymId, { id, householdId: home.id, purpose: 'pay_invoice', invoiceId: bill.id,
    expiresAt: new Date('2027-01-01T00:00:00Z') });

  // The void is between its two link locks when the erasure arrives.
  const locked = Promise.withResolvers<number>(), goOn = Promise.withResolvers<void>();
  const voidInvoice = createInvoiceVoid((id, work) => database.forGym(id, async tx => {
    // eslint-disable-next-line database/system-tables -- The void's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    await tx.select({ id: signedLinks.id }).from(signedLinks).where(eq(signedLinks.id, low)).for('no key update');
    locked.resolve(pid);
    await goOn.promise;
    return work(tx);
  }), clock);
  const voiding = voidInvoice({ gymId, actor: { kind: 'user', userId: user.id } }, { invoiceId: bill.id, reason: 'Issued in error' });
  await erasedBeside(gymId, person.id, await locked.promise, goOn.resolve, voiding);

  const after = await database.forGym(gymId, async tx => ({ bills: await tx.select().from(invoices), links: await tx.select().from(signedLinks) }));
  expect(after.bills).toMatchObject([{ status: 'void' }]);
  expect(after.links.map(link => link.revokedAt)).toEqual([clock.now(), clock.now()]);
});

/** A household with one member, an unpaid invoice and, with `purpose`, a live link. */
async function fixture(purpose?: 'sign_waiver' | 'onboarding') {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const user = await factory('authUser', gymId), home = await factory('households', gymId);
  const person = await factory('members', gymId, { householdId: home.id, dateOfBirth: '1990-01-01' });
  const bill = await factory('invoices', gymId, { householdId: home.id, status: 'open', currency: 'USD', number: 1 });
  const link = purpose && await factory('signedLinks', gymId, { householdId: home.id, purpose, memberId: purpose === 'sign_waiver' ? person.id : null,
    expiresAt: new Date('2027-01-01T00:00:00Z') });
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const read = () => database.forGym(gymId, async tx => ({ people: await tx.select().from(members), homes: await tx.select().from(households),
    bills: await tx.select().from(invoices), links: await tx.select().from(signedLinks), methods: await tx.select().from(paymentMethods),
    signatures: await tx.select().from(waiverSignatures), audits: await tx.select().from(auditEvents) }));
  return { gymId, home, person, bill, linkId: link?.id as string, context, read };
}
/** A scope whose transactions take `lock` first and then pause, until the erasure waits for them. */
function paused(lock: (tx: Transaction) => Promise<unknown>) {
  const locked = Promise.withResolvers<number>(), goOn = Promise.withResolvers<void>();
  const scope: typeof database.forGym = (gymId, work) => database.forGym(gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- The paused work's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    await lock(tx);
    locked.resolve(pid);
    await goOn.promise;
    return work(tx);
  });
  return { scope, beside: async (gymId: string, memberId: string, other: Promise<unknown>) =>
    erasedBeside(gymId, memberId, await Promise.race([locked.promise, other.then(() => { throw new Error('Finished without its lock'); })]), goOn.resolve, other) };
}
const expiresAt = '2026-12-08T00:00:00.000Z';

it('finishes beside a staff pay link that holds the invoice, and revokes that link', async () => {
  const f = await fixture(), { scope, beside } = paused(tx => tx.select().from(invoices).where(eq(invoices.id, f.bill.id)).for('share'));
  const creating = scope(f.gymId, tx => createSignedLinksIn(tx, f.context, [{ purpose: 'pay_invoice', householdId: f.home.id, invoiceId: f.bill.id, expiresAt }], clock.now()));
  await beside(f.gymId, f.person.id, creating);
  expect(await f.read()).toMatchObject({ people: [{ anonymizedAt: clock.now() }], bills: [{ needsReview: true }], links: [{ purpose: 'pay_invoice', revokedAt: clock.now() }] });
});

it('finishes beside the removal of a bank account whose debit holds the invoice', async () => {
  const f = await fixture();
  await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_bank', type: 'us_bank_account', isDefault: true });
  const { scope, beside } = paused(tx => tx.select().from(invoices).where(eq(invoices.id, f.bill.id)).for('update'));
  const removing = scope(f.gymId, async tx => {
    const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, f.bill.id));
    await revokeBankMethod(tx, f.context, clock, invoice!, 'pm_bank');
  });
  await beside(f.gymId, f.person.id, removing);
  const after = await f.read();
  expect(after).toMatchObject({ people: [{ anonymizedAt: clock.now() }], bills: [{ needsReview: true }], methods: [{ revokedAt: clock.now(), isDefault: false }] });
  // Revoked once, by the removal.
  expect(after.audits.map(row => row.action)).toContain('billing.payment_method.revoked');
  expect(after.audits.map(row => row.action)).not.toContain('billing.card.revoked');
});

it('answers a conflict and erases nothing while an invoice is busy at every try', async () => {
  const f = await fixture('onboarding'), holder = openConnection(database.appUrl, 1), before = await f.read(), jobs = new FakeJobs(clock);
  let calls = 0;
  // Every other transaction is a try. The invoice is let go between them, so each wait for it ends.
  const scope: typeof database.forGym = async (gymId, work) => {
    if (calls++ % 2) return database.forGym(gymId, work);
    return await holder.sql.begin(async tx => {
      await tx`select set_config('app.gym_id', ${gymId}, true)`;
      expect(await tx`select id from invoices where id = ${f.bill.id} for share`).toHaveLength(1);
      return { result: await database.forGym(gymId, work) };
    }).then(held => held.result as Awaited<ReturnType<typeof work>>);
  };
  try {
    await expect(createMembersService({ scope, clock }).eraseMember(f.context, f.person.id, { revision: 1 }, { jobs, timezone: 'UTC' }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['member_busy'] } });
  } finally { await holder.close(); }
  // Four tries with a wait after each but the last.
  expect(calls).toBe(7);
  expect(await f.read()).toEqual(before);
  await expect(service.eraseMember(f.context, f.person.id, { revision: 1 }, { jobs, timezone: 'UTC' })).resolves.toMatchObject({ householdErased: true });
});

it('finishes beside a waiver being signed through its link, and deletes the signature', async () => {
  const f = await fixture('sign_waiver'), template = await factory('waiverTemplates', f.gymId), uploads = new FakeUploads(f.gymId, clock);
  const { scope, beside } = paused(tx => tx.select().from(signedLinks).where(eq(signedLinks.id, f.linkId)).for('update'));
  let preflighted = false;
  // Only the transaction that stores the signature pauses.
  const waivers = createWaiversService({ clock, uploadsFor: async () => uploads, preflight: async () => { preflighted = true; return new Uint8Array(); },
    scope: (gymId, work) => (preflighted ? scope : database.forGym)(gymId, work) });
  const image = await waivers.uploadSignedLink(f.gymId, f.linkId, f.person.id, demoSignaturePng());
  const signing = waivers.signSignedLink(f.gymId, f.linkId, { memberId: f.person.id, templateId: template.id, templateVersion: template.version,
    ...image, consent: true, signer: { kind: 'self', name: 'Member' } }, { timezone: 'UTC', ipAddress: 'unknown' });
  await beside(f.gymId, f.person.id, signing);
  const after = await f.read();
  expect(after).toMatchObject({ people: [{ anonymizedAt: clock.now() }], links: [{ usedAt: clock.now(), revokedAt: clock.now() }] });
  expect(after.signatures).toEqual([]);
  expect(after.audits.map(row => row.action)).toEqual(expect.arrayContaining(['waiver.signed', 'member.waivers.deleted']));
});

it('finishes beside a staff waiver link that holds the member, and revokes that link', async () => {
  const f = await fixture(), { scope, beside } = paused(tx => tx.select().from(members).where(eq(members.id, f.person.id)).for('update'));
  const creating = scope(f.gymId, tx => createSignedLinksIn(tx, f.context, [{ purpose: 'sign_waiver', householdId: f.home.id, memberId: f.person.id, expiresAt }], clock.now()));
  await beside(f.gymId, f.person.id, creating);
  expect(await f.read()).toMatchObject({ people: [{ anonymizedAt: clock.now() }], links: [{ purpose: 'sign_waiver', revokedAt: clock.now() }] });
});

it('finishes beside an onboarding link claimed for a portal login', async () => {
  const f = await fixture('onboarding'), { scope, beside } = paused(tx => tx.select().from(signedLinks).where(eq(signedLinks.id, f.linkId)).for('update'));
  await beside(f.gymId, f.person.id, scope(f.gymId, tx => assertPortalLoginTarget(tx, f.home.id, null, 'payer', clock)));
  expect(await f.read()).toMatchObject({ people: [{ anonymizedAt: clock.now() }], links: [{ revokedAt: clock.now() }] });
});
