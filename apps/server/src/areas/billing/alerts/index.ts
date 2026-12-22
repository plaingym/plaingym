// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, eq, gt, isNotNull, isNull, notInArray, or } from 'drizzle-orm';
import { auditEvents, forGym, invoiceDisputeRecords, invoices, paymentMethods, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, canStaff, type Clock, type Translator } from '@plaingym/shared';
import { dateSchema, extensionDashboardWidgetSchema, idSchema, terminalDisputeStatuses } from '@plaingym/shared/contracts';
import { addDays, localDate, zonedInstant } from '@plaingym/shared/time';
import { z } from 'zod';
import { clock as defaultClock } from '../../../core/clock.js';
import type { DashboardWidgetProvider } from '../../../core/interfaces/extensions.js';
import type { GymSettingsAccessor } from '../../../core/interfaces/gym-settings.js';
import type { AccountService } from '../../../infra/auth/accounts.js';
import { createEmailDeliveries, deliveryAcceptance, type Email } from '../../../infra/email/index.js';
import type { JobContext, Jobs } from '../../../infra/jobs/index.js';
import { renderBillingAlert } from '../../../emails/billing/alerts.js';
import { createSignedLinksService } from '../../links/service.js';
import { householdRecipient } from '../../members/household-recipient.js';
import { alertedDispute, unalertedDisputes, unalertedOtherDisputes } from './disputes.query.js';
import type { CardExpirySms } from './sms.js';
import { trustedBillingOrigin } from '../transitions/notifications.js';
import { cardForCycle, smsCardKey } from './cards.query.js';
import { privateRefundOwed, privateRefundOwedKey, refundOwedRoles } from './refund-owed.js';
import { personLocale, withLocale, type Locale } from '../../../core/language.js';
import { readGymLocale } from '../../../core/tenancy-locale.js';
import { householdLocaleIn, staffLanguagesIn } from '../recipient-locale.js';
export { needsCardExpiryAlert } from './cards.query.js';

export const sendAlertJob = 'billing.alerts.send';
export const sendCardSmsJob = 'billing.alerts.sms.send';
// Default queue backoff: 1s doubling to a 24h cap. These budgets cover >31 days and >36 hours.
export const cardAlertMaxAttempts = 48;
export const disputeAlertMaxAttempts = 18;
export { terminalDisputeStatuses } from '@plaingym/shared/contracts';
const cardPayload = z.object({ kind: z.literal('card_expiry'), paymentMethodId: idSchema, cycle: dateSchema });
/** A staff alert's languages as they were when it was queued (`staffLanguagesIn`): the gym's, and each staff user's own
 * that differs. Fixed with the job, so a retry groups the recipients as the first attempt did. Absent: all read the gym's. */
const staffLanguages = z.object({ gym: z.string(), staff: z.record(z.string(), z.string()) }).optional();
const disputePayload = z.object({ kind: z.literal('dispute'), invoiceId: idSchema, disputeId: z.string().min(1), languages: staffLanguages });
/** A cancelled private lesson whose payment staff owe back: cash, check or other, or one a Stripe disconnect left to them. */
const refundOwedPayload = z.object({ kind: z.literal('private_refund_owed'), bookingId: idSchema, languages: staffLanguages });
/** The staff roles a dispute alert goes to. */
const disputeRoles = ['owner'] as const;
// Read from stored jobs: a newer release may add keys, which this one ignores after a rollback.
export const alertPayloadSchema = z.discriminatedUnion('kind', [cardPayload, disputePayload, refundOwedPayload]);
export const refundOwedAlertMaxAttempts = 18;
export { privateRefundOwedKey } from './refund-owed.js';
/** Job idempotency keys and durable send-state keys: both are kept permanently. */
const cardKey = (paymentMethodId: string, cycle: string) => `billing.alert.card_expiry:${paymentMethodId}:${cycle}`;
const disputeKey = (disputeId: string) => `billing.alert.dispute:${disputeId}`;
export type AlertPayload = z.infer<typeof alertPayloadSchema>;


export interface BillingAlertsOptions {
  scope?: typeof forGym;
  clock?: Clock;
  jobs: Jobs;
  settings: GymSettingsAccessor;
  accounts: Pick<AccountService, 'staffLogins'>;
  /** Runtime supplies the gym SMTP transport or demo outbox and its trusted canonical origin. */
  prepare(gymId: string): Promise<{ email: Email; origin: string; gymName?: string; t?: Translator }>;
  sms?: CardExpirySms;
}

