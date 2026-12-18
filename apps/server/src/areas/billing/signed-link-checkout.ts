// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { auditEvents, forGym, households, invoices, members, paymentAttempts, paymentMethods, payments, signedLinks, signedLinkSessions, uuidv7, writeAudit } from '@plaingym/db';
import type { Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { cardChargeIssue } from '@plaingym/shared/money';
import { BankDebitUnavailable, type Payments, type CheckoutSession, type CheckoutRequest } from '../../infra/payments/index.js';
import type { EnsureCaughtUp } from '../../core/audit-catchup.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator, withLocale } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { signedLinkWaiversComplete } from '../waivers/waivers.js';
import { createCustomersService, customerUnlinkedAction, CustomerUnavailable } from './customers.js';
import { isAssignmentInvoice } from './assignment-invoices.js';
import { recordExpiredSessions } from './expired-sessions.js';
import { readGymSettings } from '../settings/settings.js';
import { stripeSwitchSnapshot, stripeWriteCurrent } from './stripe-writes.js';
import { createCardHandlers } from './webhooks/handlers/methods.js';
import { completeCampaignIn } from '../links/campaigns.model.js';
import { checkoutInProgress } from '../links/in-progress.js';
import { defaultRefusal } from './payments.mutations.js';
import { householdLocaleIn } from './recipient-locale.js';
import { checkoutReviewReason, openCheckoutReview, refusedSession, reviewState } from './refused-checkout.js';
import { createInvoiceTransitions } from './transitions/index.js';
import type { CheckoutReviewTransitions } from './transitions/refused-checkout.js';
import { localDate } from '@plaingym/shared/time';

const t = createContextTranslator();
type BankDebitType = NonNullable<CheckoutRequest['bankDebit']>['type'];
function bankDebitFor(gym: { bankDebitsEnabled: boolean; currency: string }): BankDebitType | undefined {
  if (gym.bankDebitsEnabled && gym.currency === 'USD') return 'us_bank_account';
  if (gym.bankDebitsEnabled && gym.currency === 'CAD') return 'acss_debit';
  return undefined;
}
/** A Canadian mandate's schedule is written in the payer's saved language, else the gym's, never the request's. */
async function describedDebit(tx: Transaction, gymId: string, householdId: string, type: BankDebitType | undefined): Promise<CheckoutRequest['bankDebit']> {
  if (type !== 'acss_debit') return type && { type };
  return { type, intervalDescription: withLocale(await householdLocaleIn(tx, gymId, householdId), () => t('billing/payments:padInterval')) };
}
/**
 * The household's default payment method, share-locked, when it can still be charged: a card not expired in the gym's
 * time zone (or with no expiry on record), or a bank debit of the gym currency's kind (a Canadian PAD only with a mandate).
 */
async function usableDefaultMethod(tx: Transaction, gymId: string, householdId: string, now: Date) {
  const [method] = await tx.select().from(paymentMethods).where(and(eq(paymentMethods.gymId, gymId),
    eq(paymentMethods.householdId, householdId), eq(paymentMethods.isDefault, true), isNull(paymentMethods.revokedAt))).for('share');
  if (!method) return null;
  const gym = await readGymSettings(tx, gymId);
  if (method.type === 'card') {
    if (method.expiryYear === null || method.expiryMonth === null) return method;
    const expiry = `${String(method.expiryYear).padStart(4, '0')}-${String(method.expiryMonth).padStart(2, '0')}`;
    return expiry >= localDate(now, gym.timezone).slice(0, 7) ? method : null;
  }
  return defaultRefusal(method, gym.currency) === null ? method : null;
}
function missing(): never { throw new AppError('not_found', 'Signed link or resource not found'); }
function unavailable(): never { throw new AppError('unavailable', 'Checkout is not available'); }
/** The payer already completed a Checkout of this invoice, and staff must say what its payment was for. */
function waitsForGym(): never { throw new AppError('conflict', 'The payment arrived and the gym is checking it', { reason: [checkoutReviewReason] }); }
export class CustomerNotLinked extends AppError {
  constructor(cause?: unknown) { super('unavailable', 'Card setup is not available yet'); this.cause = cause; }
}
/** A payment flow with its own return pages and a short Checkout, such as /join. The paths are the flow's own
 * constants, never request values. Without one, pay links return to /l/return and keep the 23-hour window. */
export interface CheckoutReturn {
  readonly successPath: string;
  readonly cancelPath: string;
  /** The reservation window and the session's provider expiry: 35 minutes to 23 hours. */
  readonly lifetimeMs: number;
}
const returnPath = /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/;
export interface SignedCheckoutOptions {
  scope?: typeof forGym;
  clock?: Clock;
  paymentsFor(gymId: string): Promise<Payments>;
  /** Trusted configured origin, never the request Host. */
  originFor(gymId: string): Promise<string>;
  /** Run before a customer is created or a returning browser's card is saved, so what an earlier release only audited counts. */
  caughtUp?: EnsureCaughtUp;
  /** The runtime's invoice transitions send the staff notice of a refused payment at once; without them the hourly sweep does. */
  transitions?: Pick<CheckoutReviewTransitions, 'refuseCheckout'>;
}
export function createSignedLinkCheckout(options: SignedCheckoutOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const caughtUp = options.caughtUp ?? (gymId => ensureCaughtUp(gymId, scope));
  const customers = createCustomersService({ scope, clock, paymentsFor: options.paymentsFor, caughtUp });
  const settings = (gymId: string) => scope(gymId, tx => readGymSettings(tx, gymId));
  const cards = createCardHandlers({ scope, clock });
  const transitions = options.transitions ?? createInvoiceTransitions({ scope, clock });
  /**
   * Whether the payment of a completed Checkout, just read, is one staff must settle, also when no report from Stripe has
   * said so yet. A read that fails answers no: the payer then hears that the Checkout is closed, and Stripe's own report
   * decides.
   */
  async function refused(gymId: string, provider: Payments, session: CheckoutSession) {
    if (!session.chargeId) return false;
    try {
      const outcome = await provider.findCharge({ kind: 'charge', id: session.chargeId });
      return outcome.status !== 'unknown'
        && (await transitions.refuseCheckout({ gymId, actor: { kind: 'system' } }, { session, outcome })).status === 'open';
    } catch (error) {
      logError('billing.checkout.review_unread', { gymId, sessionId: session.id }, error);
      return false;
    }
  }
  async function checkBilling(gymId: string, payment: boolean) {
    if (payment && !(await settings(gymId)).billingEnabled) unavailable();
  }
  /**
   * Locks the link, which callers take before its invoice. `no key update` still excludes every other lock or change of
   * the link except `key share`, which a foreign key check takes: a start that stores a session reserved by another link
   * inserts a row naming that link while it holds the invoice, and would deadlock with that link's own start if it had to
   * wait for this lock.
   */
  async function locked(tx: Transaction, gymId: string, linkId: string, completing = false) {
    const [link] = await tx.select().from(signedLinks).where(eq(signedLinks.id, linkId)).for('no key update');
    if (!link || link.gymId !== gymId || link.revokedAt || (!completing && link.usedAt) || link.expiresAt <= clock.now()
      || !['pay_invoice', 'update_card', 'onboarding'].includes(link.purpose)) missing();
    const [household] = await tx.select().from(households).where(eq(households.id, link.householdId));
    if (!household) missing();
    return { link, household };
  }
  const audit = (tx: Transaction, gymId: string, action: string, id: string, after: { sessionId?: string; customerId?: string; attemptKey?: string; expiresAt?: string } | null = null) => writeAudit(tx, {
    gymId, actorKind: 'system', action, targetType: 'signed_link', targetId: id,
    before: null, after, occurredAt: clock.now(),
  });
  /** Keeps the Checkout session a link started, beside its start audit; a session already kept stays as it was, and returns no row. */
  const keepSession = (tx: Transaction, gymId: string, linkId: string, sessionId: string, kind: 'checkout' | 'card_setup') =>
    tx.insert(signedLinkSessions).values({ id: uuidv7(clock.now().getTime()), gymId, linkId, sessionId, kind, startedAt: clock.now() })
      .onConflictDoNothing({ target: [signedLinkSessions.gymId, signedLinkSessions.sessionId] }).returning({ id: signedLinkSessions.id });
  type Household = { id: string; stripeCustomerId: string | null };
  /**
   * The link's latest card setup session, unless it was made for another customer than the household's current one (its
   * ID was cleared since: a switch from test to live, or an ID the account couldn't read). Each start records its
   * customer; one recorded before starts did counts as stale once the household was ever unlinked, since every unlink
   * came later. `stale` is a dropped session's ID, which keys the next session apart from it.
   */
  async function setupState(tx: Transaction, linkId: string, household: Household) {
    const [row] = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
      eq(auditEvents.targetType, 'signed_link'), eq(auditEvents.targetId, linkId),
      eq(auditEvents.action, 'billing.card_setup.started'))).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
    const after = row?.after as { sessionId?: unknown; customerId?: unknown; expiresAt?: unknown } | null | undefined;
    const recorded = typeof after?.sessionId === 'string' ? after.sessionId : null;
    if (!recorded) return { sessionId: null, stale: null, expiresAt: null };
    const stale = typeof after?.customerId === 'string' ? after.customerId !== household.stripeCustomerId
      : (await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.targetType, 'household'),
        eq(auditEvents.targetId, household.id), eq(auditEvents.action, customerUnlinkedAction))).limit(1)).length > 0;
    return stale ? { sessionId: null, stale: recorded, expiresAt: null } : { sessionId: recorded, stale: null,
      expiresAt: typeof after?.expiresAt === 'string' ? new Date(after.expiresAt) : null };
  }
  const setupStart = async (tx: Transaction, linkId: string, household: Household) => (await setupState(tx, linkId, household)).sessionId;
  function ownedSetup(session: CheckoutSession, gymId: string, linkId: string, customerId: string) {
    if (session.metadata.gymId !== gymId || session.metadata.linkId !== linkId || session.customerId !== customerId
      || session.mode !== 'setup' || !session.savesCard) unavailable();
  }
  /** A browser return can repair a missed webhook using the same idempotent card writer.
   * Neither the return flag nor an arbitrary processor ID authorizes collecting a card. */
  async function recoverCard(gymId: string, linkId: string, session: CheckoutSession, provider: Payments) {
    if (session.status !== 'complete' || session.mode !== 'setup' || !session.metadata.linkId) return;
    const allowed = await scope(gymId, async tx => {
      const { link, household } = await locked(tx, gymId, linkId, true);
      if (link.purpose === 'pay_invoice' || link.usedAt) return false;
      if (session.metadata.gymId !== gymId || session.metadata.linkId !== linkId || session.customerId !== household.stripeCustomerId
        || session.mode !== 'setup' || !session.savesCard) return false;
      const [recorded] = await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(
        eq(paymentMethods.householdId, household.id), eq(paymentMethods.processorId, session.paymentMethodId ?? '')));
      if (recorded) return false; // Includes staff-revoked cards, which must never be re-enabled.
      const starts = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
        eq(auditEvents.targetType, 'signed_link'), eq(auditEvents.targetId, linkId), eq(auditEvents.action, 'billing.card_setup.started')));
      return starts.some(({ after }) => after && typeof after === 'object' && 'sessionId' in after && after.sessionId === session.id);
    });
    if (!allowed) return;
    if (!session.setupId || !session.paymentMethodId) unavailable();
    const result = await provider.readPaymentObject({ kind: 'setup', id: session.setupId });
    if (result.status !== 'found' || result.value.kind !== 'setup') unavailable();
    const setup = result.value.object;
    if (setup.status !== 'succeeded' || setup.metadata.gymId !== gymId || setup.metadata.linkId !== linkId
      || setup.customerId !== session.customerId || setup.paymentMethodId !== session.paymentMethodId) unavailable();
    await cards.collect(gymId, provider, session.customerId, session.paymentMethodId, setup.mandateId, setup.id);
  }
  async function createCheckout(provider: Payments, gymId: string, debitType: BankDebitType | undefined, request: CheckoutRequest & { linkId: string }) {
    // A lost response retries the original options, even if the gym toggled bank payments, enabled the
    // method at Stripe or the payer changed language in the meantime. The link lock serializes the choice.
    const target = { attemptKey: request.idempotencyKey };
    const choice = await scope(gymId, async tx => {
      const [link] = await tx.select({ householdId: signedLinks.householdId }).from(signedLinks).where(eq(signedLinks.id, request.linkId)).for('update');
      if (!link) missing();
      const [saved] = await tx.select({ action: auditEvents.action, after: auditEvents.after }).from(auditEvents).where(and(
        eq(auditEvents.targetType, 'signed_link'), eq(auditEvents.targetId, request.linkId), eq(auditEvents.before, target),
        inArray(auditEvents.action, ['billing.checkout.methods_reserved', 'billing.bank_debits.unavailable'])))
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
      if (saved) return { fallback: saved.action === 'billing.bank_debits.unavailable',
        bank: (saved.after as { bankDebit?: CheckoutRequest['bankDebit'] } | null)?.bankDebit };
      const bankDebit = await describedDebit(tx, gymId, link.householdId, debitType);
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'billing.checkout.methods_reserved', targetType: 'signed_link',
        targetId: request.linkId, before: target, after: bankDebit ? { bankDebit } : {}, occurredAt: clock.now() });
      return { fallback: false, bank: bankDebit };
    });
    const card = { ...request, idempotencyKey: request.idempotencyKey + ':card' };
    if (choice.fallback) return provider.createCheckout(card);
    if (!choice.bank) return provider.createCheckout(request);
    try { return await provider.createCheckout({ ...request, bankDebit: choice.bank }); }
    catch (error) {
      if (!(error instanceof BankDebitUnavailable)) throw error;
      await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: 'billing.bank_debits.unavailable',
        targetType: 'signed_link', targetId: request.linkId, before: target, occurredAt: clock.now() }));
      return provider.createCheckout(card);
    }
  }
  async function startCard(gymId: string, linkId: string, customerId: string, provider: Payments, successUrl: string, cancelUrl: string,
    debitType: BankDebitType | undefined, switched: string | null, flow?: CheckoutReturn) {
    // The persisted start association also supplies the next attempt's stable key. Concurrent
    // clicks and lost creation responses retry one attempt; terminal sessions advance the key.
    for (let attempt = 0; attempt < 3; attempt++) {
      const prepared = await scope(gymId, async tx => {
        const { link, household } = await locked(tx, gymId, linkId);
        if (household.stripeCustomerId !== customerId) missing();
        return { link, ...await setupState(tx, linkId, household) };
      });
      if (prepared.sessionId) {
        const found = await provider.readPaymentObject({ kind: 'checkout', id: prepared.sessionId });
        if (found.status !== 'found' || found.value.kind !== 'checkout') unavailable();
        const session = found.value.object;
        ownedSetup(session, gymId, linkId, customerId);
        if (session.status === 'open') {
          if (!session.url) unavailable();
          await scope(gymId, async tx => {
            const { household } = await locked(tx, gymId, linkId);
            if (household.stripeCustomerId !== customerId || await setupStart(tx, linkId, household) !== session.id)
              throw new AppError('conflict', 'Card setup changed');
          });
          return { session, expiresAt: new Date(Math.min(prepared.link.expiresAt.getTime(), prepared.expiresAt?.getTime()
            ?? clock.now().getTime() + 23 * 60 * 60 * 1000)).toISOString() };
        }
        await recoverCard(gymId, linkId, session, provider);
      }
      const attemptKey = `signed-link:${linkId}:setup` + (prepared.sessionId ? `:after:${prepared.sessionId}`
        : prepared.stale ? `:after:${prepared.stale}` : '');
      // A short setup flow persists its exact expiry before calling out. Lost creation responses and concurrent
      // clicks must reuse identical parameters; after expiry a fresh reservation gets a distinct provider key.
      const reservation = flow ? await scope(gymId, async tx => {
        const { household, link } = await locked(tx, gymId, linkId);
        if (household.stripeCustomerId !== customerId) missing();
        const [previous] = await tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, linkId),
          eq(auditEvents.action, 'billing.card_setup.reserved'))).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
        const saved = previous?.after as { attemptKey?: string; expiresAt?: string; customerId?: string } | undefined;
        if (previous && saved?.attemptKey === attemptKey && saved.customerId === customerId && saved.expiresAt
          && new Date(saved.expiresAt).getTime() > clock.now().getTime() + 31 * 60_000)
          return { id: previous.id, expiresAt: new Date(saved.expiresAt) };
        const expiresAt = new Date(Math.min(link.expiresAt.getTime(), clock.now().getTime() + flow.lifetimeMs));
        if (expiresAt.getTime() < clock.now().getTime() + 35 * 60_000) unavailable();
        const id = uuidv7(clock.now().getTime());
        await writeAudit(tx, { id, gymId, actorKind: 'system', action: 'billing.card_setup.reserved', targetType: 'signed_link', targetId: linkId,
          occurredAt: clock.now(), after: { attemptKey, expiresAt: expiresAt.toISOString(), customerId } });
        return { id, expiresAt };
      }) : null;
      const session = await createCheckout(provider, gymId, debitType, { mode: 'setup', customerId, linkId, successUrl,
        cancelUrl, saveForOffSession: true,
        ...(reservation ? { expiresAt: reservation.expiresAt } : {}),
        idempotencyKey: attemptKey + (reservation ? `:reservation:${reservation.id}` : '') });
      ownedSetup(session, gymId, linkId, customerId);
      const stored = await scope(gymId, async tx => {
        // Stripe was disconnected or switched since this start read its key: no page the app no longer follows is opened.
        if (!await stripeWriteCurrent(tx, gymId, switched)) return false;
        const { household } = await locked(tx, gymId, linkId);
        if (household.stripeCustomerId !== customerId) missing();
        const current = await setupStart(tx, linkId, household);
        if (current === session.id) return true;
        if (current !== prepared.sessionId) throw new AppError('conflict', 'Card setup changed');
        await audit(tx, gymId, 'billing.card_setup.started', linkId, { sessionId: session.id, customerId,
          ...(reservation ? { expiresAt: reservation.expiresAt.toISOString() } : {}) });
        await keepSession(tx, gymId, linkId, session.id, 'card_setup');
        return true;
      });
      if (!stored) {
        await provider.expireCheckout(session.id).catch(() => undefined);
        unavailable();
      }
      // A POST retry can contain Stripe's original open response after expiry/completion.
      // Retrieve the persisted session on the next iteration before exposing its URL.
    }
    return unavailable();
  }
  async function payable(tx: Transaction, invoice: typeof invoices.$inferSelect) {
    if (['open', 'past_due'].includes(invoice.status) && await openCheckoutReview(tx, invoice.id)) waitsForGym();
    const [pending] = await tx.select({ id: paymentAttempts.id }).from(paymentAttempts)
      .where(and(eq(paymentAttempts.invoiceId, invoice.id), eq(paymentAttempts.status, 'pending'))).limit(1);
    if (!['open', 'past_due'].includes(invoice.status) || invoice.amountCents <= 0 || invoice.needsReview || pending)
      throw new AppError('conflict', 'Invoice cannot be paid');
    const issue = cardChargeIssue(invoice.amountCents, invoice.currency);
    if (issue) throw new AppError('conflict', 'Contact the gym to arrange a manual payment; this invoice cannot be paid by card', { reason: [issue] });
  }
  /** Whether the same login minted a link after `link` for the same household, purpose and invoice (newest first, as `unusedBy`
   * orders them) whose payment may be in progress: one whose start failed is revoked, and one whose start died has no Checkout.
   * With `holderId`, that link must be such a newer one too, in progress or not: the Checkout of one that failed goes to the
   * login's newest start. The reads take no lock: they only pick an answer, and a takeover confirms expiry with the provider. */
  async function newerOfLogin(tx: Transaction, link: Pick<typeof signedLinks.$inferSelect, 'id' | 'householdId' | 'purpose' | 'invoiceId' | 'createdBy' | 'createdAt'>,
    holderId?: string) {
    const createdBy = link.createdBy, invoiceId = link.invoiceId;
    if (!createdBy || !invoiceId) return false;
    const newer = async (filter: ReturnType<typeof and>) => (await tx.select({ id: signedLinks.id, createdAt: signedLinks.createdAt }).from(signedLinks)
      .where(and(eq(signedLinks.householdId, link.householdId), eq(signedLinks.purpose, link.purpose),
        eq(signedLinks.invoiceId, invoiceId), eq(signedLinks.createdBy, createdBy), filter)))
      .some(other => other.createdAt.getTime() > link.createdAt.getTime()
        || (other.createdAt.getTime() === link.createdAt.getTime() && other.id > link.id));
    return (!holderId || await newer(eq(signedLinks.id, holderId))) && newer(checkoutInProgress(tx, clock.now()));
  }
  /** The link whose start made the invoice's reservation, found by its exact expiry. */
  async function reservationLink(tx: Transaction, invoice: Pick<typeof invoices.$inferSelect, 'id' | 'householdId' | 'checkoutExpiresAt'>) {
    if (!invoice.checkoutExpiresAt) return undefined;
    const [reservation] = await tx.select({ linkId: auditEvents.targetId }).from(auditEvents)
      .innerJoin(signedLinks, eq(signedLinks.id, auditEvents.targetId)).where(and(
        eq(auditEvents.targetType, 'signed_link'), eq(signedLinks.invoiceId, invoice.id),
        eq(signedLinks.householdId, invoice.householdId),
        eq(auditEvents.after, { expiresAt: invoice.checkoutExpiresAt.toISOString() }),
        inArray(auditEvents.action, ['billing.checkout.reserved', 'billing.checkout.reservation_renewed'])))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
    return reservation?.linkId;
  }
  /**
   * Whether a start may be showing this session or still come to store it: the invoice stores it, or stores none and keeps
   * the reservation it was made for, and can still be paid, by the household's current customer. The invoice lock waits for
   * a start that is storing it. Also true when the database can't say: a session no start stored was never handed out, so
   * leaving it open lets nobody pay twice, while expiring it could close a payer's page.
   */
  async function maybeShown(gymId: string, reserved: Pick<typeof invoices.$inferSelect, 'id' | 'checkoutExpiresAt'>, sessionId: string, customerId: string) {
    try {
      return await scope(gymId, async tx => {
        const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, reserved.id)).for('update');
        if (!invoice || !(await readGymSettings(tx, gymId)).billingEnabled) return false;
        const unstored = invoice.checkoutSessionId === null && invoice.checkoutExpiresAt !== null
          && invoice.checkoutExpiresAt.getTime() === reserved.checkoutExpiresAt?.getTime();
        if (invoice.checkoutSessionId !== sessionId && !unstored) return false;
        const [household] = await tx.select({ customerId: households.stripeCustomerId }).from(households).where(eq(households.id, invoice.householdId));
        if (household?.customerId !== customerId) return false;
        await payable(tx, invoice);
        return true;
      });
    } catch (error) { return !(error instanceof AppError); }
  }
  /** `portal`: a portal start, whose login's newest link for the invoice keeps its open Checkout. */
  async function start(gymId: string, linkId: string, renewed = false, flow?: CheckoutReturn, portal = false): Promise<{ session: CheckoutSession; expiresAt: string }> {
    if (flow && (!returnPath.test(flow.successPath) || !returnPath.test(flow.cancelPath) || !Number.isSafeInteger(flow.lifetimeMs)
      || flow.lifetimeMs < 35 * 60 * 1000 || flow.lifetimeMs > 23 * 60 * 60 * 1000)) unavailable();
    const origin = new URL(await options.originFor(gymId));
    if (origin.protocol !== 'https:' || origin.username || origin.password) unavailable();
    const returnUrl = new URL('/l/return', origin).href;
    const successUrl = flow ? new URL(flow.successPath, origin).href : returnUrl, cancelUrl = flow ? new URL(flow.cancelPath, origin).href : returnUrl;
    const windowMs = flow?.lifetimeMs ?? 23 * 60 * 60 * 1000;
    const gym = await settings(gymId), debitType = bankDebitFor(gym);
    const prepared = await scope(gymId, async tx => {
      const { link, household } = await locked(tx, gymId, linkId);
      if (link.purpose !== 'pay_invoice') return { link, customerId: household.stripeCustomerId, invoice: null, savesCard: true };
      if (!gym.billingEnabled) unavailable();
      const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, link.invoiceId!), eq(invoices.householdId, link.householdId))).for('update');
      if (!invoice) missing();
      await payable(tx, invoice);
      const savesCard = invoice.kind === 'cycle' || await isAssignmentInvoice(tx, invoice.id);
      const replaying = !invoice.checkoutSessionId && !!invoice.checkoutExpiresAt && invoice.checkoutExpiresAt > clock.now();
      // Reserve before the provider call. A lost response retries the exact key/parameters,
      // only inside the provider's 24-hour idempotency window. Never blindly retry later.
      // A flow's session expires with its reservation, which must leave the provider's 30-minute minimum.
      const renewBy = clock.now().getTime() + (flow ? 31 * 60 * 1000 : 0);
      if (!invoice.checkoutSessionId && (!invoice.checkoutExpiresAt || invoice.checkoutExpiresAt.getTime() <= renewBy)) {
        // With no stored ID, no URL was exposed: a session is persisted before its URL is returned. One whose
        // adoption failed is expired, or left open at the provider while its reservation is current or when the
        // database couldn't say. Renew under the invoice lock with a new key; never reuse the old key outside its retention window.
        const replacing = !!invoice.checkoutExpiresAt;
        invoice.checkoutExpiresAt = new Date(clock.now().getTime() + windowMs);
        await tx.update(invoices).set({ checkoutExpiresAt: invoice.checkoutExpiresAt }).where(eq(invoices.id, invoice.id));
        await audit(tx, gymId, replacing ? 'billing.checkout.reservation_renewed' : 'billing.checkout.reserved', linkId,
          { expiresAt: invoice.checkoutExpiresAt.toISOString() });
      }
      const reservationLinkId = invoice.checkoutSessionId ? undefined : await reservationLink(tx, invoice);
      return { link, customerId: household.stripeCustomerId, invoice, savesCard, reservationLinkId, replaying };
    });
    // A card start can save an earlier session's method (`recoverCard`). Here, before the start reads any Stripe state.
    if (!prepared.invoice) await caughtUp(gymId);
    await checkBilling(gymId, !!prepared.invoice);
    let customerId: string, provider: Payments, switched: string | null;
    try {
      customerId = prepared.customerId ?? await customers.ensureCustomer(gymId, prepared.link.householdId);
      // Read before the key, so a start whose key was disconnected or switched meanwhile can tell. After the customer:
      // its creation handles a switch itself, with the new key.
      switched = await scope(gymId, tx => stripeSwitchSnapshot(tx, gymId));
      try { provider = await options.paymentsFor(gymId); }
      catch (error) { throw new CustomerUnavailable('stripe_not_configured', error); }
      // A stored ID (imported, or from before a key change) may be one this account can't read: it is never sent to Checkout,
      // and is replaced with a live key (with a test key, it may be a live customer, so the link is unavailable instead).
      if (prepared.customerId) customerId = await customers.readableCustomer(gymId, prepared.link.householdId, customerId, provider);
    } catch (error) {
      if (error instanceof AppError && error.code === 'not_found') throw error;
      logError('billing.customer.unavailable', { gymId, householdId: prepared.link.householdId, purpose: prepared.link.purpose,
        reason: error instanceof CustomerUnavailable ? error.reason : error instanceof Error ? error.name : typeof error }, error);
      throw new CustomerNotLinked(error);
    }
    let session: CheckoutSession;
    await checkBilling(gymId, !!prepared.invoice);
    if (!prepared.invoice) return startCard(gymId, linkId, customerId, provider, successUrl, cancelUrl, debitType, switched, flow);
    if (prepared.invoice.checkoutSessionId) {
      const found = await provider.readPaymentObject({ kind: 'checkout', id: prepared.invoice.checkoutSessionId });
      if (found.status !== 'found' || found.value.kind !== 'checkout') unavailable();
      session = found.value.object;
      if (session.status === 'open' && session.metadata.linkId && session.metadata.linkId !== linkId && !renewed) {
        if (session.metadata.gymId !== gymId || session.customerId !== customerId || session.mode !== 'payment'
          || session.metadata.invoiceId !== prepared.invoice.id || session.savesCard !== prepared.savesCard) unavailable();
        // A portal start never takes over the Checkout of a newer start of the same login while that start's link, or another
        // newer one, can still be used: that is the other tab's payment page, or the newest tab's to take over.
        const otherId = session.metadata.linkId;
        if (portal && await scope(gymId, tx => newerOfLogin(tx, prepared.link, otherId))) {
          throw new AppError('conflict', 'Another Checkout was started at the same time', { reason: ['checkout_in_progress'] });
        }
        // Another link may take over only after provider-confirmed expiry. Payment can win
        // the expire race; re-read and keep the completed session for reconciliation.
        await provider.expireCheckout(session.id);
        const refreshed = await provider.readPaymentObject({ kind: 'checkout', id: session.id });
        if (refreshed.status !== 'found' || refreshed.value.kind !== 'checkout') unavailable();
        session = refreshed.value.object;
      }
      // Only a provider-confirmed expiry permits replacement. Unknown or completed sessions
      // retain their stored ID for reconciliation and delayed webhook delivery.
      if (session.status === 'expired' && !renewed) {
        await scope(gymId, async tx => {
          const { link } = await locked(tx, gymId, linkId);
          const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, prepared.invoice!.id), eq(invoices.householdId, link.householdId))).for('update');
          if (!invoice) throw new AppError('conflict', 'Invoice changed');
          // The expired-Checkout webhook may have cleared this session and its reservation first: nothing to write here,
          // and the restarted call reserves under the invoice lock by its usual rule. Reconciliation clears only the
          // session, and the restarted call would replay the old link's reservation, so that case stays a conflict.
          if (invoice.checkoutSessionId === null && (!invoice.checkoutExpiresAt
            || invoice.checkoutExpiresAt.getTime() !== prepared.invoice!.checkoutExpiresAt?.getTime())) return payable(tx, invoice);
          // Another start stored a new session after this one read the old.
          if (invoice.checkoutSessionId !== null && invoice.checkoutSessionId !== session.id) {
            throw new AppError('conflict', 'Invoice changed', { reason: ['checkout_in_progress'] });
          }
          if (invoice.checkoutSessionId !== session.id) throw new AppError('conflict', 'Invoice changed');
          await payable(tx, invoice);
          const checkoutExpiresAt = new Date(Math.max(clock.now().getTime() + windowMs, (invoice.checkoutExpiresAt?.getTime() ?? 0) + 1));
          await tx.update(invoices).set({ checkoutSessionId: null,
            checkoutExpiresAt,
          }).where(eq(invoices.id, invoice.id));
          await recordExpiredSessions(tx, gymId, [session.id], clock.now());
          await audit(tx, gymId, 'billing.checkout.expired', linkId, { sessionId: session.id });
          await audit(tx, gymId, 'billing.checkout.reservation_renewed', linkId, { expiresAt: checkoutExpiresAt.toISOString() });
        });
        return start(gymId, linkId, true, flow, portal);
      }
      if (session.status === 'complete' && await refused(gymId, provider, session)) waitsForGym();
      if (session.status !== 'open') throw new AppError('conflict', 'Checkout is no longer open');
    } else {
      const invoice = prepared.invoice;
      session = await createCheckout(provider, gymId, debitType, {
        mode: 'payment', customerId, linkId: prepared.reservationLinkId ?? linkId,
        invoiceId: invoice.id, amount: invoice.amountCents, currency: invoice.currency.toLowerCase(),
        successUrl, cancelUrl, saveForOffSession: prepared.savesCard,
        // A flow's return pages and expiry are part of its key, so no key is ever reused with other
        // parameters; the reservation fixes the expiry, so a retried key repeats identical ones.
        idempotencyKey: `invoice:${invoice.id}:checkout:${invoice.checkoutExpiresAt!.toISOString()}` + (flow ? ':' + flow.successPath + ':' + flow.cancelPath : ''),
        ...(flow ? { expiresAt: invoice.checkoutExpiresAt! } : {}),
      });
    }
    const sessionLinkId = prepared.invoice?.checkoutSessionId ? linkId : prepared.reservationLinkId ?? linkId;
    // This start took over an earlier Checkout, and meanwhile another link's start stored its own: that is the other
    // tab's payment page, so it stays open.
    if (renewed && prepared.invoice.checkoutSessionId && session.status === 'open' && session.metadata.gymId === gymId
      && session.metadata.invoiceId === prepared.invoice.id && session.metadata.linkId && session.metadata.linkId !== linkId) {
      throw new AppError('conflict', 'Another Checkout was started at the same time', { reason: ['checkout_in_progress'] });
    }
    if (session.metadata.gymId !== gymId || (session.metadata.linkId && session.metadata.linkId !== sessionLinkId) || session.customerId !== customerId
      || session.mode !== 'payment' || session.savesCard !== prepared.savesCard || session.metadata.invoiceId !== prepared.invoice.id) unavailable();
    let storedByOther = false, storedBefore = false;
    try {
      await checkBilling(gymId, !!prepared.invoice);
      await scope(gymId, async tx => {
        const { link, household } = await locked(tx, gymId, linkId);
        if (household.stripeCustomerId !== customerId) missing();
        if (prepared.invoice) {
          const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, prepared.invoice.id), eq(invoices.householdId, link.householdId))).for('update');
          if (!invoice || !['open', 'past_due'].includes(invoice.status)) throw new AppError('conflict', 'Invoice changed');
          if (invoice.checkoutExpiresAt?.getTime() !== prepared.invoice.checkoutExpiresAt?.getTime()
            || (invoice.checkoutSessionId && invoice.checkoutSessionId !== session.id)) {
            // A newer start of the same login took this one's session over, so the payer's other tab is the one to use. It may
            // not have made its own reservation yet, so its usable link decides.
            const overtaken = portal && await newerOfLogin(tx, link);
            throw new AppError('conflict', 'Invoice changed', overtaken ? { reason: ['checkout_in_progress'] } : undefined);
          }
          await payable(tx, invoice);
          storedByOther = !prepared.invoice.checkoutSessionId && !!invoice.checkoutSessionId;
          if (!invoice.checkoutSessionId) {
            await tx.update(invoices).set({ checkoutSessionId: session.id }).where(eq(invoices.id, invoice.id));
            await audit(tx, gymId, 'billing.checkout.started', sessionLinkId, { sessionId: session.id });
            storedBefore = (await keepSession(tx, gymId, sessionLinkId, session.id, 'checkout')).length === 0;
          }
        }
      });
    } catch (error) {
      // A simultaneous start that read the same reservation may have got this session from the provider, and stored it or be
      // about to: then it is that start's payment page. A refusal of the invoice itself (`conflict`) or of billing (`unavailable`)
      // already says nobody may pay with it. Anything else (this link was revoked, or the database failed) says nothing about it.
      const refused = error instanceof AppError && error.code !== 'not_found';
      if (refused || !await maybeShown(gymId, prepared.invoice, session.id, customerId))
        await provider.expireCheckout(session.id).catch(() => undefined);
      throw error;
    }
    // Persist the replayed session before handing it over. The existing path confirms
    // expiry before renewing the invoice-wide key, and retains completed sessions.
    if (sessionLinkId !== linkId || session.status === 'expired' || prepared.replaying) return start(gymId, linkId, renewed, flow, portal);
    // Another start got this session too and stored it first. It may have expired it since, to replace it with its own, and
    // not have renewed the reservation yet: the provider says whether the page still works. If that read fails, this start keeps
    // the session it got: it is already stored, and a private lesson's caller answers a failed start by closing the payer's page.
    // Or the invoice had stored this session before and no longer did: reconciliation clears one it found expired and leaves the
    // reservation. No payer has that page open, so a failed read fails this start.
    const found = storedByOther || storedBefore ? await provider.readPaymentObject({ kind: 'checkout', id: session.id })
      .catch((error: unknown) => { if (storedBefore) throw error; return null; }) : null;
    if (found) {
      if (found.status !== 'found' || found.value.kind !== 'checkout') unavailable();
      session = found.value.object;
      if (session.status === 'expired') {
        throw new AppError('conflict', 'Another Checkout was started at the same time', { reason: ['checkout_in_progress'] });
      }
    }
    if (session.status !== 'open') throw new AppError('conflict', 'Checkout is no longer open');
    return { session, expiresAt: new Date(Math.min(prepared.link.expiresAt.getTime(),
      prepared.invoice?.checkoutExpiresAt?.getTime() ?? clock.now().getTime() + 23 * 60 * 60 * 1000)).toISOString() };
  }
  /**
   * The one rule the page's offer and the completion share: the usable default with its last four digits on record, for a
   * household still linked to its Stripe customer (the charge runner charges no household without one).
   */
  async function keptMethod(tx: Transaction, gymId: string, household: Household) {
    if (!household.stripeCustomerId) return null;
    const method = await usableDefaultMethod(tx, gymId, household.id, clock.now());
    return method?.last4 ? method : null;
  }
  /**
   * The saved default method an onboarding link may keep instead of card setup, masked; null for other purposes. A
   * read-only view, so the link is read without its lock; `'used'` once the link was completed, even while rendering.
   */
  async function keepableCard(gymId: string, linkId: string): Promise<{ type: string; bankName: string | null; last4: string } | null | 'used'> {
    return scope(gymId, async tx => {
      const [link] = await tx.select().from(signedLinks).where(eq(signedLinks.id, linkId));
      if (!link || link.gymId !== gymId || link.revokedAt || link.expiresAt <= clock.now()
        || !['pay_invoice', 'update_card', 'onboarding'].includes(link.purpose)) missing();
      if (link.usedAt) return 'used';
      const [household] = await tx.select().from(households).where(eq(households.id, link.householdId));
      if (!household) missing();
      if (link.purpose !== 'onboarding') return null;
      const method = await keptMethod(tx, gymId, household);
      return method ? { type: method.type, bankName: method.bankName, last4: method.last4! } : null;
    });
  }
  /**
   * Called by an authenticated browser receipt or the webhook's persisted link/session association. `keepCard` (an onboarding
   * link's own page only) completes without card setup when the household's default method is still usable, rechecked here
   * under the link lock, and every waiver is signed. It calls no provider and changes no payment method.
   */
  async function complete(gymId: string, linkId: string, sessionId: string | null, keepCard = false) {
    let session: CheckoutSession | null = null;
    // Keeping a card never reads the provider, even with an earlier Checkout's receipt; that one completes by its webhook.
    if (sessionId && !keepCard) {
      const provider = await options.paymentsFor(gymId);
      const found = await provider.readPaymentObject({ kind: 'checkout', id: sessionId });
      if (found.status === 'found' && found.value.kind === 'checkout') session = found.value.object;
      if (session?.metadata.gymId === gymId && session.metadata.linkId === linkId) {
        // Only a card setup saves a method; a paid Checkout's return needs no catch-up.
        if (session.mode === 'setup') await caughtUp(gymId);
        await recoverCard(gymId, linkId, session, provider);
      }
    }
    return scope(gymId, async tx => {
      const { link, household } = await locked(tx, gymId, linkId, true);
      if (link.usedAt) return true;
      if (keepCard && link.purpose === 'onboarding') {
        const kept = await keptMethod(tx, gymId, household);
        const people = kept ? await tx.select({ id: members.id }).from(members)
          .where(and(eq(members.householdId, link.householdId), isNull(members.anonymizedAt))) : [];
        if (kept && await signedLinkWaiversComplete(tx, people.map(m => m.id))) {
          await tx.update(signedLinks).set({ usedAt: clock.now() }).where(eq(signedLinks.id, linkId));
          await writeAudit(tx, { gymId, actorKind: 'system', action: 'signed_link.card_kept', targetType: 'signed_link', targetId: linkId,
            before: null, after: { paymentMethodId: kept.id }, occurredAt: clock.now() });
          await audit(tx, gymId, 'signed_link.used', linkId);
          await completeCampaignIn(tx, gymId, link.campaignId, clock.now());
          return true;
        }
      }
      if (!session) return false;
      const tagged = session.metadata.linkId !== undefined;
      // What this link's own Checkout paid counts even when the invoice has since stored another page, or the household
      // another customer: the recorded payment says so, also when staff recorded it themselves.
      const [recorded] = tagged && link.purpose === 'pay_invoice' && session.chargeId ? await tx.select({ id: payments.id }).from(payments)
        .where(and(eq(payments.invoiceId, link.invoiceId!), eq(payments.paymentIntentId, session.chargeId))) : [];
      if (tagged) {
        if (session.status !== 'complete' || session.metadata.gymId !== gymId || session.metadata.linkId !== linkId) return false;
        if (link.purpose === 'pay_invoice' && reviewState(await refusedSession(tx, session.id)) === 'open') waitsForGym();
        if (session.customerId !== household.stripeCustomerId && !recorded) return false;
        const starts = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
          eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'signed_link'), eq(auditEvents.targetId, linkId),
          eq(auditEvents.action, link.purpose === 'pay_invoice' ? 'billing.checkout.started' : 'billing.card_setup.started')));
        if (!starts.some(({ after }) => after !== null && typeof after === 'object'
          && 'sessionId' in after && after.sessionId === session.id)) return false;
      }
      // Untagged Checkouts retain the browser-return checks used when they were issued.
      if (link.purpose === 'pay_invoice') {
        const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, link.invoiceId!), eq(invoices.householdId, link.householdId)));
        if (!invoice) missing();
        if (tagged && (session.mode !== 'payment' || !recorded && (session.metadata.invoiceId !== invoice.id || invoice.checkoutSessionId !== session.id))) return false;
        // Only this link's own tagged Checkout can leave the invoice processing; another debit's doesn't use the link.
        if (!(tagged ? ['processing', 'paid', 'partially_refunded', 'refunded'] : ['paid', 'partially_refunded', 'refunded']).includes(invoice.status)) return false;
      } else {
        if (session.status !== 'complete' || session.mode !== 'setup' || session.metadata.gymId !== gymId
          || session.customerId !== household.stripeCustomerId || !session.paymentMethodId) return false;
        const [card] = await tx.select().from(paymentMethods).where(and(eq(paymentMethods.householdId, link.householdId),
          eq(paymentMethods.processorId, session.paymentMethodId), isNull(paymentMethods.revokedAt)));
        if (!card) return false;
        if (link.purpose === 'onboarding') {
          const people = await tx.select({ id: members.id }).from(members).where(and(eq(members.householdId, link.householdId), isNull(members.anonymizedAt)));
          if (!await signedLinkWaiversComplete(tx, people.map(m => m.id))) return false;
        }
      }
      await tx.update(signedLinks).set({ usedAt: clock.now() }).where(eq(signedLinks.id, linkId));
      await audit(tx, gymId, 'signed_link.used', linkId);
      await completeCampaignIn(tx, gymId, link.campaignId, clock.now());
      return true;
    });
  }
  /** Whether the link's unpaid invoice waits for the gym to check a completed Checkout, so its page offers no second payment. */
  async function waiting(gymId: string, linkId: string): Promise<boolean> {
    return scope(gymId, async tx => {
      const [row] = await tx.select({ id: invoices.id, status: invoices.status }).from(signedLinks)
        .innerJoin(invoices, and(eq(invoices.id, signedLinks.invoiceId), eq(invoices.householdId, signedLinks.householdId)))
        .where(and(eq(signedLinks.id, linkId), eq(signedLinks.purpose, 'pay_invoice')));
      return !!row && ['open', 'past_due'].includes(row.status) && await openCheckoutReview(tx, row.id) !== undefined;
    });
  }
  return { start, complete, keepableCard, waiting };
}
