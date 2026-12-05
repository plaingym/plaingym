// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { allocateInvoiceNumber, households, invoiceLineItems, invoices, memberships, paymentAttempts, plans,
  uuidv7, writeAudit, assertRevised, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { membershipSchema, type Membership } from '@plaingym/shared/contracts';
import { addDays } from '@plaingym/shared/time';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { GymSettings } from '../../../core/interfaces/gym-settings.js';
import { createContextTranslator, personLocale, withLocale } from '../../../core/language.js';
import { readGymLocale } from '../../../core/tenancy-locale.js';
import type { MembershipOptions } from '../memberships.js';
import { applyScheduledSwitch } from '../memberships.plan-change.js';
import { planTaxes } from '../memberships.plan-change.taxes.js';
import { calculateCycleInvoice, calculateFirstPeriod, calculateOneOffInvoice, type CalculatedInvoice,
  type PricedMembership } from '../invoicing/index.js';
import type { InvoiceText } from '../invoicing/plan-change.js';
import { liveDiscounts, presentDiscount, priceDiscount, takeDiscountCycle } from '../discounts/apply.js';

const t = createContextTranslator();
export const cycleConflictAction = 'billing.runner.cycle_conflict';
export const system = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });
export async function audit(tx: Transaction, context: MutationContext, clock: Clock, action: string,
  targetType: string, targetId: string, after: unknown, before?: unknown) {
  await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
    action, targetType, targetId, after, ...(before === undefined ? {} : { before }), occurredAt: clock.now(), createdAt: clock.now() });
}
/** The invoice's newest payment attempt, if any. */
export async function latestAttempt(tx: Transaction, invoiceId: string) {
  return (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoiceId))
    .orderBy(desc(paymentAttempts.attemptNumber)).limit(1))[0];
}
export async function issue(tx: Transaction, context: MutationContext, clock: Clock, calculated: CalculatedInvoice,
  needsReview = false, pricingSnapshot?: readonly { membership: Pick<Membership, 'id' | 'amountCents' | 'discount'> }[]) {
  const { lineItems, ...fields } = calculated;
  const id = uuidv7();
  await tx.insert(invoices).values({ ...fields, id, gymId: context.gymId, status: 'open',
    number: await allocateInvoiceNumber(tx, context.gymId), needsReview,
    createdAt: clock.now() });
  // Preserve the price and named discount actually billed, including a discount's final cycle.
  // Later staff edits must not change the credit side of an immediate plan upgrade.
  const ids = [...new Set(lineItems.filter(line => line.kind === 'membership').map(line => line.membershipId!))];
  const membershipPricing = pricingSnapshot
    ? pricingSnapshot.filter(item => ids.includes(item.membership.id)).map(({ membership: row }) => ({
      membershipId: row.id, amountCents: row.amountCents, discount: row.discount }))
    : await (async () => {
      const applied = await liveDiscounts(tx, ids);
      const billed = ids.length ? await tx.select().from(memberships).where(inArray(memberships.id, ids)) : [];
      return billed.map(row => ({ membershipId: row.id, amountCents: row.amountCents, discount: presentDiscount(applied.get(row.id)) }));
    })();
  const byMembership = new Map(membershipPricing.map(item => [item.membershipId, item]));
  if (lineItems.length) await tx.insert(invoiceLineItems).values(lineItems.map(line => {
    const terms = line.kind === 'membership' ? byMembership.get(line.membershipId!) : undefined;
    if (line.kind === 'membership' && !terms) throw new Error('A membership line needs billed terms');
    return { ...line, billedUnitAmountCents: terms?.amountCents ?? null, billedDiscount: terms?.discount ?? null,
      id: uuidv7(), gymId: context.gymId, householdId: fields.householdId, invoiceId: id, createdAt: clock.now() };
  }));
  await audit(tx, context, clock, 'billing.invoice.issued', 'invoice', id,
    { ...fields, needsReview, membershipPricing });
  return id;
}
/**
 * The language of the line text the app writes into a gym's invoices itself: the gym's, read when the invoice is
 * created, whoever's request or job creates it, so every invoice of a household reads alike. Its amounts are formatted
 * in that language too. Staff-typed descriptions and plan names are stored as typed.
 */
export async function invoiceText(tx: Pick<Transaction, 'select'>, gymId: string): Promise<InvoiceText> {
  // The language alone, with no country: an English gym's text and amounts stay as they always were stored.
  const locale = personLocale(null, { ...await readGymLocale(tx, gymId), region: null });
  return { t: (key, values) => withLocale(locale, () => t(key, values)), language: locale.language };
}
/**
 * The household's pricing terms for the invoice engine, with the line text in the gym's language (`invoiceText`); the
 * plan switch's proration uses them too.
 */
