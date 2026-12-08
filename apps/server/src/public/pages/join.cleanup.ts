// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, lt, notExists, or } from 'drizzle-orm';
import { auditEvents, forGym, households, householdUsers, invoiceLineItems, invoices, leads, members, memberships,
  paymentMethods, privateBookings, privateCreditEntries, privateLessonPackSales, signedLinks, unsavedPaymentMethods, waiverSignatures,
  membershipDiscounts, writeAudit, type Transaction } from '@plaingym/db';
import { z } from 'zod';
import type { Clock } from '@plaingym/shared';
import { dateSchema, idSchema } from '@plaingym/shared/contracts';
import { addDays, localDate } from '@plaingym/shared/time';
import { checkSubmittedJoin, joinFollowedUp, lockJoinInvoices, recordedExpiredSessions, submittedJoinSessions, voidAbandonedJoinInvoice,
  voidSubmittedJoin, type SubmittedJoin } from '../../areas/billing/transitions/join-cleanup.js';
import { endDiscount, liveDiscounts, releaseDiscountUses } from '../../areas/billing/discounts/apply.js';
import { createMembershipService } from '../../areas/billing/memberships.js';
import { forgetHouseholdCustomers } from '../../areas/billing/customer-adoption.js';
import { forgetUnheldSmsOptOut } from '../../areas/members/sms-opt-out.js';
import type { Payments } from '../../infra/payments/index.js';
import type { Uploads } from '../../infra/storage/index.js';
import { logError, logInfo } from '../../core/log.js';
import { joinAdmissionExpired, unpaidJoinExpired } from './join.expiry.js';
import { createAdmissionCleanup } from './admission.cleanup.js';

export const joinCleanupJob = 'public.join.cleanup';
const dayMs = 86_400_000;
const record = z.object({ memberIds: z.array(idSchema).min(1).max(6) });
const admission = record.extend({ joinedOn: dateSchema });
const excludedActions = ['public.join.submitting', 'public.join.received', 'public.join.completed', 'public.join.cleaned', 'public.join.retained'];
/** A submitted join that completed, was voided or is kept for staff is never voided. */
const settledActions = ['public.join.completed', 'public.join.voided', 'public.join.retained', 'public.join.void_stalled', 'public.join.cleanup.started', 'public.join.cleaned'];
/** The parts of `public.join.received` and `public.join.discounted` (join.service.ts) the void reads. */
const submitted = z.object({ invoiceId: idSchema, linkId: idSchema, membershipIds: z.array(idSchema).min(1).max(6) });
const discountedRecord = z.object({ discountId: idSchema, uses: z.int32().positive() });
/** Rolls back an admission's removal while another transaction holds its invoice or a member: it isn't retained, and the next run tries again. */
class JoinBusy extends Error {
  constructor(readonly event: 'public.join.invoice_busy' | 'public.join.member_busy') { super('A join is in use'); }
}
/**
 * Caller holds the household lock, so no member can be added meanwhile. Locks the household's members by ID without
 * waiting, or returns null when another transaction holds one: a new waiver link locks the member first and then the
 * household, so waiting here could deadlock with it.
 */
