// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test scope sets its own transaction's planner settings.
import { eq, inArray, sql } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects, invoices, leads, members,signedLinks,signedLinkSessions, unsavedPaymentMethods, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- More app-role connections than the test pool's two, for the first lock and a third piece of work in this disposable database.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createTranslator } from '@plaingym/shared';
import { createAuditCatchup, type AuditCatchupStep } from '../../../core/audit-catchup.js';
import { TestClock } from '../../../core/clock.js';
import { FakeEmail } from '../../../infra/email/index.js';
import { FakePayments } from '../../../infra/payments/index.js';
import { FakeUploads } from '../../../infra/storage/index.js';
import { createJoinCleanup } from '../../../public/pages/join.cleanup.js';
import { createDropInCleanup } from '../../../public/pages/pages.cleanup.js';
import { completeClosedCampaignInvoice, deliverCampaignLink } from '../../links/campaigns.delivery.js';
import { createSignedLinksIn, createSignedLinksService } from '../../links/service.js';
import { assertPortalLoginTarget } from '../../members/household-users.js';
import { createWaiversService } from '../../waivers/waivers.js';
import { createSignedLinkCheckout } from '../signed-link-checkout.js';
import { signedLinkSessionsCatchup } from '../signed-link-sessions.catchup.js';
import { unsavedMethodsCatchup } from '../webhooks/methods.catchup.js';
import { transitionEffectsCatchup } from './effects.catchup.js';
import { createInvoiceVoid } from './void.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', customerId = 'cus_lock_order';
type Holder = Parameters<Parameters<ReturnType<typeof openConnection>['sql']['begin']>[1]>[0];

/** The database picks a plan per read. This one reads rows in the order they are stored unless the query sorts them. */
const storedOrder: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
  // eslint-disable-next-line database/system-tables -- This transaction's planner settings only.
  await tx.execute(sql`select set_config('enable_indexscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`);
  return fn(tx);
});

/** One household with two invoices and two pay links for the lower one. The higher IDs are stored first, or with
 * `linkFirst` the lower link. `spare`: the first link expired and the second was revoked unused, as a join leaves them. */
async function fixture({ spare = false, linkFirst = false } = {}) {
  const gymId = uuidv7(), clock = new TestClock('2026-12-01T12:00:00Z'), options = { scope: db.forGym, clock };
  await factory('gyms', gymId, { currency: 'USD', timezone: 'UTC', billingEnabled: true, memberEmailsEnabled: true });
  const user = await factory('authUser', gymId), household = await factory('households', gymId, { email: 'payer@example.test', stripeCustomerId: customerId });
  const person = await factory('members', gymId, { householdId: household.id, status: 'prospect' });
  const [bill, secondBill] = [uuidv7(), uuidv7()].sort() as [string, string], [link, secondLink] = [uuidv7(), uuidv7()].sort() as [string, string];
  const campaign = await factory('linkCampaigns', gymId, { purpose: 'pay_invoice', createdAt: clock.now(), reminderSchedule: [] });
  for (const [number, id] of [[2, secondBill], [1, bill]] as const)
    await factory('invoices', gymId, { id, householdId: household.id, status: 'open', currency: 'USD', number });
  const live = new Date('2027-01-01T00:00:00Z'), pay = { householdId: household.id, purpose: 'pay_invoice', invoiceId: bill };
  const links = [{ ...pay, id: secondLink, expiresAt: live, revokedAt: spare ? clock.now() : null },
    { ...pay, id: link, campaignId: campaign.id, expiresAt: spare ? new Date('2026-11-20T00:00:00Z') : live }];
  for (const row of linkFirst ? links.reverse() : links) await factory('signedLinks', gymId, row);
  const audit = (action: string, targetType: string, targetId: string, after: unknown, occurredAt = clock.now()) =>
    db.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action, targetType, targetId, after, occurredAt }));
  const provider = new FakePayments(gymId, clock);
  provider.seedCustomer({ id: customerId, email: 'payer@example.test' });
  const checkout = createSignedLinkCheckout({ ...options, paymentsFor: async () => provider, originFor: async () => origin });
  const cleanup = createJoinCleanup({ clock, scope: storedOrder, uploadsFor: async () => new FakeUploads(gymId, clock) });
  /** A nightly cleanup of the household's join: one submitted and never paid, or one never submitted. */
  async function join(kind: 'submitted' | 'abandoned') {
    const at = new Date('2026-11-10T12:00:00Z');
    if (kind === 'submitted') {
      await audit('public.join.received', 'household', household.id, { invoiceId: bill, linkId: link, membershipIds: [uuidv7()] }, at);
      return () => cleanup.voidUnpaid(gymId, household.id, 'UTC');
    }
    await audit('public.join.admitted', 'household', household.id, { memberIds: [person.id], joinedOn: '2026-11-10' }, at);
    return () => cleanup.remove(gymId, household.id);
  }
  /** What the two kept apart and the join left as it was: neither of these joins may be voided. */
  const kept = async () => {
    const rows = await db.forGym(gymId, async tx => ({ bills: await tx.select().from(invoices), audits: await tx.select().from(auditEvents) }));
    expect(rows.bills.map(row => row.status)).toEqual(['open', 'open']);
    expect(rows.audits.filter(row => row.action === 'public.join.retained')).toHaveLength(1);
  };
  return { gymId, clock, options, context: { gymId, actor: { kind: 'user' as const, userId: user.id } }, household, person, cleanup, bill, secondBill, link, secondLink,
    campaign, audit, provider, checkout, join, kept };
}

