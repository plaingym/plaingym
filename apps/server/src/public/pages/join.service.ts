// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { forGym, auditEvents, households, householdUsers, invoices, members, memberships, plans, planTaxRates, signedLinks,
  paymentMethods, staffRoles, taxRates, uuidv7, writeAudit, revisionGuard, assertRevised, membershipDiscounts, invoiceLineItems,
  type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { normalizePhone } from '@plaingym/shared/phone';
import { auditSmsConsent, readPhoneCountry } from '../../areas/members/member-write.js';
import { clearSmsOptOut } from '../../areas/members/sms-opt-out.js';
import { localDate } from '@plaingym/shared/time';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { hasControlCharacter } from '../../lib/control-characters.js';
import { readPublicBranding } from './service.js';
import { logError, logInfo, logWarn } from '../../core/log.js';
import { createGymSettingsAccessor, readGymSettings } from '../../areas/settings/settings.js';
import { addsTaxOnTop } from '../../areas/billing/invoicing/adds-tax-on-top.js';
import { signedLinkWaiversComplete, type WaiversService } from '../../areas/waivers/waivers.js';
import { needsGuardian, validateSignatureImage } from '../../areas/waivers/snapshot.js';
import { createMembershipService, reconcileMemberStatus, type MembershipOptions } from '../../areas/billing/memberships.js';
import { parseSignatureImageKey } from '../../areas/waivers/signature-image-key.js';
import { recordLeadIntake } from '../../areas/leads/intake.js';
import { calculateCycleInvoice, calculateOneOffInvoice } from '../../areas/billing/invoicing/index.js';
import { invoiceText, issue, system } from '../../areas/billing/runner/store.js';
import { englishInvoiceText } from '../../areas/billing/invoicing/plan-change.js';
import type { CheckoutReturn, createSignedLinkCheckout } from '../../areas/billing/signed-link-checkout.js';
import { cardChargeIssue } from '@plaingym/shared/money';
import { createSignedLinksService } from '../../areas/links/service.js';
import { assertPortalLoginTarget, requestPortalConfirmation } from '../../areas/members/household-users.js';
import type { PortalInvitationService } from '../../areas/members/household-users.invitations.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import type { Uploads } from '../../infra/storage/index.js';
import type { Payments } from '../../infra/payments/index.js';
import { createJoinCleanup } from './join.cleanup.js';
import { joinSignInAttempts, joinSignInJob } from './join.jobs.js';
import { withJobTransaction, type Jobs } from '../../infra/jobs/index.js';
import { reservePublicIntake } from '../../core/rate-limit-intake.js';
import { createInvoiceTransitions } from '../../areas/billing/transitions/index.js';
import { joinAdmissionExpired } from './join.expiry.js';
import { liveDiscounts, priceDiscount, resolveDiscount, takeDiscountCycle, takeDiscountUses, type ResolvedDiscount } from '../../areas/billing/discounts/apply.js';
import { createContextTranslator } from '../../core/language.js';

// The visitor's language: refusals and page text. Invoice lines the join writes follow the gym's (`invoiceText`).
const t = createContextTranslator();
/** Fixed same-origin return pages, never request values. Checkout and its reservation last an hour. */
export const joinCheckoutFlow: CheckoutReturn = { successPath: '/join/return', cancelPath: '/join/cancelled', lifetimeMs: 60 * 60 * 1000 };
/** Join's form and admission bodies: a family's chosen PNG files (256 KB each) or dozens of drawn signatures. */
export const joinBodyBytes = 4 * 1024 * 1024;
const linkLifetimeMs = 24 * 60 * 60 * 1000, settled = ['processing', 'paid', 'partially_refunded', 'refunded'];
// Join records are audits on the new household: identifiers only, never contact details.
// `discountId` is the discount a code named at admission; older admissions have none.
const admitted = z.strictObject({ planId: c.idSchema, joinedOn: c.dateSchema, memberIds: z.array(c.idSchema), membershipIds: z.array(c.idSchema),
  smsNoticesConsent: z.boolean().optional().default(false), smsAnnouncementsConsent: z.boolean().optional().default(false),
  discountId: c.idSchema.optional() });
const received = admitted.extend({ linkId: c.idSchema, invoiceId: c.idSchema });
/** The uses a join took, written in the transaction that took them and assigned its memberships, so a replay takes none. */
const discounted = z.strictObject({ discountId: c.idSchema, uses: z.int32().positive(), membershipIds: z.array(c.idSchema) });
/** Every refused code (unknown, malformed, without a code, off, ended, used up, another plan, too few uses) gets this one answer. */
function codeRefused(): never { throw new AppError('invalid_request', t('public/join:codeRefused'), { reason: ['code_refused'] }); }
const isRefusal = (error: unknown) => error instanceof AppError && error.details?.reason?.[0] === 'discount_unknown';
const invoiced = z.strictObject({ invoiceId: c.idSchema, next: z.array(z.strictObject({ membershipId: c.idSchema, nextDueOn: c.dateSchema })) });
// Audit records outlive the code that wrote them; writes below still use the strict schemas.
const admittedRead = admitted.strip();
const receivedRead = received.strip();
const discountedRead = discounted.strip();
const invoicedRead = invoiced.strip().extend({ next: z.array(invoiced.shape.next.element.strip()) });
const assignmentBillingRead = z.object({ billing: z.object({ description: z.string().optional(),
  currency: c.currencySchema, signupFeeCents: z.int32().nonnegative(),
  taxes: z.array(z.object({ id: c.idSchema, name: z.string(), rateMillionths: z.int32().nonnegative(), inclusive: z.boolean() })) }) });
/** Strict producer schemas for the replayable audit records. */
export const joinRecordWriteSchemas = { admitted, received, discounted, invoiced };
export interface JoinInvoice { amountCents: number; currency: string; lines: { description: string; amountCents: number }[] }
/** A join is `ended` once it has completed and none of its memberships is live or pending any more:
 * every row is cancelled, or the rows are gone. A join that has yet to settle is `closed` when its
 * invoice is voided or its link is revoked. */
export type JoinState = { status: 'missing' | 'closed' | 'ended' } | { status: 'pending' | 'active' | 'manual'; householdId: string; cardOnly?: boolean; processing?: boolean };

