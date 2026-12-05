// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, eq, gt, isNotNull, isNull, not, notInArray, or } from 'drizzle-orm';
import { auditEvents, forGym, invoices, paymentMethods, writeAudit, type Transaction } from '@plaingym/db';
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
import { testModeDispute, unalertedDisputes } from './disputes.query.js';
import type { CardExpirySms } from './sms.js';
import { trustedBillingOrigin } from '../transitions/notifications.js';
import { cardForCycle, smsCardKey } from './cards.query.js';
import { privateRefundOwed, privateRefundOwedKey, refundOwedRoles } from './refund-owed.js';
import { withLocale } from '../../../core/language.js';
import { gymNoticeLocaleIn, householdLocaleIn } from '../recipient-locale.js';
export { needsCardExpiryAlert } from './cards.query.js';

export const sendAlertJob = 'billing.alerts.send';
export const sendCardSmsJob = 'billing.alerts.sms.send';
// Default queue backoff: 1s doubling to a 24h cap. These budgets cover >31 days and >36 hours.
export const cardAlertMaxAttempts = 48;
export const disputeAlertMaxAttempts = 18;
export { terminalDisputeStatuses } from '@plaingym/shared/contracts';
const cardPayload = z.object({ kind: z.literal('card_expiry'), paymentMethodId: idSchema, cycle: dateSchema });
const disputePayload = z.object({ kind: z.literal('dispute'), invoiceId: idSchema, disputeId: z.string().min(1) });
/** A cancelled private lesson whose cash, check or other manual payment the gym owes back in person. */
const refundOwedPayload = z.object({ kind: z.literal('private_refund_owed'), bookingId: idSchema });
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
  accounts: Pick<AccountService, 'staffEmails'>;
  /** Runtime supplies the gym SMTP transport or demo outbox and its trusted canonical origin. */
  prepare(gymId: string): Promise<{ email: Email; origin: string; gymName?: string; t?: Translator }>;
  sms?: CardExpirySms;
}