/** Marks a piece of work for `forced` that may also finish without waiting. */
const mayFinish = <T>(start: () => Promise<T>) => Object.assign(() => start(), { mayFinish: true });

/**
 * Takes a lock, starts each piece of work once the one before it waits (for the lock or for earlier work) or, when marked
 * `mayFinish`, has finished, and lets go after the last. All must then finish: PostgreSQL aborts one side of a deadlock
 * after a second.
 */
async function forced<T extends unknown[]>(gymId: string, hold: (tx: Holder) => Promise<unknown>, ...work: { [K in keyof T]: () => Promise<T[K]> }) {
  const holder = openConnection(db.appUrl, 1), runs: Promise<unknown>[] = [];
  try {
    await holder.sql.begin(async tx => {
      await tx`select set_config('app.gym_id', ${gymId}, true)`;
      const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      // pg_locks is read afresh each time; pg_stat_activity would keep this transaction's first list of connections.
      const waiting = async (...pids: number[]) => (await tx<{ pid: number }[]>`select distinct pid from pg_locks
        where not granted and pg_blocking_pids(pid) && ${pids}::int[]`).map(row => row.pid).filter(pid => !pids.includes(pid));
      await hold(tx);
      const known = [self!.pid];
      for (const start of work) {
        const run = start();
        let finished = false;
        run.catch(() => undefined).finally(() => { finished = 'mayFinish' in start; });
        runs.push(run);
        await expect.poll(async () => finished || (await waiting(...known)).length === 1, { timeout: 10_000 }).toBe(true);
        known.push(...await waiting(...known));
      }
    });
  } finally {
    await Promise.allSettled(runs);
    await holder.close();
  }
  return Promise.all(runs) as Promise<unknown> as Promise<T>;
}

/** The second link's start replays the first link's reservation, whose answer was lost, and pauses storing its session:
 * it holds its own link and the invoice, and is about to write a row naming the first link. */
async function besideStart<T>(f: Awaited<ReturnType<typeof fixture>>, other: () => Promise<T>) {
  vi.spyOn(f.provider, 'createCheckout').mockRejectedValueOnce(new Error('Answer lost'));
  await expect(f.checkout.start(f.gymId, f.link)).rejects.toThrow('Answer lost');
  const [started, result] = await forced(f.gymId, tx => tx`lock table signed_link_sessions in share mode`,
    () => f.checkout.start(f.gymId, f.secondLink), other);
  expect(started.session.status).toBe('open');
  expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinkSessions).where(eq(signedLinkSessions.linkId, f.link)))).toHaveLength(1);
  return result;
}