export async function pricing(tx: Pick<Transaction, 'select'>, home: typeof households.$inferSelect,
  currency: GymSettings['currency']) {
  const text = await invoiceText(tx, home.gymId);
  return { householdId: home.id, currency, billingDay: home.billingDay,
    familyDiscountBasisPoints: home.familyDiscountBasisPoints, discountDescription: text.t('billing/runner:familyDiscount'), text };
}
async function priced(tx: Transaction, row: typeof memberships.$inferSelect,
  discount: Membership['discount']): Promise<PricedMembership & { membership: Membership }> {
  const plan = (await tx.select().from(plans).where(eq(plans.id, row.planId)))[0]!;
  const taxes = await planTaxes(tx, row.planId);
  const { gymId: _gymId, anniversaryOn, switchOverrideReason: _reason, scheduledOrigin: _origin, ...fields } = row;
  void [_gymId, _reason, _origin];
  const price = priceDiscount(discount);
  return { membership: membershipSchema.parse({ ...fields, discount, createdAt: row.createdAt.toISOString(),
    frozenAt: row.frozenAt?.toISOString() ?? null, cancelledAt: row.cancelledAt?.toISOString() ?? null }),
    description: plan.name, taxRates: taxes, ...(price ? { discount: price } : {}),
    ...(anniversaryOn === null ? {} : { annualAnchorOn: anniversaryOn }) };
}
/**
 * One household/date per transaction; the household lock also serializes assignment. A cycle issued more than seven
 * days late is held for review, as the daily run's overdue hold would hold it, unless the household pays at the gym or
 * `holdLate` is false (the gym has no Stripe key).
 */
export async function generateCycle(tx: Transaction, gym: GymSettings, clock: Clock, householdId: string, today: string,
  holdLate = true) {
  const home = (await tx.select().from(households).where(eq(households.id, householdId)).for('update'))[0];
  if (!home) return false;
  const rows = await tx.select().from(memberships).where(and(eq(memberships.householdId, householdId),
    inArray(memberships.status, ['active', 'frozen']), lte(memberships.nextDueOn, today)))
    .orderBy(asc(memberships.nextDueOn), asc(memberships.id)).for('update');
  // A scheduled resume is lifecycle-owned, and so is every frozen annual membership (its resume moves the date by
  // the days frozen). Do not let either block other due memberships.
  const due = rows.filter(row => row.status !== 'frozen' ||
    row.interval !== 'annual' && (row.resumesOn === null || row.resumesOn > row.nextDueOn));
  const dueOn = due[0]?.nextDueOn;
  if (!dueOn) return false;
  const previous = (await tx.select().from(invoices).where(and(eq(invoices.householdId, householdId),
    eq(invoices.kind, 'cycle'), eq(invoices.dueOn, dueOn))))[0];
  // A scheduled plan switch applies at the first cycle billed on or after its date, before that cycle is priced.
  const current = due.filter(row => row.nextDueOn === dueOn);
  for (const [index, row] of current.entries()) current[index] = await applyScheduledSwitch(tx, row, clock);
  const applied = await liveDiscounts(tx, current.map(row => row.id));
  const pricingSnapshot = await Promise.all(current.map(row => priced(tx, row, presentDiscount(applied.get(row.id)))));
  const result = calculateCycleInvoice({ ...await pricing(tx, home, gym.currency), dueOn, memberships: pricingSnapshot });
  if (!result.nextDueDates.length) return false;
  if (result.invoice) {
    const calculated = previous ? { ...result.invoice, kind: 'one_off' as const, periodStartsOn: null, periodEndsOn: null } : result.invoice;
    const late = holdLate && home.collection !== 'manual' && dueOn < addDays(today, -7);
    const invoiceId = await issue(tx, system(gym.gymId), clock, calculated, !!previous || late, pricingSnapshot);
    if (previous) await audit(tx, system(gym.gymId), clock, cycleConflictAction, 'invoice', invoiceId,
      { cycleInvoiceId: previous.id, dueOn, periodStartsOn: result.invoice.periodStartsOn, periodEndsOn: result.invoice.periodEndsOn });
  }
  for (const change of result.nextDueDates) {
    assertRevised(await tx.update(memberships).set({ nextDueOn: change.nextDueOn, revision: change.expectedRevision + 1 })
      .where(and(eq(memberships.id, change.membershipId), eq(memberships.revision, change.expectedRevision))).returning({ id: memberships.id }));
    if (!change.skipped && result.invoice && !change.prorated)
      await takeDiscountCycle(tx, system(gym.gymId), clock, change.membershipId);
    await audit(tx, system(gym.gymId), clock, 'billing.membership.period_advanced', 'membership', change.membershipId, change);
  }
  return true;
}
/** Inject into MembershipService.onAssigned; called inside its transaction, with no provider calls. */
export function assignmentInvoices(clock: Clock): NonNullable<MembershipOptions['onAssigned']> {
  return async (tx, context, membership, billing) => {
    const home = (await tx.select().from(households).where(eq(households.id, membership.householdId)))[0]!;
    const plan = (await tx.select().from(plans).where(eq(plans.id, membership.planId)))[0]!;
    const discount = priceDiscount(membership.discount);
    const terms = await pricing(tx, home, membership.currency);
    const input = { ...terms, membership, description: plan.name,
      ...(discount ? { discount } : {}),
      taxRates: billing.taxes, firstPeriod: billing.firstPeriod,
      ...(billing.annualAnchorOn === undefined ? {} : { annualAnchorOn: billing.annualAnchorOn }) };
    const first = calculateFirstPeriod(input);
    if (first.invoice) await issue(tx, context, clock, first.invoice);
    // A first period starting on its period boundary bills a full cycle, so it uses one like the cycle build does.
    if (first.invoice && first.billedDays === first.periodDays) await takeDiscountCycle(tx, context, clock, membership.id);
    if (billing.signupFeeCents > 0) await issue(tx, context, clock, calculateOneOffInvoice({
      householdId: home.id, currency: membership.currency, dueOn: membership.startsOn,
      charges: [{ kind: 'signup_fee', description: terms.text.t('billing/runner:signupFee', { plan: plan.name }),
        membershipId: membership.id, planId: membership.planId, amountCents: billing.signupFeeCents, currency: membership.currency,
        taxRates: billing.taxes }] }));
  };
}