async function lockJoinMembers(tx: Transaction, householdId: string) {
  const own = eq(members.householdId, householdId);
  const people = await tx.select().from(members).where(own).orderBy(asc(members.id)).for('update', { skipLocked: true });
  return people.length === (await tx.select({ id: members.id }).from(members).where(own)).length ? people : null;
}
export interface JoinCleanupOptions {
  scope?: typeof forGym;
  clock: Clock;
  uploadsFor(gymId: string): Promise<Uploads>;
  /** Confirms a submitted join's Checkout sessions closed before its invoice is voided. Without it (or with no provider
   * configured), a join that started a Checkout is voided only when each of its sessions is already recorded as expired;
   * one that never started one still is. */
  paymentsFor?(gymId: string): Promise<Payments | null>;
}
export function createJoinCleanup(options: JoinCleanupOptions) {
  const scope = options.scope ?? forGym, clock = options.clock;
  const audit = (tx: Transaction, gymId: string, action: string, householdId: string) =>
    writeAudit(tx, { gymId, actorKind: 'system', action, targetType: 'household', targetId: householdId, occurredAt: clock.now() });
  async function readDiscount(tx: Transaction, householdId: string) {
    const records = await tx.select({ action: auditEvents.action, after: auditEvents.after }).from(auditEvents)
      .where(and(eq(auditEvents.targetId, householdId), inArray(auditEvents.action,
        ['public.join.discounted', 'public.join.discount_released', 'public.join.voided'])));
    const taken = records.find(r => r.action === 'public.join.discounted');
    return { discounted: taken ? discountedRecord.parse(taken.after) : null,
      released: records.some(r => r.action !== 'public.join.discounted') };
  }
  /** Caller holds the household lock. The release and its marker always commit together. */
  async function releaseUses(tx: Transaction, gymId: string, householdId: string, reservation: Awaited<ReturnType<typeof readDiscount>>) {
    const { discounted, released } = reservation;
    if (!discounted || released) return {};
    const usesReleased = await releaseDiscountUses(tx, { gymId, actor: { kind: 'system' } }, clock, discounted.discountId, discounted.uses);
    const after = { discountId: discounted.discountId, usesReleased };
    await writeAudit(tx, { gymId, actorKind: 'system', action: 'public.join.discount_released', targetType: 'household',
      targetId: householdId, occurredAt: clock.now(), after });
    return after;
  }
  async function cancelPending(tx: Transaction, gymId: string, householdId: string, rows: (typeof memberships.$inferSelect)[], reservation: Awaited<ReturnType<typeof readDiscount>>) {
    const context = { gymId, actor: { kind: 'system' as const } };
    const { discounted } = reservation;
    const live = discounted ? await liveDiscounts(tx, rows.map(m => m.id)) : new Map();
    const within = createMembershipService({ scope: async (_gymId, work) => work(tx), clock });
    for (const membership of rows) {
      if (discounted && live.get(membership.id)?.discountId === discounted.discountId) await endDiscount(tx, context, clock, membership.id, 'released');
      await within.cancel(context, { membershipId: membership.id, revision: membership.revision });
    }
    return releaseUses(tx, gymId, householdId, reservation);
  }
  const removal = createAdmissionCleanup({ scope, clock, uploadsFor: options.uploadsFor,
    prefix: 'public.join', targetType: 'household', excluded: excludedActions,
    memberIds: event => record.parse(event.after).memberIds,
    lock: async (tx, householdId) => {
      const [home] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
      return home;
    },
    claim: async (tx, gymId, householdId, home, event) => {
      const parsed = record.parse(event.after);
      if (!home || home.revision !== 1) return false;
      // Staff may have adopted an abandoned prospect. Read before any lock too: an adopted join is kept without waiting for
      // a link in use, and an onboarding claim holds its link while it waits for the household.
      const adopted = (rows: (typeof members.$inferSelect)[]) =>
        rows.some(p => !parsed.memberIds.includes(p.id) || p.status !== 'prospect' || p.anonymizedAt || p.revision !== 1);
      if (adopted(await tx.select().from(members).where(eq(members.householdId, householdId)))) return false;
      // Locked as `checkSubmittedJoin` locks them, and before the members, as opening or signing a waiver link does.
      // No link is deleted here: a household that has one is kept, with its invoice.
      const links = await tx.select({ id: signedLinks.id }).from(signedLinks).where(eq(signedLinks.householdId, householdId))
        .orderBy(asc(signedLinks.id)).for('no key update');
      const people = await lockJoinMembers(tx, householdId);
      if (!people) throw new JoinBusy('public.join.member_busy');
      // Staff may have adopted the prospect meanwhile or attached records. Keep that work.
      if (adopted(people)) return false;
      if ((await tx.select({ id: waiverSignatures.id }).from(waiverSignatures).where(inArray(waiverSignatures.memberId, parsed.memberIds)).limit(1)).length) return false;
      // A lead row (a staff edit or logged contact on the Leads screen, or a check-in) is staff work on the prospect too,
      // and its foreign key would refuse the member's deletion. The member locks above hold off a new one.
      if ((await tx.select({ id: leads.id }).from(leads).where(inArray(leads.memberId, parsed.memberIds)).limit(1)).length) return false;
      const subscriptions = await tx.select().from(memberships).where(eq(memberships.householdId, householdId)).for('update');
      if (subscriptions.some(m => m.status !== 'pending' || !parsed.memberIds.includes(m.memberId))) return false;
      // A join records its code's uses only after `public.join.submitting`, which excludes it above: a discount here is staff's,
      // and removing it would lose the use it took.
      if ((await tx.select({ id: membershipDiscounts.id }).from(membershipDiscounts).where(eq(membershipDiscounts.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: householdUsers.id }).from(householdUsers).where(eq(householdUsers.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: unsavedPaymentMethods.id }).from(unsavedPaymentMethods).where(eq(unsavedPaymentMethods.householdId, householdId)).limit(1)).length) return false;
      // A private lesson or private lesson pack, for these prospects or paid by this household, is the gym's record of them.
      if ((await tx.select({ id: privateBookings.id }).from(privateBookings).where(or(eq(privateBookings.householdId, householdId),
        inArray(privateBookings.memberId, parsed.memberIds))).limit(1)).length
        || (await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales).where(or(eq(privateLessonPackSales.householdId, householdId),
          inArray(privateLessonPackSales.memberId, parsed.memberIds))).limit(1)).length
        || (await tx.select({ id: privateCreditEntries.id }).from(privateCreditEntries).where(inArray(privateCreditEntries.memberId, parsed.memberIds)).limit(1)).length) return false;
      const bills = await lockJoinInvoices(tx, householdId);
      if (!bills) throw new JoinBusy('public.join.invoice_busy');
      // A join creates exactly one invoice. Additional staff billing makes this household ineligible.
      if (bills.length > 1 || bills[0] && !await voidAbandonedJoinInvoice(tx, gymId, householdId, bills[0].id, clock)) return false;
      if (links.length && !bills.length) return false;
      // Remove under the same locks as the eligibility check: a staff signature cannot race file deletion.
      await tx.update(invoiceLineItems).set({ membershipId: null }).where(eq(invoiceLineItems.householdId, householdId));
      await tx.delete(memberships).where(eq(memberships.householdId, householdId));
      await tx.delete(members).where(and(eq(members.householdId, householdId), inArray(members.id, parsed.memberIds)));
      await tx.update(signedLinks).set({ revokedAt: clock.now() }).where(eq(signedLinks.householdId, householdId));
      // Accounting retains its household and invoice, but the abandoned prospects are removed.
      if (!bills.length) {
        await forgetHouseholdCustomers(tx, householdId);
        await tx.delete(households).where(eq(households.id, householdId));
      }
      for (const phoneE164 of new Set([...people.map(p => p.phoneE164), home.phoneE164])) {
        if (phoneE164 !== null) await forgetUnheldSmsOptOut(tx, phoneE164);
      }
      return true;
    },
  });
  const remove: typeof removal.remove = async (gymId, householdId, uploads) => {
    try { return await removal.remove(gymId, householdId, uploads); }
    catch (error) {
      if (!(error instanceof JoinBusy)) throw error;
      logInfo(error.event, { gymId, householdId });
      return false;
    }
  };
  /** Before a void cancels memberships, which locks each one's member. A busy join waits for the next run, whatever the day. */
  async function membersBusy(tx: Transaction, gymId: string, householdId: string) {
    if (await lockJoinMembers(tx, householdId)) return false;
    logInfo('public.join.member_busy', { gymId, householdId });
    return true;
  }
  /** Older submissions could commit their discount before a conflicting first invoice. No payment surface exists here. */
  async function voidIncomplete(gymId: string, householdId: string, timezone: string) {
    return scope(gymId, async tx => {
      const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
      if (!home) return false;
      const records = await tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, householdId),
        inArray(auditEvents.action, [...settledActions, 'public.join.submitting', 'public.join.received', 'public.join.admitted'])));
      const submitting = records.find(r => r.action === 'public.join.submitting');
      if (!submitting || records.some(r => settledActions.includes(r.action) || r.action === 'public.join.received')
        || !unpaidJoinExpired(localDate(submitting.occurredAt, timezone), clock.now(), timezone)) return false;
      const admitted = records.find(r => r.action === 'public.join.admitted');
      if (!admitted) return false;
      const ids = record.extend({ membershipIds: z.array(idSchema).min(1).max(6) }).parse(admitted.after);
      const rows = await tx.select().from(memberships).where(eq(memberships.householdId, householdId)).for('update');
      const retain = async () => { await audit(tx, gymId, 'public.join.retained', householdId); return false; };
      const reservation = await readDiscount(tx, householdId);
      // Nothing was assigned or reserved: settle without claiming a void that changed nothing.
      if (!rows.length && !reservation.discounted) return retain();
      if (rows.some(m => !ids.membershipIds.includes(m.id) || m.status !== 'pending')
        || (await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: signedLinks.id }).from(signedLinks).where(eq(signedLinks.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: unsavedPaymentMethods.id }).from(unsavedPaymentMethods).where(eq(unsavedPaymentMethods.householdId, householdId)).limit(1)).length
        || (await tx.select({ id: householdUsers.id }).from(householdUsers).where(eq(householdUsers.householdId, householdId)).limit(1)).length) return retain();
      if (await membersBusy(tx, gymId, householdId)) return false;
      const released = await cancelPending(tx, gymId, householdId, rows, reservation);
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'public.join.voided', targetType: 'household', targetId: householdId,
        occurredAt: clock.now(), after: { membershipIds: rows.map(m => m.id), ...released } });
      return true;
    });
  }
  /**
   * Voids a submitted join whose first invoice is still unpaid from the seventh gym-local day after submission: its invoice
   * voided and link revoked, its pending memberships cancelled, and the uses its code took given back, once. The prospects,
   * their signed waivers and leads, the household and the invoice stay for staff follow-up, as a retained admission's do.
   * Returns whether it voided the join.
   */
  async function voidUnpaid(gymId: string, householdId: string, timezone: string) {
    const read = async (tx: Transaction) => {
      const [event] = await tx.select({ after: auditEvents.after, occurredAt: auditEvents.occurredAt }).from(auditEvents)
        .where(and(eq(auditEvents.action, 'public.join.received'), eq(auditEvents.targetId, householdId))).limit(1);
      if (!event || (await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.targetId, householdId),
        inArray(auditEvents.action, settledActions))).limit(1)).length) return null;
      if (!unpaidJoinExpired(localDate(event.occurredAt, timezone), clock.now(), timezone)) return null;
      const join: SubmittedJoin & z.infer<typeof submitted> & { receivedAt: Date } = { ...submitted.parse(event.after), householdId, receivedAt: event.occurredAt };
      return join;
    };
    const found = await scope(gymId, async tx => {
      const join = await read(tx);
      // A join staff followed up on is kept below: its sessions, a payer's live one among them, are left alone.
      return join && { join, sessions: await joinFollowedUp(tx, join) ? [] : await submittedJoinSessions(tx, join) };
    });
    if (!found) return voidIncomplete(gymId, householdId, timezone);
    // Wait at most fourteen more local days after the first cleanup day. The marker is visible in the staff audit log.
    const stall = async (tx: Transaction, join: NonNullable<Awaited<ReturnType<typeof read>>>) => {
      if (addDays(localDate(join.receivedAt, timezone), 21) <= localDate(clock.now(), timezone))
        await audit(tx, gymId, 'public.join.void_stalled', householdId);
      return false;
    };
    const wait = () => scope(gymId, async tx => {
      await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
      const join = await read(tx);
      return join ? stall(tx, join) : false;
    });
    // Each session the join's link started must be confirmed closed by the provider, outside any transaction. A completed
    // one may hold a payment not yet recorded: the join waits for it.
    const closed = new Set<string>();
    if (found.sessions.length) {
      const provider = await options.paymentsFor?.(gymId);
      if (!provider) {
        // Nobody to ask, as after a disconnect: only a session already recorded as expired counts.
        for (const id of await scope(gymId, tx => recordedExpiredSessions(tx, found.join))) closed.add(id);
        if (found.sessions.some(id => !closed.has(id))) return wait();
      } else for (const id of found.sessions) {
        const expiry = await provider.expireCheckout(id);
        if (expiry.status !== 'expired') {
          logInfo('public.join.void_waiting', { gymId, householdId, checkout: expiry.status });
          return wait();
        }
        closed.add(id);
      }
    }
    return scope(gymId, async tx => {
      const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
      const join = home ? await read(tx) : null;
      if (!join) return false;
      const check = await checkSubmittedJoin(tx, join, closed, clock);
      const retain = async () => { await audit(tx, gymId, 'public.join.retained', householdId); return false; };
      // Never stalled for being busy, whatever the day: the next run tries again.
      if (check.outcome === 'busy') { logInfo('public.join.invoice_busy', { gymId, householdId }); return false; }
      if (check.outcome !== 'ready') return check.outcome === 'keep' ? retain() : stall(tx, join);
      const rows = await tx.select().from(memberships).where(eq(memberships.householdId, householdId)).for('update');
      // Staff added or started a membership, or linked a login: the household is theirs to follow up.
      if (rows.length !== join.membershipIds.length || rows.some(m => !join.membershipIds.includes(m.id) || m.status !== 'pending')
        || (await tx.select({ id: householdUsers.id }).from(householdUsers).where(eq(householdUsers.householdId, householdId)).limit(1)).length)
        return retain();
      if (await membersBusy(tx, gymId, householdId)) return false;
      await voidSubmittedJoin(tx, gymId, join, check.invoice, clock);
      // The membership service runs in this transaction, so the void, the cancellations and the release commit together.
      const released = await cancelPending(tx, gymId, householdId, rows, await readDiscount(tx, householdId));
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'public.join.voided', targetType: 'household', targetId: householdId,
        occurredAt: clock.now(), after: { invoiceId: join.invoiceId, linkId: join.linkId, membershipIds: join.membershipIds,
          ...released } });
      return true;
    });
  }
  async function voidExpired(gymId: string, timezone: string) {
    // A coarse bound: seven local days are never less than five elapsed, even across a daylight saving change.
    const before = new Date(clock.now().getTime() - 5 * dayMs);
    let voided = 0, cursor: string | undefined, failure: { error: unknown } | undefined;
    for (;;) {
      const rows = await scope(gymId, tx => {
        const joins = tx.select({ id: auditEvents.id, householdId: auditEvents.targetId, occurredAt: auditEvents.occurredAt })
          .from(auditEvents).where(eq(auditEvents.action, 'public.join.submitting')).as('joins');
        return tx.select({ id: joins.id, householdId: joins.householdId }).from(joins).where(and(
          lt(joins.occurredAt, before), notExists(tx.select({ id: auditEvents.id }).from(auditEvents).where(and(
            eq(auditEvents.targetId, joins.householdId), inArray(auditEvents.action, settledActions)))), cursor ? gt(joins.id, cursor) : undefined))
          .orderBy(asc(joins.id)).limit(100);
      });
      for (const row of rows) {
        try { if (await voidUnpaid(gymId, row.householdId, timezone)) voided++; }
        catch (error) { failure ??= { error }; logError('public.join.void_failed', { gymId, householdId: row.householdId }, error); }
      }
      if (rows.length < 100) break;
      cursor = rows.at(-1)!.id;
    }
    return { voided, failure };
  }
  /** The nightly run: removes expired unsubmitted admissions, then voids unpaid submitted joins. Returns how many of each. */
  async function run(gymId: string, timezone: string) {
    const admissions = await removeExpired(gymId, timezone), joins = await voidExpired(gymId, timezone);
    const failure = admissions.failure ?? joins.failure;
    if (failure) throw failure.error;
    return admissions.removed + joins.voided;
  }
  async function removeExpired(gymId: string, timezone: string) {
    const before = new Date(clock.now().getTime() - dayMs);
    const uploads = removal.uploadsForRun(gymId);
    let removed = 0, cursor: string | undefined, failure: { error: unknown } | undefined;
    for (;;) {
      const rows = await scope(gymId, tx => {
        const admissions = tx.select({ id: auditEvents.id, householdId: auditEvents.targetId, after: auditEvents.after, occurredAt: auditEvents.occurredAt })
          .from(auditEvents).where(eq(auditEvents.action, 'public.join.admitted')).as('admissions');
        return tx.select({ id: admissions.id, householdId: admissions.householdId, after: admissions.after }).from(admissions).where(and(
          lt(admissions.occurredAt, before), notExists(tx.select({ id: auditEvents.id }).from(auditEvents).where(and(
            eq(auditEvents.targetId, admissions.householdId), inArray(auditEvents.action, excludedActions)))), cursor ? gt(admissions.id, cursor) : undefined))
          .orderBy(asc(admissions.id)).limit(100);
      });
      // One failing household must not hold back the rest of the gym's cleanup; the run still fails so the job retries it.
      for (const row of rows) {
        try {
          if (joinAdmissionExpired(admission.parse(row.after).joinedOn, clock.now(), timezone) && await remove(gymId, row.householdId, uploads)) removed++;
        }
        catch (error) { failure ??= { error }; logError('public.join.cleanup_failed', { gymId, householdId: row.householdId }, error); }
      }
      if (rows.length < 100) break;
      cursor = rows.at(-1)!.id;
    }
    return { removed, failure };
  }
  return { run, remove, voidUnpaid };
}