describe("beside a Checkout start that stores another link's session", () => {
  it('refuses a void, as for any reserved Checkout', async () => {
    const f = await fixture();
    const refused = await besideStart(f, () => createInvoiceVoid(db.forGym, f.clock)(f.context, { invoiceId: f.bill, reason: 'Issued in error' })
      .then(() => null, (error: unknown) => error));
    expect(refused).toMatchObject({ code: 'conflict', details: { reason: ['checkout_reserved'] } });
  });

  it("finishes a campaign's check for a closed invoice", async () => {
    const f = await fixture();
    expect(await besideStart(f, () => completeClosedCampaignInvoice(f.options, f.gymId, f.campaign.id, f.link))).toBe(false);
  });

  it("finishes a campaign reminder's reservation", async () => {
    const f = await fixture(), email = new FakeEmail();
    const delivery = { prepare: async () => ({ gymId: f.gymId, gymName: 'Example', origin, email, memberEmailsEnabled: true, t: createTranslator({}) }) };
    await besideStart(f, () => deliverCampaignLink({ ...f.options, delivery }, f.gymId, f.campaign.id, f.link, 'initial'));
    // The payer is at the Checkout, so the reminder waits.
    expect(email.messages).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'link_campaign.delivery_deferred')))).toHaveLength(1);
  });

  it.each(['submitted', 'abandoned'] as const)('leaves a join for the next cleanup of %s joins', async kind => {
    const f = await fixture({ linkFirst: true }), clean = await f.join(kind);
    expect(await besideStart(f, mayFinish(clean))).toBe(false);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(inArray(auditEvents.action, settled)))).toEqual([]);
    expect(await clean()).toBe(false);
    await f.kept();
  });
});

const run = (gymId: string, step: AuditCatchupStep, scope = db.forGym) => () => createAuditCatchup({ steps: () => [step], scope }).run(gymId);

it("finishes the unsaved methods' catch-up of two households beside the follow-ups' catch-up of their invoices", async () => {
  const gymId = uuidv7(), occurredAt = new Date('2026-12-01T12:00:00Z');
  await factory('gyms', gymId);
  // The methods step goes by household and the follow-ups step by invoice, here in opposite orders.
  const homes = [uuidv7(), uuidv7()].sort(), bills = [uuidv7(), uuidv7()].sort().reverse();
  for (const [n, householdId] of homes.entries()) {
    const invoiceId = bills[n]!;
    await factory('households', gymId, { id: householdId });
    await factory('invoices', gymId, { id: invoiceId, householdId, status: 'open', number: n + 1 });
    await db.forGym(gymId, tx => tx.insert(auditEvents).values([
      { gymId, actorKind: 'system', action: 'billing.payment_method.unsaved_revoked', targetType: 'household', targetId: householdId,
        after: { paymentMethodId: 'pm_bank', invoiceId }, occurredAt },
      { gymId, actorKind: 'system', action: 'billing.transition.effect.created', targetType: 'invoice_effect', targetId: uuidv7(),
        after: { kind: 'receipt', invoiceId }, occurredAt }]));
  }
  await forced(gymId, tx => tx`select id from invoices where id = ${bills[1]!} for update`, run(gymId, transitionEffectsCatchup), run(gymId, unsavedMethodsCatchup));
  const rows = await db.forGym(gymId, async tx => ({ effects: await tx.select().from(billingTransitionEffects), methods: await tx.select().from(unsavedPaymentMethods) }));
  expect(rows.effects).toHaveLength(2);
  expect(rows.methods.map(row => row.revokedInvoiceId).sort()).toEqual([...bills].sort());
});

