// SPDX-License-Identifier: AGPL-3.0-only
import { forGym, type payments, type refunds } from '@plaingym/db';
import { AppError, createTranslator, englishLanguage, type Clock, type Translator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { cardChargeIssue } from '@plaingym/shared/money';
import type { BankFailureCode, InvoiceSnapshot } from '../../../core/interfaces/invoice-transitions.js';
import type { GymSettingsAccessor } from '../../../core/interfaces/gym-settings.js';
import { createEmailDeliveries, DeliveryError, deliveryAcceptance, recipientDigest, type Email, type EmailMessage } from '../../../infra/email/index.js';
import { releaseUndisclosed } from '../../../infra/email/deliveries.js';
import { renderReceipt } from '../../../emails/billing/transitions.js';
import { clock as defaultClock } from '../../../core/clock.js';
import { formatMoney } from '../../../core/money.js';
import { createContextTranslator, currentLanguage, personLocale, withLocale, type GymLocale, type Locale } from '../../../core/language.js';
import { readGymLocale } from '../../../core/tenancy-locale.js';
import type { OverAsking } from '../collection.js';
import { householdLocaleIn, type StaffRecipient } from '../recipient-locale.js';
import type { PaidPack } from '../packs/lost-payment.js';
import { paidByHand } from '../paid-by-hand.js';
import type { RefusedCheckout } from '../refused-checkout.js';
import { createSignedLinksIn, createSignedLinksService } from '../../links/service.js';
import { householdRecipient } from '../../members/household-recipient.js';

export interface TransitionNotice {
  bankCode?: BankFailureCode;
  gymId: string;
  /** The persisted work this notice belongs to, stable across its job's retries: the effect, or a resend request's job.
   * Each failed charge and each requested receipt has its own, so a reminder or a resend gets its own send key. */
  generation: string;
  invoice: InvoiceSnapshot;
  payment?: typeof payments.$inferSelect;
}
type PrivateRefundNote = { credits: number; reinstated: boolean; expired?: boolean; fresh?: number };
/** Staff are told about a duplicate card payment (the default), a processor refund that failed (`reversed` when it
 * failed after it was reported successful), a duplicate payment's reservation released with no processor refund, with
 * what isn't recorded as refunded, an app-created refund that was canceled, or a staff refund the app released on its own. */
export type StaffNotice = TransitionNotice & ({ reason?: 'duplicate_payment' }
  /** `reversedCredits`: class pack credits the full refund took back, which staff restore by adjustment if owed.
   * `privateCredits`: private lesson pack credits it took back, whether they have been put back, whether onto a lot
   * that had expired, and the fresh credits given then for lessons the gym cancelled. */
  | { reason: 'refund_failed'; refund: typeof refunds.$inferSelect; reversed?: boolean; reversedCredits?: number;
    privateCredits?: PrivateRefundNote }
  | { reason: 'refund_canceled'; refund: typeof refunds.$inferSelect }
  | { reason: 'duplicate_released'; unrefundedCents: number }
  /** A Stripe payment made before staff recorded its invoice as paid by hand, reported after: nothing refunds it but staff. */
  | { reason: 'paid_by_hand' }
  /** A staff refund the app released before it reached the processor: the payer may still be owed it. */
  | { reason: 'refund_released'; refund: typeof refunds.$inferSelect }
  /** A pending processor refund Stripe reported missing, released so an external refund could be recorded. */
  | { reason: 'refund_missing'; refund: typeof refunds.$inferSelect }
  /** Stripe later reported success for a refund released as missing; billing kept the release for staff to reconcile. */
  | { reason: 'refund_found'; refund: typeof refunds.$inferSelect }
  /** Stripe then reported that found refund failed: staff who acted on the found notice recheck it. */
  | { reason: 'refund_found_failed'; refund: typeof refunds.$inferSelect }
  /** A released reservation did reach Stripe after its release notice. */
  | { reason: 'refund_arrived'; refund: typeof refunds.$inferSelect }
  /** A class pack paid for a member erased before it was paid: its credits weren't granted. */
  | { reason: 'credits_not_granted'; credits: number }
  /** A private lesson pack paid for a member erased before it was paid: its lesson credits weren't granted. */
  | { reason: 'private_credits_not_granted'; credits: number }
  /** A completed Checkout whose payment billing couldn't record: staff settle it on the invoice. */
  | { reason: 'checkout_refused'; checkout: RefusedCheckout }
  /** A dispute of such a payment, which no invoice shows until staff record it: Stripe wants an answer by a date. */
  | { reason: 'checkout_disputed'; checkout: RefusedCheckout }
  /** A lost dispute took `reversedCents` of the payment back: nothing collects it again unless staff choose to. `pack`: what
   * the payment bought, whose credits nothing takes back either, so staff review it. `lessonCancelled`: it paid for a cancelled
   * private lesson whose payment comes back, which staff can't collect again. A payment left to staff (`paidByHand`) has its
   * own wording: the invoice stays paid by the payment they recorded, so it can't collect again either. */
  | { reason: 'dispute_lost'; disputeId: string; reversedCents: number; pack?: PaidPack; lessonCancelled?: true }
  /** A late refund left invoices that collect a lost payment of `invoice` again asking for more than is still owed. */
  | { reason: 'collection_too_high'; asking: readonly OverAsking[] });
export interface TransitionNotifications {
  receipt(notice: TransitionNotice, options?: { emailOnly?: boolean }): Promise<void>;
  dunning(notice: TransitionNotice & { actionRequired: boolean }): Promise<void>;
  staffNotice(notice: StaffNotice): Promise<void>;
}
// English messages live in locales/en/billing/transitions.json, and each language's beside them.
const defaultTranslator = createTranslator(locales.en ?? {});
const languageTranslator = createContextTranslator();
/** Renders in the current locale (`withLocale`): another language reads its own catalog, with English for what it
 * lacks; in English, `translator` (the runtime's) comes first, as before. */
export function billingTranslator(translator?: Translator): Translator {
  return (key, values) => {
    if (currentLanguage() !== englishLanguage) return languageTranslator(key, values);
    const translated = translator?.(key, values);
    return translated && translated !== key ? translated : defaultTranslator(key, values);
  };
}
export function bankFailureMessage(code: BankFailureCode) {
  return code === 'payment_method_unusable' ? 'bankUnusable' : 'bankFailed';
}
export function trustedBillingOrigin(value: string): URL {
  const origin = new URL(value);
  if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('Invalid billing notification origin');
  return origin;
}
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Runtime supplies the gym SMTP resolver (or demo outbox), trusted origin and staff recipients. */
export function createTransitionNotifications(options: {
  scope?: typeof forGym;
  clock?: Clock;
  settings: GymSettingsAccessor;
  prepare(gymId: string): Promise<{ email: Email; origin: string; t?: Translator; gymName?: string }>;
  /** Each staff recipient with their own language; a bare address reads the gym's. */
  staffRecipients(gymId: string): Promise<readonly (string | StaffRecipient)[]>;
  sms?: Pick<TransitionNotifications, 'receipt' | 'dunning'>;
}): TransitionNotifications {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const links = createSignedLinksService({ scope, clock });
  const deliveries = createEmailDeliveries({ scope, clock });
  async function deliver(notice: TransitionNotice, kind: 'receipt' | 'failed' | 'action' | 'duplicate' | 'duplicateReleased' | 'paidByHand' | 'refundFailed' | 'refundReleased'
    | 'refundCanceled' | 'refundArrived' | 'refundReversed' | 'refundMissing' | 'refundFound' | 'refundFoundFailed' | 'creditsNotGranted'
    | 'privateCreditsNotGranted' | 'checkoutRefused' | 'checkoutDisputed' | 'disputeLost' | 'collectionTooHigh',
    subject: { purpose: string; id: string }, amountCents?: number, credits?: number, privateCredits?: PrivateRefundNote, checkout?: RefusedCheckout,
    pack?: PaidPack, lessonCancelled = false, asking: readonly OverAsking[] = []) {
    assertNoTransaction('invoice notification');
    const { gymId, invoice } = notice;
    const staff = kind === 'duplicate' || kind === 'duplicateReleased' || kind === 'paidByHand' || kind === 'refundFailed' || kind === 'refundReversed' || kind === 'refundReleased'
      || kind === 'refundMissing' || kind === 'refundFound' || kind === 'refundFoundFailed' || kind === 'creditsNotGranted' || kind === 'refundArrived'
      || kind === 'refundCanceled' || kind === 'privateCreditsNotGranted' || kind === 'checkoutRefused'
      || kind === 'checkoutDisputed' || kind === 'disputeLost' || kind === 'collectionTooHigh';
    const listed = staff ? await options.staffRecipients(gymId) : await memberRecipients(gymId, invoice.householdId);
    // One message per address, in the language listed with its first appearance.
    const recipients = new Map<string, string | null | undefined>();
    for (const entry of listed) {
      const { email, language } = typeof entry === 'string' ? { email: entry, language: undefined } : entry;
      if (!recipients.has(email)) recipients.set(email, language);
    }
    if (!recipients.size) {
      if (staff) throw new Error('No staff recipient configured for billing staff notices');
      return;
    }
    const base = `billing.${subject.purpose}:${subject.id}:${notice.generation}`;
    // Staff notices have one key per recipient, whatever language it is in, so a retry reaches only those the message
    // provably did not reach. A member notice has one recipient and no address in its key: an erased member's address
    // leaves nothing behind, and an address changed between retries gets no second notice.
    const keyFor = (to: string) => staff ? `${base}:${recipientDigest(to)}` : base;
    // Cache the promise, including a failure, so one notice resolves SMTP at most once and settled notices need none.
    let preparation: Promise<Awaited<ReturnType<typeof options.prepare>>> | undefined;
    const prepare = () => preparation ??= options.prepare(gymId);
    // Each staff member reads their own language, else the gym's; a household's notice follows the person at its billing
    // address. Read once per notice, and only when something is sent.
    let gymReading: Promise<GymLocale> | undefined, householdReading: Promise<Locale> | undefined;
    const locale = async (language: string | null | undefined): Promise<Locale> => staff
      ? personLocale(language, await (gymReading ??= scope(gymId, tx => readGymLocale(tx, gymId))))
      : householdReading ??= scope(gymId, tx => householdLocaleIn(tx, gymId, invoice.householdId));
    const context = { gymId, actor: { kind: 'system' as const } };
    const manualPayment = !notice.bankCode && (kind === 'action' || kind === 'failed') && !!cardChargeIssue(invoice.amountCents, invoice.currency);
    let failure: unknown;
    for (const [to, language] of recipients) {
      try {
        if (!to || /[\r\n\0]/.test(to)) throw new Error('Invalid billing email recipient');
        if (!staff && !(await options.settings.get(gymId)).memberEmailsEnabled) return;
        const key = keyFor(to);
        // Only fresh keys and proven non-sends need SMTP. Reserve checks again under lock if another worker wins the race.
        const state = await deliveries.state(gymId, key);
        if (state === 'accepted' || state === 'unknown') continue;
        if (state === 'sending') throw new AppError('conflict', 'This email is still being sent');
        const prepared = await prepare(), origin = trustedBillingOrigin(prepared.origin), t = billingTranslator(prepared.t);
        const pending = await scope(gymId, async tx => {
          const reservation = await deliveries.reserve(tx, gymId, key);
          if (!reservation) return;
          const linkFields = { householdId: invoice.householdId, expiresAt: new Date(clock.now().getTime() + 21 * 86400_000).toISOString() };
          const created = (kind === 'action' || kind === 'failed') && !manualPayment
            ? await createSignedLinksIn(tx, context, [{ ...linkFields, purpose: 'pay_invoice', invoiceId: invoice.id },
              { ...linkFields, purpose: 'update_card' }], clock.now()) : [];
          await deliveries.remember(tx, reservation, { linkIds: created.map(item => item.link.id) });
          return { reservation, created };
        });
        if (!pending) continue;
        const { created, reservation } = pending;
        let attempted = false, cleaned = false;
        async function cleanup() {
          cleaned = true;
          await releaseUndisclosed(created.map(item => () => links.revoke(context, item.link.id)), () => deliveries.release(reservation),
            'Billing email cleanup failed');
        }
        try {
          const recipientLocale = await locale(language);
          // Render before the attempt starts, so a render failure still releases the key as a definite non-send.
          const outgoing = await withLocale(recipientLocale, async (): Promise<EmailMessage> => {
            const payUrl = pending.created[0] ? new URL(`/l/${pending.created[0].token}`, origin).href : '';
            const updateUrl = pending.created[1] ? new URL(`/l/${pending.created[1].token}`, origin).href : '';
            const values = { number: invoice.number, amount: formatMoney(amountCents ?? notice.payment?.amountCents ?? invoice.amountCents,
              invoice.currency, recipientLocale.formattingLocale), payUrl, updateUrl, credits: credits ?? 0, count: credits ?? 0,
              ...(checkout ? { paymentId: checkout.paymentIntentId, reason: t(`billing/transitions:checkoutMismatch.${checkout.mismatch}`),
                reported: formatMoney(checkout.reportedAmountCents, checkout.reportedCurrency, recipientLocale.formattingLocale) } : {}) };
            const message = notice.bankCode ? bankFailureMessage(notice.bankCode) : manualPayment ? 'manual' : kind;
            const title = t(`billing/transitions:${message}Subject`, values);
            const refundNote = kind === 'refundFailed' || kind === 'refundReversed';
            const creditsNote = credits && refundNote ? '\n\n' + t('billing/transitions:creditsReversedNote', values) : '';
            const privateNote = privateCredits && refundNote ? '\n\n' + t(!privateCredits.reinstated ? 'billing/transitions:privateCreditsReversedNote'
              : privateCredits.expired ? 'billing/transitions:privateCreditsExpiredNote' : 'billing/transitions:privateCreditsReinstatedNote',
            { credits: privateCredits.credits, count: privateCredits.credits })
              + (privateCredits.fresh ? ' ' + t('billing/transitions:privateCreditsFreshNote',
                { credits: privateCredits.fresh, count: privateCredits.fresh }) : '') : '';
            // With no credits left there is nothing to review or remove, so the note only says so.
            const packNote = pack ? '\n\n' + t(`billing/transitions:disputeLost${pack.kind === 'class' ? 'Class' : 'Private'}Pack${pack.unused ? '' : 'Used'}Note`,
              { pack: pack.name, used: pack.used, unused: pack.unused }) : '';
            const money = (cents: number) => formatMoney(cents, invoice.currency, recipientLocale.formattingLocale);
            const askingNotes = asking.map(row => '\n\n' + t(`billing/transitions:collectionTooHigh.${row.state}`, { number: invoice.number,
              collecting: row.number, asked: money(row.amountCents), owed: money(row.owedCents), difference: money(row.overCents) })).join('');
            const leftToStaff = kind === 'disputeLost' && notice.payment && paidByHand(notice.payment);
            const text = t(`billing/transitions:${leftToStaff ? 'disputeLostPaidByHand' : lessonCancelled ? 'disputeLostLesson' : message}Body`, values) + creditsNote + privateNote + packNote
              + askingNotes;
            if (kind === 'receipt') {
              const gymName = prepared.gymName?.trim() || t('billing/transitions:receiptGymFallback');
              return { to, ...await renderReceipt({ gymName, number: values.number, amount: values.amount,
                language: recipientLocale.language }, t) };
            }
            let html = escape(text).replaceAll('\n', '<br>');
            if (notice.bankCode) {
              for (const url of [payUrl, updateUrl].filter(Boolean)) {
                const href = escape(url);
                html = html.replaceAll(href, `<a href="${href}" style="word-break:break-all">${href}</a>`);
              }
            }
            return { to, subject: title, text, html: `<p>${html}</p>` };
          });
          if (!staff && !(await options.settings.get(gymId)).memberEmailsEnabled) {
            await cleanup();
            return;
          }
          attempted = true;
          const sent = await deliveries.attempt(pending.reservation, prepared.email, outgoing);
          if (sent.status === 'suppressed' && (staff || pending.created.length))
            throw new DeliveryError('not_accepted', staff ? 'Staff notice was suppressed' : 'Dunning email was suppressed');
        } catch (error) {
          // A cleanup that already ran (member email turned off) reports its own failure; don't run it twice.
          // Both errors are in the list; the aggregate needs no separate cause.
          let failed = error;
          if (!cleaned && (!attempted || deliveryAcceptance(error) === 'not_accepted')) {
            try { await cleanup(); }
            catch (cleanupError) { failed = new AggregateError([error, cleanupError], 'Billing email and cleanup failed'); }
          }
          throw failed;
        }
      } catch (error) {
        // A refused staff address must not prevent the other recipients from getting the notice.
        if (!staff) throw error;
        failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
  }

  async function memberRecipients(gymId: string, householdId: string): Promise<string[]> {
    if (!(await options.settings.get(gymId)).memberEmailsEnabled) return [];
    return scope(gymId, async tx => {
      const recipient = await householdRecipient(tx, gymId, householdId);
      return recipient && !recipient.suppressed ? [recipient.email] : [];
    });
  }
  return {
    async receipt(notice, request) {
      await deliverBillingChannels(() => deliver(notice, 'receipt', { purpose: 'receipt', id: notice.invoice.id }),
        options.sms && !request?.emailOnly ? () => options.sms!.receipt(notice) : undefined);
    },
    // The purpose doesn't name the wording: one failed charge gets one notice, even if its attempt's status changes.
    async dunning(notice) {
      await deliverBillingChannels(() => deliver(notice, notice.actionRequired ? 'action' : 'failed', { purpose: 'dunning', id: notice.invoice.id }),
        options.sms ? () => options.sms!.dunning(notice) : undefined);
    },
    async staffNotice(notice) {
      if (notice.reason === 'refund_failed')
        await deliver(notice, notice.reversed ? 'refundReversed' : 'refundFailed', { purpose: 'refund_failure', id: notice.refund.id }, notice.refund.amountCents,
          notice.reversedCredits, notice.privateCredits);
      else if (notice.reason === 'refund_canceled')
        await deliver(notice, 'refundCanceled', { purpose: 'refund_canceled', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'refund_released')
        await deliver(notice, 'refundReleased', { purpose: 'refund_released', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'refund_missing')
        await deliver(notice, 'refundMissing', { purpose: 'refund_missing', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'refund_found')
        await deliver(notice, 'refundFound', { purpose: 'refund_found', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'refund_found_failed')
        await deliver(notice, 'refundFoundFailed', { purpose: 'refund_found_failed', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'refund_arrived')
        await deliver(notice, 'refundArrived', { purpose: 'refund_arrived', id: notice.refund.id }, notice.refund.amountCents);
      else if (notice.reason === 'credits_not_granted')
        await deliver(notice, 'creditsNotGranted', { purpose: 'credits_not_granted', id: notice.invoice.id }, undefined, notice.credits);
      else if (notice.reason === 'private_credits_not_granted')
        await deliver(notice, 'privateCreditsNotGranted', { purpose: 'private_credits_not_granted', id: notice.invoice.id }, undefined, notice.credits);
      else if (notice.reason === 'checkout_refused' || notice.reason === 'checkout_disputed')
        await deliver(notice, notice.reason === 'checkout_refused' ? 'checkoutRefused' : 'checkoutDisputed',
          { purpose: notice.reason, id: notice.checkout.paymentIntentId }, undefined, undefined, undefined, notice.checkout);
      // One per dispute, however often failed refunds bring its reversal back: the key names the invoice, not the effect.
      else if (notice.reason === 'dispute_lost')
        await deliver({ ...notice, generation: notice.invoice.id }, 'disputeLost', { purpose: 'dispute_lost', id: notice.disputeId }, notice.reversedCents,
          undefined, undefined, undefined, notice.pack, notice.lessonCancelled);
      // One per lowering of a reversal: each is its own effect, whose ID is in the key.
      else if (notice.reason === 'collection_too_high')
        await deliver(notice, 'collectionTooHigh', { purpose: 'collection_too_high', id: notice.invoice.id }, undefined, undefined, undefined,
          undefined, undefined, undefined, notice.asking);
      else if (notice.reason === 'duplicate_released')
        await deliver(notice, 'duplicateReleased', { purpose: 'duplicate_released', id: notice.payment?.id ?? notice.invoice.id }, notice.unrefundedCents);
      else if (notice.reason === 'paid_by_hand')
        await deliver(notice, 'paidByHand', { purpose: 'paid_by_hand', id: notice.payment?.id ?? notice.invoice.id });
      else await deliver(notice, 'duplicate', { purpose: 'duplicate_payment', id: notice.payment?.id ?? notice.invoice.id });
    },
  };
}

/** Each channel reaches its own durable outcome even when the other channel fails. */
export async function deliverBillingChannels(email: () => Promise<void>, sms?: () => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  for (const send of [email, sms]) if (send) {
    try { await send(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}