export function createBillingAlerts(options: BillingAlertsOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const links = createSignedLinksService({ scope, clock });
  const deliveries = createEmailDeliveries({ scope, clock });
  /** A staff alert is one message to every recipient, in the gym's language. */
  const staffLocale = (gymId: string) => scope(gymId, tx => gymNoticeLocaleIn(tx, gymId));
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
    return (await options.accounts.staffEmails(gymId, ['owner'])).map(recipient).length > 0;
  }
  const enqueueDispute = (gymId: string, timezone: string, invoiceId: string, disputeId: string) =>
    options.jobs.enqueue(sendAlertJob, { kind: 'dispute', invoiceId, disputeId } satisfies AlertPayload,
      { gymId, timezone, idempotencyKey: disputeKey(disputeId), maxAttempts: disputeAlertMaxAttempts });
  async function disputes(gymId: string) {
    const gym = await options.settings.get(gymId);
    if (!await disputeReady(gymId)) return;
    let cursor: string | undefined;
    for (;;) {
      // Include already resolved disputes: an owner must still learn about one resolved between polls.
      const rows = await scope(gymId, tx => unalertedDisputes(tx, gymId, cursor));
      for (const row of rows) await enqueueDispute(gymId, gym.timezone, row.id, row.disputeId!);
      if (rows.length < 100) return;
      cursor = rows.at(-1)!.id;
    }
  }
  /** Called after a dispute is recorded (webhook or restore). The scan's key makes the two paths send one notice. */
  async function publishDispute(gymId: string, invoiceId: string, disputeId: string) {
    const gym = await options.settings.get(gymId);
    if (await disputeReady(gymId)) await enqueueDispute(gymId, gym.timezone, invoiceId, disputeId);
  }
  const write = (tx: Transaction, gymId: string, kind: AlertPayload['kind'], targetId: string, after: Record<string, unknown>, outcome: string) =>
    writeAudit(tx, { gymId, actorKind: 'system', action: `billing.alert.${kind}.${outcome}`,
      targetType: kind === 'card_expiry' ? 'payment_method' : 'invoice', targetId, after, occurredAt: clock.now() });
  async function audit(gymId: string, kind: AlertPayload['kind'], targetId: string, after: Record<string, unknown>, outcome = 'sent') {
    await scope(gymId, tx => write(tx, gymId, kind, targetId, after, outcome));
  }
  /** Repairs an outcome audit a crash lost after the send state was recorded; `match` names the cycle or dispute. The
   * alert's card or invoice row is locked, so concurrent attempts write one audit between them. */
  async function auditOnce(gymId: string, kind: AlertPayload['kind'], targetId: string, match: Record<string, string>, outcome: string) {
    await scope(gymId, async tx => {
      if (kind === 'card_expiry') await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.id, targetId)).for('update');
      else await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, targetId)).for('update');
      const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
        eq(auditEvents.gymId, gymId), eq(auditEvents.action, `billing.alert.${kind}.${outcome}`), eq(auditEvents.targetId, targetId)));
      const [field, value] = Object.entries(match)[0]!;
      if (!rows.some(row => (row.after as Record<string, unknown> | null)?.[field] === value)) await write(tx, gymId, kind, targetId, match, outcome);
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
      if (!owed || owed.amountCents <= 0 || !owed.currency) return;
      const staff = [...new Set((await options.accounts.staffEmails(gymId, refundOwedRoles)).map(recipient))];
      if (!staff.length) throw new Error('No staff email configured for refund alerts');
      const prepared = await options.prepare(gymId);
      const message = await withLocale(await staffLocale(gymId), () => renderBillingAlert({ gymName: prepared.gymName, kind: 'privateRefundOwed', timezone: gym.timezone, number: owed.number ?? owed.invoiceId,
        student: owed.student, lessonType: owed.lessonType, startsAt: owed.startsAt, amountCents: owed.amountCents, currency: owed.currency,
        url: new URL('/admin/billing/invoices/' + owed.invoiceId, trustedBillingOrigin(prepared.origin)).href }, prepared.t));
      await sendToStaff(gymId, privateRefundOwedKey(work.bookingId), work.kind, owed.invoiceId, { bookingId: work.bookingId }, prepared.email, staff, message);
    } else {
      // A test-mode dispute (one a switch to live closed, say, while its alert was queued or retrying) is never sent.
      const [invoice] = await scope(gymId, tx => tx.select().from(invoices)
        .where(and(eq(invoices.id, work.invoiceId), not(testModeDispute(tx, gymId)))));
      if (!invoice || invoice.disputeId !== work.disputeId) return;
      const owners = [...new Set((await options.accounts.staffEmails(gymId, ['owner'])).map(recipient))];
      if (!owners.length) throw new Error('No owner email configured for dispute alerts');
      const prepared = await options.prepare(gymId);
      const message = await withLocale(await staffLocale(gymId), () => renderBillingAlert({ gymName: prepared.gymName, kind: 'dispute',
        timezone: gym.timezone, number: invoice.number ?? invoice.id, disputeId: work.disputeId, status: invoice.disputeStatus ?? 'unknown',
        url: new URL('/admin/billing/invoices/' + invoice.id, trustedBillingOrigin(prepared.origin)).href }, prepared.t));
      await sendToStaff(gymId, disputeKey(work.disputeId), work.kind, invoice.id, { disputeId: work.disputeId }, prepared.email, owners, message);
    }
  }
  /**
   * One SMTP message addresses every staff recipient; a partial acceptance is unknown and never resent. `identity` names
   * the dispute or booking in the invoice's outcome audit.
   */
  async function sendToStaff(gymId: string, key: string, kind: Exclude<AlertPayload['kind'], 'card_expiry'>, invoiceId: string,
    identity: Record<string, string>, email: Email, to: string[], message: Awaited<ReturnType<typeof renderBillingAlert>>) {
    let result;
    try {
      result = await deliveries.send(gymId, key, email, { to: to.join(', '), ...message });
    } catch (error) {
      if (deliveryAcceptance(error) === 'not_accepted') throw error;
      // Possibly delivered: never resent. The uncertain audit stops the scan from finding it again.
      await auditOnce(gymId, kind, invoiceId, identity, 'uncertain');
      return;
    }
    if (result.status === 'skipped') {
      // The recorded state outlived its audit (a crash in between): repair it so the scan stops.
      await auditOnce(gymId, kind, invoiceId, identity, result.state === 'accepted' ? 'sent' : 'uncertain');
      return;
    }
    if (result.status === 'suppressed') throw new Error('Staff alert email was suppressed');
    await audit(gymId, kind, invoiceId, identity);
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