it("finishes the unsaved methods' catch-up of two households beside a join cleanup and the follow-ups' catch-up", async () => {
  // Below the join's household. Its invoice is above the join's two.
  const earlier = uuidv7(), f = await fixture({ spare: true }), clean = await f.join('submitted'), last = uuidv7();
  await factory('households', f.gymId, { id: earlier });
  await factory('invoices', f.gymId, { id: last, householdId: earlier, status: 'open', currency: 'USD', number: 3 });
  for (const invoiceId of [f.bill, f.secondBill, last]) await f.audit('billing.transition.effect.created', 'invoice_effect', uuidv7(), { kind: 'receipt', invoiceId });
  await f.audit('billing.payment_method.unsaved_revoked', 'household', earlier, { paymentMethodId: 'pm_earlier', invoiceId: last });
  await f.audit('billing.payment_method.unsaved_revoked', 'household', f.household.id, { paymentMethodId: 'pm_join', invoiceId: f.bill });
  // The follow-ups step holds the join's first invoice and needs the last one after the second. The cleanup finds the
  // join's invoices busy and leaves the join, and the methods step waits for the first invoice.
  const third = openConnection(db.appUrl, 1);
  try {
    const [, cleaned] = await forced(f.gymId, tx => tx`select id from invoices where id = ${f.secondBill} for update`,
      run(f.gymId, transitionEffectsCatchup), mayFinish(clean), run(f.gymId, unsavedMethodsCatchup, scopedDatabase(third.db).forGym));
    expect(cleaned).toBe(false);
  } finally { await third.close(); }
  const rows = await db.forGym(f.gymId, async tx => ({ effects: await tx.select().from(billingTransitionEffects), methods: await tx.select().from(unsavedPaymentMethods) }));
  expect(rows.effects).toHaveLength(3);
  expect(rows.methods.map(row => [row.processorId, row.revokedInvoiceId]).sort()).toEqual([['pm_earlier', last], ['pm_join', f.bill]]);
});

it("finishes the unsaved methods' catch-up beside links created for its households in another order", async () => {
  const f = await fixture(), homes = [uuidv7(), uuidv7(), uuidv7()].sort();
  for (const id of homes) {
    await factory('households', f.gymId, { id });
    await f.audit('billing.payment_method.unsaved_revoked', 'household', id, { paymentMethodId: 'pm_bank' });
  }
  const create = () => db.forGym(f.gymId, tx => createSignedLinksIn(tx, f.context, homes.toReversed().map(householdId => ({
    purpose: 'update_card' as const, householdId, expiresAt: '2026-12-10T00:00:00Z' })), f.clock.now()));
  const [links] = await forced(f.gymId, tx => tx`select id from households where id = ${homes[1]!} for update`, create, run(f.gymId, unsavedMethodsCatchup));
  expect(links).toHaveLength(3);
  expect(await db.forGym(f.gymId, tx => tx.select().from(unsavedPaymentMethods))).toHaveLength(3);
});

/** Audits that settle a join. Being busy never writes one, even on the last day of a join's wait. */
const settled = ['public.join.retained', 'public.join.void_stalled', 'public.join.voided', 'public.join.cleanup.started'];

it.each(['abandoned', 'unpaid', 'interrupted'] as const)('leaves an %s join whose prospect a staff waiver link holds for the next cleanup, and both finish', async kind => {
  const f = await fixture({ spare: true }), householdId = f.household.id, at = new Date('2026-11-10T12:00:00Z');
  let clean = () => f.cleanup.voidUnpaid(f.gymId, householdId, 'UTC');
  if (kind === 'abandoned') clean = await f.join('abandoned');
  else {
    // A join the cleanup would void: submitted and never paid, or interrupted before its invoice and link.
    const plan = await factory('plans', f.gymId, { currency: 'USD' });
    const membership = await factory('memberships', f.gymId, { householdId, memberId: f.person.id, planId: plan.id, status: 'pending' });
    const membershipIds = [membership.id];
    await db.forGym(f.gymId, async tx => {
      if (kind === 'interrupted') await tx.delete(signedLinks);
      await tx.delete(invoices).where(inArray(invoices.id, kind === 'interrupted' ? [f.bill, f.secondBill] : [f.secondBill]));
    });
    if (kind === 'unpaid') await f.audit('public.join.received', 'household', householdId, { invoiceId: f.bill, linkId: f.link, membershipIds }, at);
    else {
      await f.audit('public.join.admitted', 'household', householdId, { memberIds: [f.person.id], membershipIds, joinedOn: '2026-11-10' }, at);
      await f.audit('public.join.submitting', 'household', householdId, null, at);
    }
  }
  // The waiver link holds the prospect and is about to store its row, which names the household.
  const [created, cleaned] = await forced(f.gymId, tx => tx`lock table signed_links in share mode`, () => createSignedLinksService(f.options).create(f.context, {
    purpose: 'sign_waiver', memberId: f.person.id, householdId, expiresAt: '2026-12-08T00:00:00.000Z' }), mayFinish(clean));
  expect(created.link).toMatchObject({ purpose: 'sign_waiver', revokedAt: null });
  expect(cleaned).toBe(false);
  const marks = () => db.forGym(f.gymId, async tx => (await tx.select().from(auditEvents).where(inArray(auditEvents.action, settled))).map(row => row.action));
  expect(await marks()).toEqual([]);
  // The next run finds the link: staff are following up.
  expect(await clean()).toBe(false);
  expect(await marks()).toEqual(['public.join.retained']);
});