export interface JoinOptions {
  scope?: typeof forGym;
  clock?: Clock;
  waivers: Pick<WaiversService, 'listTemplates' | 'uploadSignature' | 'sign'>;
  /** The signed-link Checkout service whose sessions the webhook records and completes. */
  checkout: Pick<ReturnType<typeof createSignedLinkCheckout>, 'start'>;
  /** Checked with the billing switch before any household or Checkout session is created. */
  paymentsConfigured(gymId: string): Promise<boolean>;
  /** The runtime's portal invitation service: its login-link sender and password-mode rule. */
  invitations: Pick<PortalInvitationService, 'accept' | 'passwordRequired'>;
  /** `refusesAddress` is checked with the applicant fields, so a refused address is refused before anything is written. */
  accounts: Pick<AccountService, 'provisionUser' | 'refusesAddress'>;
  /** The queue for the passwordless sign-in job, which sends the link after the request answers. */
  jobs: Pick<Jobs, 'enqueue'>;
  invitationStore?: Pick<ReturnType<typeof createPortalInvitationStore>, 'issue'>;
  /** Builds the lifecycle with the supplied scope, including inside the discounted join's transaction. */
  memberships?: (scope: typeof forGym) => Pick<ReturnType<typeof createMembershipService>, 'assign' | 'get' | 'update' | 'activate'>;
  /** Without `memberships`: queues the notices of waitlist places an activation fills. */
  promotionNotices?: MembershipOptions['promotionNotices'];
  links?: Pick<ReturnType<typeof createSignedLinksService>, 'create' | 'revoke'>;
  uploadsFor?(gymId: string): Promise<Uploads>;
  /** The runtime's payments resolver: the nightly cleanup confirms an unpaid join's Checkout sessions closed before voiding it. */
  paymentsFor?(gymId: string): Promise<Payments | null>;
}
function missing(): never { throw new AppError('not_found', 'Join not found'); }
function unavailable(): never { throw new AppError('unavailable', 'Online joining is not available'); }
function invalid(message: string): never { throw new AppError('invalid_request', message); }
function changed(): never { throw new AppError('conflict', 'Review the current membership and waivers before submitting'); }
const snapshot = ({ gymId: _gymId, anniversaryOn: _anniversaryOn, switchOverrideReason: _reason, scheduledOrigin: _origin, ...row }: typeof memberships.$inferSelect) =>
  c.membershipSchema.parse({ ...row,
  createdAt: row.createdAt.toISOString(), frozenAt: row.frozenAt?.toISOString() ?? null, cancelledAt: row.cancelledAt?.toISOString() ?? null });
const plan = (row: typeof plans.$inferSelect, plusTax: boolean) => c.publicPlanSchema.parse({ id: row.id, name: row.name, amountCents: row.amountCents,
  currency: row.currency, interval: row.interval, plusTax, signupFeeCents: row.signupFeeCents, trialDays: row.trialDays,
  commitmentMonths: row.commitmentMonths, revision: row.revision });
/**
 * The plans among `ids` that invoicing adds tax to: an attached rate that is exclusive and above zero. Every
 * attached rate counts, archived or not, as the join and cycle invoices read `plan_tax_rates` without filtering
 * them. The first period and the sign-up fee share these rates.
 */
async function plansPlusTax(tx: Transaction, ids: readonly string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await tx.selectDistinct({ planId: planTaxRates.planId }).from(planTaxRates)
    .innerJoin(taxRates, eq(taxRates.id, planTaxRates.taxRateId))
    .where(and(inArray(planTaxRates.planId, [...ids]), addsTaxOnTop));
  return new Set(rows.map(row => row.planId));
}
/** Active plans in the gym's currency, including trials and free plans. */
const joinable = (currency: string) => and(eq(plans.active, true), eq(plans.currency, currency));
async function recorded<T extends z.ZodType>(tx: Transaction, action: string, householdId: string, schema: T): Promise<z.infer<T> | null> {
  const [row] = await tx.select({ after: auditEvents.after }).from(auditEvents)
    .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, householdId))).limit(1);
  return row ? schema.parse(row.after) : null;
}
const marked = async (tx: Transaction, action: string, householdId: string) => (await tx.select({ id: auditEvents.id }).from(auditEvents)
  .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, householdId))).limit(1)).length > 0;
/** A completed join by the memberships it recorded that still exist (a removed row never leaves the join confirming):
 * a live one, or a pending one with a settled bill, is `active`; none pending is `ended`; otherwise `null` (still confirming). */
async function completedStatus(tx: Transaction, householdId: string, record: { membershipIds: readonly string[] }, bill: { status: string }): Promise<'active' | 'ended' | null> {
  const rows = await tx.select({ status: memberships.status }).from(memberships)
    .where(and(eq(memberships.householdId, householdId), inArray(memberships.id, [...record.membershipIds])));
  if (rows.some(row => row.status === 'trial' || row.status === 'active' || row.status === 'frozen')) return 'active';
  if (rows.some(row => row.status === 'pending')) return settled.includes(bill.status) ? 'active' : null;
  return 'ended';
}

export interface JoinFieldProblem { path: (string | number)[]; kind: 'field' | 'birthDate' | 'guardian' }
/**
 * The service and native form use the same applicant and signer rules, including field locations. `refusesEmail` is the
 * gym's rule for a login's address (`AccountService.refusesAddress`): a refused contact address is an invalid one.
 */
export function joinFieldProblems(contact: c.PublicContact,
  people: readonly { member: c.PublicApplicant; signatures: readonly { signer: c.WaiverSigner }[] }[], now: Date, timezone: string,
  refusesEmail?: (email: string) => boolean): JoinFieldProblem[] {
  const problems: JoinFieldProblem[] = [], today = localDate(now, timezone);
  const bound = (value: string | undefined, max: number, path: (string | number)[]) => {
    if ((value?.trim().length ?? 0) > max || hasControlCharacter(value ?? '')) problems.push({ path, kind: 'field' });
  };
  bound(contact.name, 200, ['contact', 'name']);
  const before = problems.length;
  bound(contact.email, 254, ['contact', 'email']);
  if (problems.length === before && refusesEmail?.(contact.email)) problems.push({ path: ['contact', 'email'], kind: 'field' });
  bound(contact.phone, 100, ['contact', 'phone']);
  people.forEach(({ member, signatures }, i) => {
    const prefix = ['members', i];
    bound(member.firstName, 200, [...prefix, 'member', 'firstName']); bound(member.lastName, 200, [...prefix, 'member', 'lastName']);
    const dated = c.dateSchema.safeParse(member.dateOfBirth).success;
    if (dated && (member.dateOfBirth > today || member.dateOfBirth < c.earliestBirthDate))
      problems.push({ path: [...prefix, 'member', 'dateOfBirth'], kind: 'birthDate' });
    signatures.forEach(({ signer }, j) => {
      const path = [...prefix, 'signatures', j, 'signer'];
      bound(signer.name, 200, [...path, 'name']);
      if (signer.kind === 'guardian') bound(signer.relationship, 100, [...path, 'relationship']);
      if (dated && needsGuardian(member.dateOfBirth, now, timezone) && signer.kind !== 'guardian') problems.push({ path, kind: 'guardian' });
    });
  });
  return problems;
}