export function createBillingAlerts(options: BillingAlertsOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const links = createSignedLinksService({ scope, clock });
  const deliveries = createEmailDeliveries({ scope, clock });
  /**
   * The staff addresses grouped by the language each reads: their own as the alert was queued, else the gym's. Each group
   * is one message. The gym's language keeps the alert's plain key, which was the one message to every recipient before
   * staff alerts followed each reader; another language has a key of its own.
   */
  async function staffGroups(gymId: string, key: string, logins: readonly { userId: string; email: string }[],
    languages: z.infer<typeof staffLanguages>) {
    const gymLocale = await scope(gymId, tx => readGymLocale(tx, gymId));
    const gym = personLocale(languages?.gym, gymLocale).language, seen = new Set<string>();
    const groups = new Map<string, { locale: Locale; key: string; to: string[] }>();
    for (const login of logins) {
      const to = recipient(login.email);
      if (seen.has(to)) continue;
      seen.add(to);
      const locale = personLocale(languages?.staff[login.userId] ?? languages?.gym, gymLocale);
      const group = groups.get(locale.language);
      if (group) group.to.push(to);
      else groups.set(locale.language, { locale, to: [to], key: locale.language === gym ? key : `${key}:${locale.language}` });
    }
    return [...groups.values()];
  }
  async function ready(gymId: string) {
    try {
      const prepared = await options.prepare(gymId);
      trustedBillingOrigin(prepared.origin);
      return true;
    } catch {
      // Readiness must not consume the permanent delivery key. A later scan can try again.
      return false;
    }
  }
  async function emailCardForCycle(gymId: string, paymentMethodId: string, timezone: string) {
    return scope(gymId, async tx => {
      const candidate = await cardForCycle(tx, paymentMethodId, localDate(clock.now(), timezone));
      if (!candidate) return;
      const household = await householdRecipient(tx, gymId, candidate.card.householdId);
      if (!household || household.suppressed) return;
      return { ...candidate, email: household.email, locale: await householdLocaleIn(tx, gymId, candidate.card.householdId) };
    });
  }
  async function cardExpiry(gymId: string) {
    const gym = await options.settings.get(gymId);
    const smsEnabled = await options.sms?.enabled(gymId) ?? false;
    const emailEnabled = gym.memberEmailsEnabled && await ready(gymId);
    if (!smsEnabled && !emailEnabled) return;
    let cursor: string | undefined;
    for (;;) {
      const cards = await scope(gymId, tx => tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(
        eq(paymentMethods.isDefault, true), isNull(paymentMethods.revokedAt), cursor ? gt(paymentMethods.id, cursor) : undefined))
        .orderBy(asc(paymentMethods.id)).limit(100));
      for (const { id } of cards) {
        const candidate = await scope(gymId, async tx => {
          const found = await cardForCycle(tx, id, localDate(clock.now(), gym.timezone));
          if (!found) return;
          const household = emailEnabled ? await householdRecipient(tx, gymId, found.card.householdId) : undefined;
          return { ...found, email: !!household && !household.suppressed };
        });
        if (!candidate) continue;
        if (emailEnabled && candidate.email) await options.jobs.enqueue(sendAlertJob,
          { kind: 'card_expiry', paymentMethodId: id, cycle: candidate.cycle } satisfies AlertPayload,
          { gymId, timezone: gym.timezone, idempotencyKey: cardKey(id, candidate.cycle),
            maxAttempts: cardAlertMaxAttempts });
        if (smsEnabled) await options.jobs.enqueue(sendCardSmsJob,
          { kind: 'card_expiry', paymentMethodId: id, cycle: candidate.cycle } satisfies AlertPayload,
          { gymId, timezone: gym.timezone, idempotencyKey: smsCardKey(id, candidate.cycle),
            maxAttempts: cardAlertMaxAttempts });
      }
      if (cards.length < 100) return;
      cursor = cards.at(-1)!.id;
    }
  }
  /** Mail and an owner address are checked before the permanent key is used, so a later scan can still recover. */
  async function disputeReady(gymId: string) {
    if (!await ready(gymId)) return false;
    return (await options.accounts.staffLogins(gymId, disputeRoles)).map(login => recipient(login.email)).length > 0;
  }
  const disputeLanguages = (gymId: string) => scope(gymId, tx => staffLanguagesIn(tx, gymId, disputeRoles));
  const enqueueDispute = (gymId: string, timezone: string, invoiceId: string, disputeId: string, languages: z.infer<typeof staffLanguages>) =>
    options.jobs.enqueue(sendAlertJob, { kind: 'dispute', invoiceId, disputeId, ...(languages ? { languages } : {}) } satisfies AlertPayload,
      { gymId, timezone, idempotencyKey: disputeKey(disputeId), maxAttempts: disputeAlertMaxAttempts });
  async function disputes(gymId: string) {
    const gym = await options.settings.get(gymId);
    if (!await disputeReady(gymId)) return;
    const languages = await disputeLanguages(gymId);
    // Include already resolved disputes: an owner must still learn about one resolved between polls.
    let cursor: string | undefined;
    for (;;) {
      const rows = await scope(gymId, tx => unalertedDisputes(tx, gymId, cursor));
      for (const row of rows) await enqueueDispute(gymId, gym.timezone, row.id, row.disputeId!, languages);
      if (rows.length < 100) break;
      cursor = rows.at(-1)!.id;
    }
    // An invoice names one of its disputes, and the owner hears of each.
    cursor = undefined;
    for (;;) {
      const rows = await scope(gymId, tx => unalertedOtherDisputes(tx, gymId, cursor));
      for (const row of rows) await enqueueDispute(gymId, gym.timezone, row.id, row.disputeId, languages);
      if (rows.length < 100) return;
      cursor = rows.at(-1)!.recordId;
    }
  }
  /** Called after a dispute is recorded (webhook or restore). The scan's key makes the two paths send one notice. */
  async function publishDispute(gymId: string, invoiceId: string, disputeId: string) {
    const gym = await options.settings.get(gymId);
    if (await disputeReady(gymId)) await enqueueDispute(gymId, gym.timezone, invoiceId, disputeId, await disputeLanguages(gymId));
  }
  const targetType = (kind: AlertPayload['kind']) => kind === 'card_expiry' ? 'payment_method' : 'invoice';
  const write = (tx: Transaction, gymId: string, kind: AlertPayload['kind'], targetId: string, after: Record<string, unknown>, outcome: string) =>
    writeAudit(tx, { gymId, actorKind: 'system', action: `billing.alert.${kind}.${outcome}`,
      targetType: targetType(kind), targetId, after, occurredAt: clock.now() });
  async function audit(gymId: string, kind: AlertPayload['kind'], targetId: string, after: Record<string, unknown>, outcome = 'sent') {
    await scope(gymId, tx => write(tx, gymId, kind, targetId, after, outcome));
  }
  /** Repairs an outcome audit a crash lost after the send state was recorded; `match` names the cycle or dispute. The
   * alert's card or invoice row is locked, so concurrent attempts write one audit between them. A dispute's record is marked
   * with it, for the scan of the disputes no invoice names (`unalertedOtherDisputes`). */
  async function auditOnce(gymId: string, kind: AlertPayload['kind'], targetId: string, match: Record<string, string>, outcome: string) {
    await scope(gymId, async tx => {
      if (kind === 'card_expiry') await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.id, targetId)).for('update');
      else await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, targetId)).for('update');
      const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
        eq(auditEvents.gymId, gymId), eq(auditEvents.action, `billing.alert.${kind}.${outcome}`), eq(auditEvents.targetType, targetType(kind)),
        eq(auditEvents.targetId, targetId)));
      const [field, value] = Object.entries(match)[0]!;
      if (!rows.some(row => (row.after as Record<string, unknown> | null)?.[field] === value)) await write(tx, gymId, kind, targetId, match, outcome);
      if (kind === 'dispute') await tx.update(invoiceDisputeRecords).set({ ownerAlertedAt: clock.now() }).where(and(
        eq(invoiceDisputeRecords.invoiceId, targetId), eq(invoiceDisputeRecords.disputeId, match.disputeId!), isNull(invoiceDisputeRecords.ownerAlertedAt)));
    });
  }
  async function send(payload: unknown, context: JobContext) {
    await sendEmail(alertPayloadSchema.parse(payload), context);
  }
  async function sendSms(payload: unknown, context: JobContext) {
    const work = cardPayload.parse(payload);
    await options.sms?.send(context.gymId, work.paymentMethodId, work.cycle);
  }
  async function sendEmail(work: AlertPayload, context: JobContext) {
    const gymId = context.gymId;
    const gym = await options.settings.get(gymId);
    if (work.kind === 'card_expiry') {
      if (!gym.memberEmailsEnabled) return;
      let candidate = await emailCardForCycle(gymId, work.paymentMethodId, gym.timezone);
      if (!candidate || candidate.cycle !== work.cycle) return;
      // An accepted or possibly accepted notice is never sent again, so no second link is minted for it.
      const key = cardKey(work.paymentMethodId, work.cycle), sent = await deliveries.state(gymId, key);
      if (sent === 'sending') throw new Error('Card expiry alert is still being sent');
      if (sent === 'accepted') await auditOnce(gymId, work.kind, work.paymentMethodId, { cycle: work.cycle }, 'sent');
      if (sent === 'accepted' || sent === 'unknown') return;
      const prepared = await options.prepare(gymId), origin = trustedBillingOrigin(prepared.origin);
      const created = await links.create({ gymId, actor: { kind: 'system' } }, {
        purpose: 'update_card', householdId: candidate.card.householdId,
        expiresAt: zonedInstant(addDays(work.cycle, 7), '09:00', gym.timezone, { gap: 'shift' })!.toISOString(),
      });
      const revoke = () => links.revoke({ gymId, actor: { kind: 'system' } }, created.link.id);
      let message;
      try {
        // Recheck after preparation/link creation too; a queued notice never follows an old default card.
        candidate = await emailCardForCycle(gymId, work.paymentMethodId, gym.timezone);
        if (!candidate || candidate.cycle !== work.cycle || !(await options.settings.get(gymId)).memberEmailsEnabled) {
          await revoke();
          return;
        }
        const { card, email, locale } = candidate;
        message = { to: recipient(email), ...await withLocale(locale, () => renderBillingAlert({ gymName: prepared.gymName, kind: 'cardExpiry',
          timezone: gym.timezone, dueOn: work.cycle, expiryMonth: card.expiryMonth!, expiryYear: card.expiryYear!,
          url: new URL(`/l/${created.token}`, origin).href }, prepared.t)) };
      } catch (error) {
        await revoke();
        throw error;
      }
      let result;
      try {
        result = await deliveries.send(gymId, key, prepared.email, message);
      } catch (error) {
        // A possibly delivered link stays usable; it is never resent. Anything that provably did not send this
        // link (a refusal, a failed reservation, another attempt in flight) revokes it and retries.
        if (deliveryAcceptance(error) === 'not_accepted') await revoke();
        throw error;
      }
      // Suppressed, or another attempt holds the key: this link was never sent.
      if (result.status !== 'sent') {
        await revoke();
        // Another attempt's notice was accepted after this one's precheck: make sure its audit exists.
        if (result.status === 'skipped' && result.state === 'accepted')
          await auditOnce(gymId, work.kind, work.paymentMethodId, { cycle: work.cycle }, 'sent');
        return;
      }
      await audit(gymId, work.kind, work.paymentMethodId, { cycle: work.cycle, linkId: created.link.id });
    } else if (work.kind === 'private_refund_owed') {
      // Read when it sends: a refund staff have recorded meanwhile leaves nothing owed, and nothing is sent.
      const owed = await scope(gymId, tx => privateRefundOwed(tx, work.bookingId));
      const currency = owed?.currency;
      if (!owed || owed.amountCents <= 0 || !currency) return;
      const groups = await staffGroups(gymId, privateRefundOwedKey(work.bookingId),
        await options.accounts.staffLogins(gymId, refundOwedRoles), work.languages);
      if (!groups.length) throw new Error('No staff email configured for refund alerts');
      const prepared = await options.prepare(gymId);
      const url = new URL('/admin/billing/invoices/' + owed.invoiceId, trustedBillingOrigin(prepared.origin)).href;
      await sendToStaff(gymId, work.kind, owed.invoiceId, { bookingId: work.bookingId }, prepared.email, groups,
        () => renderBillingAlert({ gymName: prepared.gymName, kind: owed.processorCents > 0 ? 'privateRefundOwedStripe' : 'privateRefundOwed',
          timezone: gym.timezone, number: owed.number ?? owed.invoiceId, student: owed.student, lessonType: owed.lessonType, startsAt: owed.startsAt,
          processorCents: owed.processorCents, excessCents: owed.excessCents, otherCurrency: owed.otherCurrency, unanswered: owed.unanswered, disputed: owed.disputed, manualCents: owed.amountCents - owed.processorCents, currency, url },
        prepared.t));
    } else {
      // A test-mode dispute (one a switch to live closed, say, while its alert was queued or retrying) is never sent.
      const invoice = await scope(gymId, tx => alertedDispute(tx, gymId, work.invoiceId, work.disputeId));
      if (!invoice) return;
      const groups = await staffGroups(gymId, disputeKey(work.disputeId), await options.accounts.staffLogins(gymId, disputeRoles), work.languages);
      if (!groups.length) throw new Error('No owner email configured for dispute alerts');
      const prepared = await options.prepare(gymId);
      const url = new URL('/admin/billing/invoices/' + invoice.id, trustedBillingOrigin(prepared.origin)).href;
      await sendToStaff(gymId, work.kind, invoice.id, { disputeId: work.disputeId }, prepared.email, groups,
        () => renderBillingAlert({ gymName: prepared.gymName, kind: 'dispute', timezone: gym.timezone, number: invoice.number ?? invoice.id,
          disputeId: work.disputeId, status: invoice.status ?? 'unknown', url }, prepared.t));
    }
  }
  /**
   * One SMTP message per language group addresses all of its recipients, under the group's own key; a partial acceptance
   * is unknown and never resent. A group refused before acceptance is retried after the others go, and only it: the
   * others' keys are settled. Once none is left to retry, the invoice gets one outcome audit, `uncertain` when a message
   * may or may not have been accepted; `identity` names the dispute or booking in it.
   */
  async function sendToStaff(gymId: string, kind: Exclude<AlertPayload['kind'], 'card_expiry'>, invoiceId: string,
    identity: Record<string, string>, email: Email, groups: readonly { locale: Locale; key: string; to: string[] }[],
    render: () => ReturnType<typeof renderBillingAlert>) {
    let failure: unknown, uncertain = false;
    for (const group of groups) {
      const message = await withLocale(group.locale, render);
      let result;
      try {
        result = await deliveries.send(gymId, group.key, email, { to: group.to.join(', '), ...message });
      } catch (error) {
        // Possibly delivered: never resent. The uncertain audit stops the scan from finding it again.
        if (deliveryAcceptance(error) === 'not_accepted') failure ??= error;
        else uncertain = true;
        continue;
      }
      // A skipped key was settled by an earlier attempt, whose audit a crash may have lost: the audit below repairs it.
      if (result.status === 'skipped') uncertain ||= result.state !== 'accepted';
      else if (result.status === 'suppressed') failure ??= new Error('Staff alert email was suppressed');
    }
    if (failure !== undefined) throw failure;
    await auditOnce(gymId, kind, invoiceId, identity, uncertain ? 'uncertain' : 'sent');
  }
  return { cardExpiry, disputes, publishDispute, send, sendSms };
}
export type BillingAlerts = ReturnType<typeof createBillingAlerts>;

function recipient(value: string): string {
  const email = value.trim();
  if (!/^[^\s@<>,;"\r\n\0]+@[^\s@<>,;"\r\n\0]+$/.test(email)) throw new Error('Invalid billing alert recipient');
  return email;
}

/** The existing count renderer supports this extension; no UI or shared-contract change is needed. */
export function createDisputeAlertProvider(options: { scope?: typeof forGym } = {}): DashboardWidgetProvider<z.infer<typeof extensionDashboardWidgetSchema>> {
  const scope = options.scope ?? forGym;
  return { id: 'billing.disputes', permission: 'billing.read', order: 40, schema: extensionDashboardWidgetSchema,
    async read(context) {
      if (!canStaff(context.roles, 'billing.read')) throw new AppError('forbidden', 'Access denied');
      const [total] = await scope(context.gymId, tx => tx.select({ count: count() }).from(invoices).where(and(
        isNotNull(invoices.disputeId), or(isNull(invoices.disputeStatus), notInArray(invoices.disputeStatus, [...terminalDisputeStatuses])))));
      if (!total!.count) return null;
      return { id: 'billing.disputes', titleKey: 'billing/alerts:disputesTitle', status: 'ready', kind: 'count', count: total!.count };
    },
  };
}