it('finishes the cleanup of an abandoned join beside its waiver link being opened', async () => {
  const f = await fixture(), clean = await f.join('abandoned');
  const link = await factory('signedLinks', f.gymId, { householdId: f.household.id, purpose: 'sign_waiver', memberId: f.person.id, expiresAt: new Date('2027-01-01T00:00:00Z') });
  const waivers = createWaiversService({ ...f.options, uploadsFor: async () => new FakeUploads(f.gymId, f.clock) });
  // The cleanup holds the prospect and is about to look for a lead.
  const [cleaned] = await forced(f.gymId, tx => tx`lock table leads in access exclusive mode`, clean,
    () => waivers.completeSignedLink(f.gymId, link.id as string, f.person.id));
  expect(cleaned).toBe(false);
  await f.kept();
});

it.each(['submitted', 'abandoned'] as const)('leaves the join whose onboarding link is being claimed for the next cleanup of %s joins, and both finish', async kind => {
  const f = await fixture({ spare: true }), clean = await f.join(kind);
  const link = await factory('signedLinks', f.gymId, { householdId: f.household.id, purpose: 'onboarding', expiresAt: new Date('2027-01-01T00:00:00Z') });
  // The claim holds its link and pauses before it locks the household.
  const claim = () => db.forGym(f.gymId, async tx => {
    await tx.select().from(signedLinks).where(eq(signedLinks.id, link.id as string)).for('update');
    await tx.select().from(leads);
    await assertPortalLoginTarget(tx, f.household.id, null, 'payer', f.clock);
    return 'claimed';
  });
  const [claimed, cleaned] = await forced(f.gymId, tx => tx`lock table leads in access exclusive mode`, claim, mayFinish(clean));
  expect(claimed).toBe('claimed');
  expect(cleaned).toBe(false);
  expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(inArray(auditEvents.action, settled)))).toEqual([]);
  expect(await clean()).toBe(false);
  await f.kept();
});

it('leaves a drop-in whose visitor a staff waiver link holds for the next cleanup, and both finish', async () => {
  const f = await fixture(), home = await factory('households', f.gymId), visitor = await factory('members', f.gymId, { householdId: home.id, status: 'prospect' });
  await f.audit('public.drop_in.admitted', 'member', visitor.id, null, new Date('2026-11-10T12:00:00Z'));
  const clean = () => createDropInCleanup({ ...f.options, uploadsFor: async () => new FakeUploads(f.gymId, f.clock) }).run(f.gymId);
  // The waiver link holds the visitor and is about to store its row, which names the household.
  const [created, cleaned] = await forced(f.gymId, tx => tx`lock table signed_links in share mode`, () => createSignedLinksService(f.options).create(f.context, {
    purpose: 'sign_waiver', memberId: visitor.id, householdId: home.id, expiresAt: '2026-12-08T00:00:00.000Z' }), mayFinish(clean));
  expect(created.link).toMatchObject({ purpose: 'sign_waiver', revokedAt: null });
  expect(cleaned).toBe(0);
  const marks = () => db.forGym(f.gymId, async tx => (await tx.select().from(auditEvents).where(eq(auditEvents.targetId, visitor.id)))
    .map(row => row.action).filter(action => action.startsWith('public.drop_in.')).sort());
  expect(await marks()).toEqual(['public.drop_in.admitted']);
  // The next run finds the link: staff are following up.
  expect(await clean()).toBe(0);
  expect(await marks()).toEqual(['public.drop_in.admitted', 'public.drop_in.retained']);
});