export function createJoinService(options: JoinOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = (gymId: string) => scope(gymId, tx => readGymSettings(tx, gymId));
  // No assignment callback: the join issues one first invoice with every first period and sign-up fee.
  const membershipService = options.memberships ?? ((scope: typeof forGym) => createMembershipService({ scope, clock, settings: createGymSettingsAccessor({ scope, clock }),
    promotionNotices: options.promotionNotices }));
  const lifecycle = membershipService(scope);
  const links = options.links ?? createSignedLinksService({ scope, clock, allowZeroInvoices: true });
  const store = options.invitationStore ?? createPortalInvitationStore();
  const transitions = createInvoiceTransitions({ scope, clock });
  const cleanup = createJoinCleanup({ scope, clock, uploadsFor: gymId => {
    if (!options.uploadsFor) unavailable();
    return options.uploadsFor(gymId);
  }, ...(options.paymentsFor ? { paymentsFor: options.paymentsFor } : {}) });
  const audit = (tx: Transaction, gymId: string, action: string, targetType: string, targetId: string, after?: unknown, before?: unknown) =>
    writeAudit(tx, { gymId, actorKind: 'system', action, targetType, targetId, occurredAt: clock.now(),
      ...(after === undefined ? {} : { after }), ...(before === undefined ? {} : { before }) });

  const refusesEmail = (gymId: string) => (email: string) => options.accounts.refusesAddress(gymId, email);
  function validateFields(gymId: string, contact: c.PublicContact, people: Parameters<typeof joinFieldProblems>[1], timezone: string) {
    const problems = joinFieldProblems(contact, people, clock.now(), timezone, refusesEmail(gymId));
    if (problems.length) throw new AppError('invalid_request', 'Invalid applicant or signer', { fields: problems.map(p => p.path.join('.')) });
  }
  /** The plan row when it can be paid for online; a submission needs no tax lookup. */
  async function joinableRow(gymId: string, planId: string) {
    return scope(gymId, async tx => joinableIn(tx, (await readGymSettings(tx, gymId)).currency, planId));
  }
  async function joinableIn(tx: Transaction, currency: string, planId: string) {
    const [row] = await tx.select().from(plans).where(and(eq(plans.id, planId), joinable(currency)));
    return row ?? missing();
  }
  /** The plan as the join page shows it, with whether invoicing adds tax on top; the currency, the plan and its rates are read in one transaction. */
  async function joinablePlan(gymId: string, planId: string) {
    return scope(gymId, async tx => {
      const gym = await readGymSettings(tx, gymId);
      const row = await joinableIn(tx, gym.currency, planId);
      return plan(row, (await plansPlusTax(tx, [row.id])).has(row.id));
    });
  }
  /** Billing on, a payment provider, and one to eight current documents, all before anything is written. */
  async function ready(gymId: string) {
    if (!(await settings(gymId)).billingEnabled) unavailable();
    let payments: boolean;
    try { payments = await options.paymentsConfigured(gymId); }
    catch (error) {
      logWarn('join.payments_read_failed', { gymId, error: error instanceof Error ? error.name : typeof error });
      throw new AppError('unavailable', 'Online joining is not available', { reason: ['payments_read_failed'] });
    }
    if (!payments) unavailable();
    const page = await options.waivers.listTemplates(gymId, { limit: 100, offset: 0 });
    if (!page.data.length || page.pagination.total > c.maxJoinDocuments) unavailable();
    return page.data;
  }
  function current(templates: readonly c.WaiverTemplate[], accepted: readonly { templateId: string; templateVersion: number }[]) {
    if (accepted.length !== templates.length || templates.some(tp => !accepted.some(a => a.templateId === tp.id && a.templateVersion === tp.version))) changed();
  }
  /** The private image keys name the admitted members; the submission must repeat exactly what was admitted. */
  async function admission(gymId: string, input: c.PublicJoinRequest) {
    const ids = input.members.map(m => {
      const owners = new Set(m.waivers.map(w => { const key = parseSignatureImageKey(w.signatureImageKey); return key?.gymId === gymId ? key.memberId : undefined; }));
      const [id] = owners;
      return owners.size === 1 && id && c.idSchema.safeParse(id).success ? id : missing();
    });
    if (new Set(ids).size !== ids.length) missing();
    return scope(gymId, async tx => {
      const people = await tx.select().from(members).where(inArray(members.id, ids));
      const householdId = people[0]?.householdId;
      if (people.length !== ids.length || !householdId || people.some(p => p.householdId !== householdId)) missing();
      const [home] = await tx.select().from(households).where(eq(households.id, householdId));
      const record = await recorded(tx, 'public.join.admitted', householdId, admittedRead);
      // A leaked staff image key cannot enroll, edit, or sign for an existing member.
      if (!home || !record || record.planId !== input.planId || record.memberIds.length !== ids.length || home.email !== input.contact.email
        || record.smsNoticesConsent !== input.smsNoticesConsent || record.smsAnnouncementsConsent !== input.smsAnnouncementsConsent
        || home.name !== input.contact.name || home.phone !== (input.contact.phone ?? null) || !isDeepStrictEqual(c.readHouseholdAddress(home.address), input.contact.address ?? {})) missing();
      // A submitted join replays even after its memberships were frozen or cancelled.
      const replay = await marked(tx, 'public.join.received', householdId);
      const joined = replay ? await tx.select({ id: memberships.id, status: memberships.status }).from(memberships)
        .where(inArray(memberships.id, record.membershipIds)) : [];
      const membershipIds = ids.map((id, i) => {
        const index = record.memberIds.indexOf(id), person = people.find(p => p.id === id)!, requested = input.members[i]!.member;
        const statusAllowed = ['prospect', 'trial', 'active'].includes(person.status)
          || replay && ['frozen', 'cancelled'].includes(person.status) && joined.some(m => m.id === record.membershipIds[index] && m.status === person.status);
        if (index < 0 || person.anonymizedAt || !statusAllowed || person.firstName !== requested.firstName
          || person.lastName !== requested.lastName || person.dateOfBirth !== requested.dateOfBirth) missing();
        return record.membershipIds[index]!;
      });
      return { householdId, memberIds: ids, membershipIds, joinedOn: record.joinedOn, discountId: record.discountId };
    });
  }
  /** The discount a code names for this plan with a use for each of `count` people, under its row lock. Every refusal is the neutral one. */
  async function checkCode(tx: Transaction, code: string, planId: string, count: number, timezone: string): Promise<ResolvedDiscount> {
    // The lookup reads only this gym's discounts (row-level security), by code: a discount without one is never found.
    if (!c.membershipDiscountSelectionSchema.safeParse({ code }).success) codeRefused();
    let resolved: ResolvedDiscount;
    try { resolved = await resolveDiscount(tx, { code }, { planIds: [planId], timezone, clock, audience: 'public' }); }
    catch (error) { if (isRefusal(error)) codeRefused(); throw error; }
    if (resolved.row.maxUses !== null && resolved.row.maxUses - resolved.row.uses < count) codeRefused();
    return resolved;
  }
  /**
   * Takes every use the join needs under the discount's row lock, assigns its memberships with the discount and records the
   * uses, in one transaction: all of them or none. A replay finds the record and takes nothing.
   */
  async function assignDiscounted(gymId: string, row: typeof plans.$inferSelect, found: Awaited<ReturnType<typeof admission>>, code: string | undefined) {
    return scope(gymId, async tx => {
      const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, found.householdId)).for('update');
      if (!home || await marked(tx, 'public.join.cleanup.started', home.id)) missing();
      if (await recorded(tx, 'public.join.discounted', home.id, discountedRead))
        return invoice(gymId, home.id, row, found.membershipIds, found.joinedOn, tx);
      if (!code || !found.discountId) codeRefused();
      const gym = await readGymSettings(tx, gymId), count = found.memberIds.length;
      const resolved = await checkCode(tx, code, row.id, count, gym.timezone);
      if (resolved.row.id !== found.discountId) codeRefused();
      try { await takeDiscountUses(tx, system(gymId), clock, resolved, count); }
      catch (error) { if (isRefusal(error)) codeRefused(); throw error; }
      // The membership service runs in this transaction, so the uses, the memberships and their discounts commit together.
      const within = membershipService(async (_gymId, work) => work(tx));
      for (const [i, memberId] of found.memberIds.entries())
        await within.assign(system(gymId), { id: found.membershipIds[i]!, householdId: home.id, memberId, planId: row.id, startsOn: found.joinedOn,
          nextDueOn: found.joinedOn, initialStatus: 'pending', firstPeriod: 'next_billing_date', discount: { discountId: resolved.row.id }, discountUseTaken: true });
      await audit(tx, gymId, 'public.join.discounted', 'household', home.id,
        discounted.parse({ discountId: resolved.row.id, uses: count, membershipIds: found.membershipIds }));
      // A conflict issuing the invoice must roll back the reservation too: a browser retry may admit a new household.
      return invoice(gymId, home.id, row, found.membershipIds, found.joinedOn, tx);
    });
  }
  /** The first period of every membership and the sign-up fees, as the new household's first cycle. */
  async function invoice(gymId: string, householdId: string, row: typeof plans.$inferSelect, membershipIds: readonly string[], today: string, transaction?: Transaction) {
    const within: typeof forGym = transaction ? async (_gymId, work) => work(transaction) : scope;
    return within(gymId, async tx => {
      const [home] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
      if (!home) missing();
      const previous = await recorded(tx, 'public.join.invoiced', householdId, invoicedRead);
      if (previous) return previous;
      const rows = await tx.select().from(memberships).where(inArray(memberships.id, [...membershipIds])).for('update');
      if (rows.length !== membershipIds.length
        || rows.some(r => r.householdId !== home.id || r.status !== 'pending' || r.startsOn !== today || r.nextDueOn !== (r.trialEndsOn ?? today))) changed();
      // Assignment fixes the trial dates, even if the plan changed since admission or changes again now.
      const trialEndsOn = rows[0]!.trialEndsOn, billingDay = Number((trialEndsOn ?? today).slice(8));
      if (rows.some(r => r.trialEndsOn !== trialEndsOn)) changed();
      if (home.billingDay !== billingDay) {
        // Admission set the join day; another day means staff chose one. Unrelated household edits don't block the join.
        if (home.billingDay !== Number(today.slice(8))) changed();
        const guard = revisionGuard(households.revision, home.revision);
        assertRevised(await tx.update(households).set({ billingDay, revision: guard.next })
          .where(and(eq(households.id, home.id), guard.matches)).returning({ id: households.id }));
        await audit(tx, gymId, 'billing.household.anchor_set', 'household', home.id,
          { billingDay, revision: home.revision + 1 }, { billingDay: home.billingDay, revision: home.revision });
      }
      const assigned = await recorded(tx, 'billing.membership.assigned', membershipIds[0]!, assignmentBillingRead);
      if (!assigned) changed();
      const { currency, signupFeeCents, taxes } = assigned.billing;
      const description = assigned.billing.description ?? row.name;
      // A code's discount was applied at assignment: its locked-in terms price the first period, and its fee waiver drops that
      // membership's sign-up fee. A waiver-only application ends at assignment, so the first application of each counts.
      const applications = new Map<string, typeof membershipDiscounts.$inferSelect>();
      if (await recorded(tx, 'public.join.discounted', home.id, discountedRead)) for (const applied of await tx.select().from(membershipDiscounts).where(inArray(membershipDiscounts.membershipId, [...membershipIds]))
        .orderBy(asc(membershipDiscounts.appliedAt), asc(membershipDiscounts.id))) if (!applications.has(applied.membershipId)) applications.set(applied.membershipId, applied);
      const price = (id: string) => {
        const applied = applications.get(id), discount = applied && applied.endedAt === null ? priceDiscount(applied) : undefined;
        return discount ? { discount } : {};
      };
      // Priced as the runner prices an active membership on its due date; the memberships stay pending until it is paid.
      // Its lines are written in the gym's language, as the runner writes the household's later invoices.
      const text = await invoiceText(tx, gymId);
      const cycle = trialEndsOn !== null ? null : calculateCycleInvoice({ householdId: home.id, currency, billingDay, familyDiscountBasisPoints: home.familyDiscountBasisPoints,
        discountDescription: text.t('billing/runner:familyDiscount'), dueOn: today, memberships: rows.map(r => ({ membership: { ...snapshot(r), status: 'active' as const },
          description, taxRates: taxes, ...price(r.id), ...(r.anniversaryOn === null ? {} : { annualAnchorOn: r.anniversaryOn }) })) });
      if (cycle && !cycle.invoice) changed();
      const charged = rows.filter(r => !applications.get(r.id)?.waivesSignupFee);
      const fees = signupFeeCents > 0 && charged.length ? calculateOneOffInvoice({ householdId: home.id, currency, dueOn: today, charges: charged.map(r => ({
        kind: 'signup_fee' as const, description: text.t('billing/runner:signupFee', { plan: description }), membershipId: r.id, planId: r.planId,
        amountCents: signupFeeCents, currency, taxRates: taxes })) }) : null;
      // A trial owes only its sign-up fee now; its first full period is due when the trial ends.
      // Trial invoices have no membership lines: the generic paid-invoice effect would activate trials early.
      const base = cycle?.invoice ?? { householdId: home.id, currency, kind: 'cycle' as const, dueOn: today,
        periodStartsOn: today, periodEndsOn: trialEndsOn!, amountCents: 0,
        lineItems: [] };
      const invoiceId = await issue(tx, system(gymId), clock, { ...base,
        amountCents: base.amountCents + (fees?.amountCents ?? 0), lineItems: [...base.lineItems, ...(fees?.lineItems ?? [])] });
      // The first cycle is a full period, so a once or cycles discount uses one cycle here, once (the record below ends replays). A trial uses none.
      if (cycle) for (const id of applications.keys()) await takeDiscountCycle(tx, system(gymId), clock, id);
      const result = invoiced.parse({ invoiceId, next: trialEndsOn !== null ? [] : cycle!.nextDueDates.map(d => ({ membershipId: d.membershipId, nextDueOn: d.nextDueOn })) });
      await audit(tx, gymId, 'public.join.invoiced', 'household', home.id, result);
      return result;
    });
  }
  /** A payer invitation for the household's own address. It grants nothing until accepted with that account's proof. */
  async function invite(gymId: string, householdId: string, email: string, name: string) {
    let result = { status: 'refused' } as { status: 'invited'; token: string } | { status: 'linked' | 'refused' };
    // An address the gym refuses for a login (changed on the household since the join) gets no login: nothing is invited.
    if (options.accounts.refusesAddress(gymId, email)) return result;
    await options.accounts.provisionUser(gymId, email, name, clock, async (tx, userId) => {
      // Staff identities are never claimed through a member invitation.
      if ((await tx.select({ id: staffRoles.id }).from(staffRoles).where(eq(staffRoles.userId, userId)).limit(1)).length) {
        await audit(tx, gymId, 'household_user.invite_refused', 'household', householdId, { reason: 'staff_identity' });
        result = { status: 'refused' };
        return;
      }
      await assertPortalLoginTarget(tx, householdId, null, 'payer', clock);
      if ((await tx.select({ id: householdUsers.id }).from(householdUsers).where(and(eq(householdUsers.householdId, householdId),
        eq(householdUsers.userId, userId)))).length) { result = { status: 'linked' }; return; }
      const issued = await store.issue(tx, gymId, { userId, householdId, scope: 'payer', memberId: null }, clock);
      await audit(tx, gymId, 'household_user.invited', 'household', householdId, { userId, scope: 'payer', memberId: null });
      result = { status: 'invited', token: issued.token };
    });
    return result;
  }
  /** Passwordless: a login link to the address entered. The payer login is created on its callback, for the user it names.
   * The job checks again when it runs (each retry too): password mode, a join no longer active, or a household or address
   * that's gone sends nothing and logs the skip. The completion ran passwordless, so in password mode a join still active
   * with an address asks staff to confirm it instead, as a completion in password mode does. */
  async function signIn(gymId: string, householdId: string) {
    const skipped = (reason: 'password_mode' | 'not_active' | 'missing') => { logInfo('public.join.sign_in_skipped', { gymId, householdId, reason }); };
    const password = await options.invitations.passwordRequired(gymId);
    const found = await scope(gymId, async tx => {
      const [home] = await tx.select({ email: households.email, name: households.name }).from(households).where(eq(households.id, householdId));
      if (!home?.email) return 'missing' as const;
      const record = await recorded(tx, 'public.join.received', householdId, receivedRead);
      if (!record || !await marked(tx, 'public.join.completed', householdId)) return 'not_active' as const;
      const [bill] = await tx.select({ status: invoices.status }).from(invoices)
        .where(and(eq(invoices.id, record.invoiceId), eq(invoices.householdId, householdId)));
      if (!bill || await completedStatus(tx, householdId, record, bill) !== 'active') return 'not_active' as const;
      if (password) { await requestPortalConfirmation(tx, gymId, householdId, clock); return 'password_mode' as const; }
      return { email: home.email, name: home.name };
    });
    if (password) return skipped('password_mode');
    if (typeof found === 'string') return skipped(found);
    const invitation = await invite(gymId, householdId, found.email, found.name);
    // The sign-in email is the new member's welcome: its sender writes it in their language.
    if (invitation.status === 'invited') await options.invitations.accept(gymId, { token: invitation.token }, clock);
    if (invitation.status === 'refused') logWarn('public.join.sign_in_refused', { gymId, householdId });
  }
  /** Every passwordless sign-in leaves the request through this job, so a staff and an ordinary address answer after the same work. */
  const signInJob = (gymId: string, timezone: string, householdId: string, key: string) => ({ name: joinSignInJob, payload: { householdId },
    options: { gymId, timezone, idempotencyKey: `join-sign-in:${householdId}:${key}`, maxAttempts: joinSignInAttempts } });
  /** Once the join's invoice is paid, the joined prospects become trial or active members and the join completes, once.
   * Passwordless, the payer's sign-in link is queued with it; in password mode the address awaits staff confirmation. */
  async function complete(gymId: string, find: (tx: Transaction) => Promise<{ householdId: string; invoiceId?: string } | undefined>) {
    // Every paid invoice and link-tagged Checkout reaches this: one short read, and only an unfinished join goes on.
    const join = await scope(gymId, async tx => {
      const found = await find(tx), record = found ? await recorded(tx, 'public.join.received', found.householdId, receivedRead) : null;
      if (!found || !record || (found.invoiceId && record.invoiceId !== found.invoiceId) || await marked(tx, 'public.join.completed', found.householdId)) return null;
      const [invoice] = await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, record.invoiceId));
      return { id: found.householdId, pendingDebit: invoice?.status === 'processing' ? record.membershipIds : [] };
    });
    if (!join) return;
    const householdId = join.id;
    for (const id of join.pendingDebit) {
      const membership = await lifecycle.get(gymId, id);
      if (membership.householdId !== householdId) throw new Error('Join membership household mismatch');
      if (membership.status === 'pending' && !membership.trialEndsOn) {
        try { await lifecycle.activate(system(gymId), { membershipId: id, revision: membership.revision }); }
        catch (error) { if (!(error instanceof AppError && error.code === 'conflict') || (await lifecycle.get(gymId, id)).status === 'pending') throw error; }
      }
    }
    const passwordMode = await options.invitations.passwordRequired(gymId);
    await withJobTransaction(scope, gymId, async transaction => {
      const { tx } = transaction;
      await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
      const record = await recorded(tx, 'public.join.received', householdId, receivedRead);
      if (!record) return;
      const [bill] = await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, record.invoiceId));
      if (!bill || !settled.includes(bill.status) || await marked(tx, 'public.join.completed', householdId)) return;
      const joinedMemberships = await tx.select().from(memberships).where(and(eq(memberships.householdId, householdId),
        inArray(memberships.id, record.membershipIds))).for('update');
      // Joining keeps trials pending until payment/card setup is recorded. Start the trial atomically with completion.
      for (const membership of joinedMemberships) {
        if (membership.status !== 'pending' || !membership.trialEndsOn) continue;
        const guard = revisionGuard(memberships.revision, membership.revision);
        assertRevised(await tx.update(memberships).set({ status: 'trial', revision: guard.next })
          .where(and(eq(memberships.id, membership.id), guard.matches)).returning({ id: memberships.id }));
        await audit(tx, gymId, 'public.join.trial_started', 'membership', membership.id, { status: 'trial', revision: membership.revision + 1 },
          { status: membership.status, revision: membership.revision });
      }
      for (const membership of joinedMemberships) {
        await reconcileMemberStatus(tx, system(gymId), clock, membership.memberId, membership.id, 'public.join.completed');
      }
      await audit(tx, gymId, 'public.join.completed', 'household', householdId);
      // No mail proves the address in password mode: staff check the person, then issue a printed invitation.
      if (passwordMode) { await requestPortalConfirmation(tx, gymId, householdId, clock); return; }
      // Queued with the completion, once; a failed delivery retries in the job and never fails the payment.
      const job = signInJob(gymId, (await readGymSettings(tx, gymId)).timezone, householdId, 'completed');
      await options.jobs.enqueue(job.name, job.payload, job.options, transaction);
    });
  }
  async function settleFree(gymId: string, householdId: string) {
    const saved = await scope(gymId, async tx => {
      const record = await recorded(tx, 'public.join.received', householdId, receivedRead);
      if (!record) return null;
      const [bill] = await tx.select().from(invoices).where(eq(invoices.id, record.invoiceId));
      if (!bill || bill.amountCents !== 0 || bill.status === 'void') return null;
      const [link] = await tx.select().from(signedLinks).where(eq(signedLinks.id, record.linkId));
      if (!link || link.revokedAt) return null;
      if (link.purpose === 'update_card') {
        if (!link.usedAt || !(await tx.select({ id: paymentMethods.id }).from(paymentMethods)
          .where(and(eq(paymentMethods.householdId, householdId), isNull(paymentMethods.revokedAt))).limit(1)).length) return null;
      }
      return record;
    });
    if (!saved) return;
    await transitions.settleZero(system(gymId), { invoiceId: saved.invoiceId });
    for (const id of saved.membershipIds) {
      const membership = await lifecycle.get(gymId, id);
      if (membership.status === 'pending' && !membership.trialEndsOn) {
        try { await lifecycle.activate(system(gymId), { membershipId: id, revision: membership.revision }); }
        catch (error) { if (!(error instanceof AppError && error.code === 'conflict') || (await lifecycle.get(gymId, id)).status === 'pending') throw error; }
      }
    }
    await complete(gymId, async () => ({ householdId, invoiceId: saved.invoiceId }));
  }
  const service = {
    cleanup,
    ready, joinablePlan,
    passwordMode: (gymId: string) => options.invitations.passwordRequired(gymId),
    async plans(gymId: string, query: c.Pagination) {
      return scope(gymId, async tx => {
        const where = joinable((await readGymSettings(tx, gymId)).currency), total = await tx.$count(plans, where);
        const rows = await tx.select().from(plans).where(where).orderBy(asc(plans.name), asc(plans.id)).limit(query.limit).offset(query.offset);
        const taxed = await plansPlusTax(tx, rows.map(row => row.id));
        return c.publicPlanListResponseSchema.parse({ data: rows.map(row => plan(row, taxed.has(row.id))), pagination: { ...query, total } });
      });
    },
    /** The applicant fields' rule for the contact address, for the native form's own check (`readJoinForm`). */
    refusesEmail,
    async branding(gymId: string) {
      return scope(gymId, tx => readPublicBranding(tx, gymId));
    },
    /** Creates the new household and its prospects, then stores each validated signature image. Never looks up an address.
     * `language` is the one the visitor chose, saved on each new member; none follows the gym's. */
    async admit(gymId: string, body: unknown, timezone: string, preparedTemplates?: readonly c.WaiverTemplate[], language: string | null = null) {
      const input = c.joinAdmissionSchema.parse(body);
      validateFields(gymId, input.contact, input.members, timezone);
      const country = await readPhoneCountry([input.contact.phone], async () => (await settings(gymId)).address.country);
      const phoneE164 = normalizePhone(input.contact.phone, country);
      if ((input.smsNoticesConsent || input.smsAnnouncementsConsent) && !phoneE164)
        throw new AppError('invalid_request', t('public/join:smsPhoneRequired'), { reason: ['sms_phone_required'] });
      await joinableRow(gymId, input.planId);
      const templates = preparedTemplates ?? await ready(gymId);
      input.members.forEach(m => current(templates, m.signatures));
      const images = input.members.map(m => m.signatures.map(s => Buffer.from(s.pngBase64, 'base64')));
      images.flat().forEach(validateSignatureImage);
      const today = localDate(clock.now(), timezone), code = input.code || undefined;
      // Complete validation before taking any of the gym's admission or image allowance.
      const discountId = code === undefined ? undefined : await scope(gymId, async tx =>
        (await checkCode(tx, code, input.planId, input.members.length, timezone)).row.id);
      await reservePublicIntake({ gymId, timezone, now: clock.now().getTime(), participants: input.members.length,
        signatureBytes: images.flat().reduce((total, image) => total + image.length, 0) });
      const memberIds = await scope(gymId, async tx => {
        // Code uses are taken only at submission.
        const now = clock.now(), householdId = uuidv7(now.getTime()), ids = input.members.map(() => uuidv7(now.getTime()));
        const notices = { smsNoticesConsentAt: input.smsNoticesConsent ? now : null, smsNoticesConsentSource: input.smsNoticesConsent ? 'join' : null };
        const announcements = { smsAnnouncementsConsentAt: input.smsAnnouncementsConsent ? now : null, smsAnnouncementsConsentSource: input.smsAnnouncementsConsent ? 'join' : null };
        await tx.insert(households).values({ id: householdId, gymId, name: input.contact.name, email: input.contact.email,
          phoneE164, ...notices,
          phone: input.contact.phone ?? null, address: input.contact.address ?? {}, billingDay: Number(today.slice(8)), createdAt: now });
        await tx.insert(members).values(input.members.map((m, i) => ({ id: ids[i]!, gymId, householdId, ...m.member,
          phone: input.contact.phone ?? null, phoneE164, ...notices, ...announcements,
          email: input.contact.email, language, status: 'prospect', createdAt: now })));
        if (input.smsNoticesConsent || input.smsAnnouncementsConsent) await clearSmsOptOut(tx, phoneE164);
        await audit(tx, gymId, 'household.created', 'household', householdId);
        const context = system(gymId), off = { at: null, source: null };
        if (input.smsNoticesConsent) await auditSmsConsent(tx, context, 'household', householdId, 'notices', off, { at: now, source: 'join' }, 'join', now);
        for (const id of ids) {
          if (input.smsNoticesConsent) await auditSmsConsent(tx, context, 'member', id, 'notices', off, { at: now, source: 'join' }, 'join', now);
          if (input.smsAnnouncementsConsent) await auditSmsConsent(tx, context, 'member', id, 'announcements', off, { at: now, source: 'join' }, 'join', now);
        }
        // The join date is fixed here, so a submission retried after midnight repeats the same memberships.
        await audit(tx, gymId, 'public.join.admitted', 'household', householdId,
          admitted.parse({ planId: input.planId, joinedOn: today, memberIds: ids, membershipIds: ids.map(() => uuidv7(now.getTime())),
            smsNoticesConsent: input.smsNoticesConsent, smsAnnouncementsConsent: input.smsAnnouncementsConsent,
            ...(discountId === undefined ? {} : { discountId }) }));
        return { ids, householdId };
      });
      const data = [];
      const uploaded: string[] = [];
      try {
        for (const [i, person] of input.members.entries()) {
          const stored = [];
          for (const [j, accepted] of person.signatures.entries()) {
            const image = await options.waivers.uploadSignature(system(gymId), memberIds.ids[i]!, images[i]![j]!);
            uploaded.push(image.signatureImageKey);
            stored.push({ templateId: accepted.templateId, templateVersion: accepted.templateVersion, ...image });
          }
          data.push(stored);
        }
        await scope(gymId, async tx => {
          const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, memberIds.householdId)).for('update');
          if (!home || await marked(tx, 'public.join.cleanup.started', home.id)) missing();
        });
        return c.joinAdmissionResponseSchema.parse({ data });
      } catch (error) {
        // Best effort: the caller sees the original error, and the daily cleanup retries what fails here.
        if (options.uploadsFor) {
          try {
            const uploads = await options.uploadsFor(gymId);
            for (const key of uploaded) await uploads.markDeleted(key);
          } catch (failure) { logError('public.join.admit_cleanup_failed', { gymId, householdId: memberIds.householdId }, failure); }
          try { await cleanup.remove(gymId, memberIds.householdId); }
          catch (failure) { logError('public.join.admit_cleanup_failed', { gymId, householdId: memberIds.householdId }, failure); }
        }
        throw error;
      }
    },
    /** Signs, assigns pending memberships, issues the first invoice and an undisclosed pay link. Replays return the same join. */
    async join(gymId: string, body: unknown, timezone: string, ipAddress: string) {
      const input = c.publicJoinRequestSchema.parse(body);
      if (input.members.length > c.maxJoinMembers) invalid('Too many members');
      validateFields(gymId, input.contact, input.members.map(m => ({ member: m.member, signatures: m.waivers })), timezone);
      const selectedPlan = await joinableRow(gymId, input.planId);
      const templates = await ready(gymId);
      input.members.forEach(m => current(templates, m.waivers));
      const found = await admission(gymId, input), today = found.joinedOn;
      const done = await scope(gymId, tx => recorded(tx, 'public.join.received', found.householdId, receivedRead));
      if (done) { await settleFree(gymId, found.householdId); return { linkId: done.linkId }; }
      // A day's grace for midnight; an older admission would start memberships, and bill periods, in the past.
      if (joinAdmissionExpired(today, clock.now(), timezone)) changed();
      // The code must be the one admitted. Leaving it out continues without the discount; once the join has taken its
      // uses, it keeps them, with or without the code. A refusal here comes before anything is signed or taken.
      const code = input.code || undefined;
      const discountTaken = await scope(gymId, async tx => {
        if (await recorded(tx, 'public.join.discounted', found.householdId, discountedRead)) return true;
        if (code === undefined) return false;
        if (!found.discountId || (await checkCode(tx, code, input.planId, found.memberIds.length, timezone)).row.id !== found.discountId) codeRefused();
        return false;
      });
      await scope(gymId, async tx => {
        const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, found.householdId)).for('update');
        if (!home || await marked(tx, 'public.join.cleanup.started', home.id)) missing();
        if (!await marked(tx, 'public.join.submitting', home.id)) await audit(tx, gymId, 'public.join.submitting', 'household', home.id);
        const now = clock.now();
        const chosen = await tx.select({ id: members.id, language: members.language }).from(members).where(inArray(members.id, found.memberIds));
        for (const memberId of found.memberIds) await recordLeadIntake(tx, { gymId, memberId, source: 'join', now,
          language: chosen.find(member => member.id === memberId)?.language ?? null });
      });
      for (const [i, m] of input.members.entries()) for (const acceptance of m.waivers)
        await options.waivers.sign(system(gymId), { ...acceptance, memberId: found.memberIds[i]! }, { timezone, ipAddress });
      if (!await scope(gymId, tx => signedLinkWaiversComplete(tx, found.memberIds))) changed();
      let first;
      if (discountTaken || code !== undefined) first = await assignDiscounted(gymId, selectedPlan, found, code);
      else first = await scope(gymId, async tx => {
        // Keep every assignment under the same household and plan locks, including joins without a code.
        const within = membershipService(async (_gymId, work) => work(tx));
        for (const [i, memberId] of found.memberIds.entries())
          await within.assign(system(gymId), { id: found.membershipIds[i]!, householdId: found.householdId, memberId, planId: input.planId,
            startsOn: today, nextDueOn: today, initialStatus: 'pending', firstPeriod: 'next_billing_date' });
        return invoice(gymId, found.householdId, selectedPlan, found.membershipIds, today, tx);
      });
      // Each membership is next due on the join-date anniversary; its annual anniversary keeps the join date (February 29 included).
      for (const change of first.next) {
        const membership = await lifecycle.get(gymId, change.membershipId);
        if (membership.status !== 'pending' || membership.nextDueOn !== today) continue;
        try { await lifecycle.update(system(gymId), { membershipId: change.membershipId, revision: membership.revision, nextDueOn: change.nextDueOn }); }
        catch (error) {
          if (!(error instanceof AppError && error.code === 'conflict') || (await lifecycle.get(gymId, change.membershipId)).nextDueOn !== change.nextDueOn) throw error;
        }
      }
      const purpose = await scope(gymId, async tx => {
        const [bill] = await tx.select().from(invoices).where(eq(invoices.id, first.invoiceId));
        if (bill!.amountCents !== 0) return 'pay_invoice' as const;
        const [home] = await tx.select().from(households).where(eq(households.id, found.householdId));
        const assigned = await tx.select().from(memberships).where(inArray(memberships.id, found.membershipIds));
        const live = found.discountId ? await liveDiscounts(tx, found.membershipIds) : new Map();
        // Price the next full cycle as the runner does, including family discounts and integer rounding (only its
        // amount is read, so its line text is never stored).
        // A finite discount still needs a card for charges after its remaining cycles.
        const dueOn = assigned[0]!.nextDueOn;
        const later = calculateCycleInvoice({ householdId: home!.id, currency: c.currencySchema.parse(bill!.currency),
          billingDay: home!.billingDay, familyDiscountBasisPoints: home!.familyDiscountBasisPoints, dueOn,
          discountDescription: englishInvoiceText.t('billing/runner:familyDiscount'), memberships: assigned.map(m => {
            const applied = live.get(m.id);
            const discount = applied?.duration === 'forever' ? priceDiscount(applied) : undefined;
            return { membership: { ...snapshot(m), status: 'active' as const, nextDueOn: dueOn }, description: selectedPlan.name, taxRates: [],
              ...(discount ? { discount } : {}),
              ...(m.anniversaryOn === null ? {} : { annualAnchorOn: m.anniversaryOn }) };
          }) }).invoice;
        return later && later.amountCents > 0 ? 'update_card' as const : 'pay_invoice' as const;
      });
      const [reusable] = await scope(gymId, tx => tx.select({ id: signedLinks.id }).from(signedLinks).where(and(eq(signedLinks.householdId, found.householdId),
        eq(signedLinks.purpose, purpose), purpose === 'pay_invoice' ? eq(signedLinks.invoiceId, first.invoiceId) : undefined,
        isNull(signedLinks.revokedAt), isNull(signedLinks.usedAt))).limit(1));
      // The link's token is never disclosed: the link only binds Checkout and its webhook completion to this invoice.
      const linkId = reusable?.id ?? (await links.create(system(gymId), { ...(purpose === 'pay_invoice' ? { purpose, invoiceId: first.invoiceId } : { purpose }), householdId: found.householdId,
        expiresAt: new Date(clock.now().getTime() + linkLifetimeMs).toISOString() })).link.id;
      const kept = await scope(gymId, async tx => {
        await tx.select({ id: households.id }).from(households).where(eq(households.id, found.householdId)).for('update');
        const winner = await recorded(tx, 'public.join.received', found.householdId, receivedRead);
        if (winner) return winner.linkId;
        await audit(tx, gymId, 'public.join.received', 'household', found.householdId,
          received.parse({ planId: input.planId, joinedOn: today, memberIds: found.memberIds, membershipIds: found.membershipIds, invoiceId: first.invoiceId, linkId }));
        return linkId;
      });
      if (kept !== linkId && !reusable) await links.revoke(system(gymId), linkId);
      await settleFree(gymId, found.householdId);
      return { linkId: kept };
    },
    /** Starts or reuses the short Checkout for the pending join, returning to the fixed join pages. */
    async checkout(gymId: string, linkId: string) {
      return (await options.checkout.start(gymId, linkId, false, joinCheckoutFlow)).session.url;
    },
    /** Read-only: a completed join with a live membership stays ready after its first bank debit fails. */
    async state(gymId: string, linkId: string): Promise<JoinState> {
      return scope(gymId, async tx => {
        const [link] = await tx.select({ householdId: signedLinks.householdId, revokedAt: signedLinks.revokedAt, purpose: signedLinks.purpose }).from(signedLinks).where(eq(signedLinks.id, linkId));
        const record = link ? await recorded(tx, 'public.join.received', link.householdId, receivedRead) : null;
        if (!link || !record || record.linkId !== linkId) return { status: 'missing' };
        const [bill] = await tx.select({ status: invoices.status, amountCents: invoices.amountCents, currency: invoices.currency }).from(invoices)
          .where(and(eq(invoices.id, record.invoiceId), eq(invoices.householdId, link.householdId)));
        const view = { householdId: link.householdId, cardOnly: link.purpose === 'update_card',
          ...(bill?.status === 'processing' ? { processing: true } : {}) };
        // Completion can outlast the first payment's processing state or the join link's availability for payment.
        if (bill && await marked(tx, 'public.join.completed', link.householdId)) {
          const status = await completedStatus(tx, link.householdId, record, bill);
          if (status === 'active') return { status: 'active', ...view };
          if (status === 'ended') return { status: 'ended' };
        }
        if (!bill || !settled.includes(bill.status))
          return bill?.status === 'void' || link.revokedAt ? { status: 'closed' }
            : { status: bill && bill.amountCents > 0 && ['open', 'past_due'].includes(bill.status) && cardChargeIssue(bill.amountCents, bill.currency) ? 'manual' : 'pending',
              ...view };
        return { status: 'pending', ...view };
      });
    },
    /** The pending join's first invoice for the review step: its lines (a code's discount among them, inclusive taxes left out) and total. */
    async firstInvoice(gymId: string, linkId: string): Promise<JoinInvoice | null> {
      return scope(gymId, async tx => {
        const [link] = await tx.select({ householdId: signedLinks.householdId }).from(signedLinks).where(eq(signedLinks.id, linkId));
        const record = link ? await recorded(tx, 'public.join.received', link.householdId, receivedRead) : null;
        if (!link || !record || record.linkId !== linkId) return null;
        const [bill] = await tx.select({ amountCents: invoices.amountCents, currency: invoices.currency }).from(invoices).where(eq(invoices.id, record.invoiceId));
        if (!bill) return null;
        const lines = await tx.select({ kind: invoiceLineItems.kind, description: invoiceLineItems.description, amountCents: invoiceLineItems.amountCents,
          taxInclusive: invoiceLineItems.taxInclusive }).from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId, record.invoiceId));
        // Line IDs carry no order within one invoice: list the periods, their discounts, the fees, then the taxes.
        const order = ['membership', 'discount', 'signup_fee', 'charge', 'tax'];
        return { amountCents: bill.amountCents, currency: bill.currency,
          lines: lines.filter(line => !(line.kind === 'tax' && line.taxInclusive))
            .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.description.localeCompare(b.description))
            .map(({ description, amountCents }) => ({ description, amountCents })) };
      });
    },
    /** Webhook only, after a payment or card is recorded: once the join's invoice is paid, by its own Checkout or any
     * other link of its household, the joined prospects become trial or active members, once. */
    async afterCheckout(gymId: string, linkId: string) {
      const [link] = await scope(gymId, tx => tx.select({ householdId: signedLinks.householdId }).from(signedLinks).where(eq(signedLinks.id, linkId)));
      if (link) await settleFree(gymId, link.householdId);
      await complete(gymId, async tx => (await tx.select({ householdId: signedLinks.householdId }).from(signedLinks).where(eq(signedLinks.id, linkId)))[0]);
    },
    /** The invoice transitions' paid-invoice hook, after the memberships activate: completes a join however its invoice
     * was paid (staff-recorded cash or check, a later pay link), idempotent with `afterCheckout`. */
    async afterInvoicePaid(gymId: string, invoiceId: string) {
      await complete(gymId, async tx => (await tx.select({ householdId: invoices.householdId, invoiceId: invoices.id }).from(invoices).where(eq(invoices.id, invoiceId)))[0]);
    },
    /** Passwordless: a new sign-in link replaces the previous one. The same response whatever the address. */
    async resend(gymId: string, linkId: string) {
      if (await options.invitations.passwordRequired(gymId)) throw new AppError('forbidden', 'Password login is enabled');
      const state = await service.state(gymId, linkId);
      if (state.status !== 'active') throw new AppError('conflict', 'The membership is not active yet');
      const job = signInJob(gymId, (await settings(gymId)).timezone, state.householdId, uuidv7());
      await options.jobs.enqueue(job.name, job.payload, job.options);
      return state;
    },
    /** The sign-in job's work: a payer invitation and its login link for an ordinary address, a refusal audit for a staff one. */
    sendSignIn: signIn,
  };
  return service;
}
export type JoinService = ReturnType<typeof createJoinService>;