it('keeps an abandoned join staff took over without waiting for a link in use', async () => {
  const f = await fixture(), clean = await f.join('abandoned'), holder = openConnection(db.appUrl, 1);
  await db.forGym(f.gymId, tx => tx.update(members).set({ status: 'active', revision: 2 }).where(eq(members.id, f.person.id)));
  try {
    await holder.sql.begin(async tx => {
      await tx`select set_config('app.gym_id', ${f.gymId}, true)`;
      expect(await tx`select id from signed_links where id = ${f.link} for update`).toHaveLength(1);
      let cleaned: boolean | undefined;
      void clean().then(result => { cleaned = result; }, () => undefined);
      await expect.poll(() => cleaned, { timeout: 10_000 }).toBe(false);
    });
  } finally { await holder.close(); }
  await f.kept();
});

describe.each(['submitted', 'abandoned'] as const)('the cleanup of %s joins', kind => {
  it('leaves a join whose invoice a staff pay link holds for its next run, and both finish', async () => {
    const f = await fixture({ spare: true }), clean = await f.join(kind), email = new FakeEmail();
    const links = createSignedLinksService({ ...f.options, delivery: {
      prepare: async () => ({ gymId: f.gymId, gymName: 'Example', origin, email, memberEmailsEnabled: true, t: createTranslator({}) }) } });
    // The pay link holds the invoice and is about to store its row, which names the household.
    const [sent, cleaned] = await forced(f.gymId, tx => tx`lock table signed_links in share mode`, () => links.send(f.context, { purpose: 'pay_invoice',
      invoiceId: f.bill, householdId: f.household.id, expiresAt: '2026-12-08T00:00:00.000Z', sendGeneration: uuidv7() }), mayFinish(clean));
    expect(sent).toMatchObject({ purpose: 'pay_invoice', revokedAt: null });
    expect(email.messages).toHaveLength(1);
    expect(cleaned).toBe(false);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(inArray(auditEvents.action, settled)))).toEqual([]);
    expect(await clean()).toBe(false);
    await f.kept();
  });

  it("finishes beside the follow-ups' catch-up of two of the household's invoices", async () => {
    const f = await fixture({ spare: true }), clean = await f.join(kind);
    for (const invoiceId of [f.bill, f.secondBill])
      await f.audit('billing.transition.effect.created', 'invoice_effect', uuidv7(), { kind: 'receipt', invoiceId });
    const [, cleaned] = await forced(f.gymId, tx => tx`select id from invoices where id = ${f.bill} for update`, run(f.gymId, transitionEffectsCatchup), mayFinish(clean));
    expect(cleaned).toBe(false);
    // The held invoice left the join for the next run.
    expect(await clean()).toBe(false);
    await f.kept();
    expect(await db.forGym(f.gymId, tx => tx.select().from(billingTransitionEffects))).toHaveLength(2);
  });

  it("finishes beside the link sessions' catch-up of two of the household's links", async () => {
    const f = await fixture(), clean = await f.join(kind);
    for (const id of [f.link, f.secondLink]) await f.audit('billing.card_setup.started', 'signed_link', id, { sessionId: 'cs_' + id });
    const [, cleaned] = await forced(f.gymId, tx => tx`select id from signed_links where id = ${f.link} for update`, run(f.gymId, signedLinkSessionsCatchup), mayFinish(clean));
    expect(cleaned).toBe(false);
    // The held link left the join for the next run.
    expect(await clean()).toBe(false);
    await f.kept();
    expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinkSessions))).toHaveLength(2);
  });

  it("finishes beside the unsaved methods' catch-up of the household", async () => {
    const f = await fixture({ spare: true }), clean = await f.join(kind);
    await f.audit('billing.payment_method.unsaved_revoked', 'household', f.household.id, { paymentMethodId: 'pm_bank', invoiceId: f.bill });
    // Both wait for the household, and the cleanup gets it first.
    const [cleaned] = await forced(f.gymId, tx => tx`select id from households where id = ${f.household.id} for update`, clean, run(f.gymId, unsavedMethodsCatchup));
    expect(cleaned).toBe(false);
    await f.kept();
    expect(await db.forGym(f.gymId, tx => tx.select().from(unsavedPaymentMethods))).toMatchObject([{ processorId: 'pm_bank', revokedInvoiceId: f.bill }]);
  });
});
