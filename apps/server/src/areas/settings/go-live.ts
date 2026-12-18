// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm';
import { forGym, forSystem, gyms, invoices, members, households, classTemplates, memberships, plans, paymentMethods, paymentAttempts,
  refunds, waiverTemplates, revisionGuard, assertRevised, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import { goLiveChecklistResponseSchema, maxJoinDocuments, updateGoLiveRequestSchema, type GoLiveChecklistItem, type UpdateGoLiveRequest } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { createContextTranslator, currentLanguage } from '../../core/language.js';
import { logInfo, logWarn } from '../../core/log.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { WebhookHealthQuery } from '../../core/interfaces/webhook-health.js';
import { createWebhookHealthQuery } from '../billing/webhooks/inbox.js';
import { signedLinkWaiversComplete } from '../waivers/waivers.js';
import { rerunRestoreReconciliation } from '../billing/runner/runner.jobs.js';
import { restoreCheckLease, RestoreCheckBusyError, type RestoreCheckLease } from '../health/restore.billing-lease.js';
import { restoresCatchup } from '../health/restore.catchup.js';
import { readRestoreCheck, readSavedStripeMode, restoreCheckCoversStripe } from './go-live.restore.js';
import type { SmsResolver } from './sms.js';
import { readModuleSettings } from './module-settings.js';
import { hasPublicContact, publicContact } from '../../public/pages/contact.js';

const t = createContextTranslator();
type WireChecklist = ReturnType<typeof goLiveChecklistResponseSchema.parse>['data'];
type Checklist = WireChecklist & { pastDueMemberships: NonNullable<WireChecklist['pastDueMemberships']> };
type Status = GoLiveChecklistItem['status'];
const item = (id: GoLiveChecklistItem['id'], status: Status, message?: string, extra?: { modeChanged: true }): GoLiveChecklistItem =>
  ({ id, status, message: message ?? t(`settings/go-live:check.${id}.${status}`), ...extra });
const ready = (value: unknown): Status => value ? 'ready' : 'needs_attention';
/** The safe part of a failed resolver read: a message can quote credentials or submitted values. */
const errorName = (error: unknown) => error instanceof Error ? error.name : typeof error;
/**
 * Mirrors when the public join page is available: billing on, a payment provider, one to eight current documents,
 * and at least one plan it can list.
 */
function onlineJoining(billingEnabled: boolean, stripe: boolean, paymentsReadFailed: boolean, documents: number, plans: number) {
  const missing = [!billingEnabled && 'billing', paymentsReadFailed ? 'payments_read_failed' : !stripe && 'stripe', documents === 0 && 'no_documents',
    documents > maxJoinDocuments && 'too_many_documents', plans === 0 && 'no_plans'].filter((key): key is string => Boolean(key));
  return missing.length === 0 ? item('online_joining', 'ready')
    : item('online_joining', 'needs_attention', [t('settings/go-live:check.online_joining.needs_attention'),
      ...missing.map(key => t(`settings/go-live:check.online_joining.${key}`))].join(' '));
}
/** Credentials and opaque settings are read here, never returned or audited. */
const projection = {
  revision: gyms.revision, timezone: gyms.timezone, billingEnabled: gyms.billingEnabled, memberEmailsEnabled: gyms.memberEmailsEnabled, memberSmsEnabled: gyms.memberSmsEnabled,
  currency: gyms.currency, bankDebitsEnabled: gyms.bankDebitsEnabled,
  settings: gyms.settings, stripeConfigured: gyms.stripeConfig, backupPublicKey: gyms.backupPublicKey, backupDestination: gyms.backupDestination,
};
const switches = (row: { billingEnabled: boolean; memberEmailsEnabled: boolean; memberSmsEnabled: boolean }) =>
  ({ billingEnabled: row.billingEnabled, memberEmailsEnabled: row.memberEmailsEnabled, memberSmsEnabled: row.memberSmsEnabled });
const switchNames = ['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] as const;
type SwitchName = typeof switchNames[number];
/** The gym setting `testInstallSwitchedOff` keeps which switches a test install's start turned off, for the checklist's note. */
function switchedOffAtStart(settings: unknown): SwitchName[] {
  const stored = (settings as { testInstallSwitchedOff?: { switches?: unknown } } | null)?.testInstallSwitchedOff?.switches;
  return Array.isArray(stored) ? switchNames.filter(name => stored.includes(name)) : [];
}
function switchedOffNote(names: readonly SwitchName[]): string {
  const list = new Intl.ListFormat(currentLanguage(), { style: 'long', type: 'conjunction' });
  return t('settings/go-live:check.test_install.switched_off', { switches: list.format(names.map(name => t(`settings/go-live:switch.${name}`))) });
}

/**
 * At start, a local test install (`LOCAL_TEST_MODE`) turns off billing, member emails and member texts in each gym that
 * has one on: a backup restored from a live gym, or an install that was already live, takes no real payment and reaches
 * no member. Each change is audited as a system change and kept in the gym's settings, so the go-live checklist says
 * which switches were turned off. Turning the flag off later leaves them off until staff turn them on. A gym with every
 * switch already off is left alone. Returns the gyms it changed.
 *
 * Without `gyms` it covers every gym of the install, suspended ones too, since one can be resumed while the app runs.
 * A gym being deleted is skipped: it never becomes active again, and its deletion needs its revision unchanged.
 */
export async function turnOffSwitchesForTestInstall(options: {
  gyms?: () => Promise<readonly { gymId: string }[]>; scope?: typeof forGym; system?: typeof forSystem; clock?: Clock;
} = {}): Promise<{ gymId: string; switches: SwitchName[] }[]> {
  const scope = options.scope ?? forGym, system = options.system ?? forSystem, clock = options.clock ?? defaultClock;
  const list = options.gyms ?? (() => system(tx => tx.select({ gymId: gyms.id }).from(gyms).orderBy(asc(gyms.id))));
  const changed: { gymId: string; switches: SwitchName[] }[] = [];
  for (const { gymId } of await list()) {
    const names = await scope(gymId, async (tx) => {
      const [before] = await tx.select(projection).from(gyms).where(and(eq(gyms.id, gymId), ne(gyms.status, 'deleting'))).for('update');
      const on = before ? switchNames.filter(name => before[name]) : [];
      if (!before || !on.length) return [];
      const now = clock.now();
      const [after] = await tx.update(gyms).set({ billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
        settings: { ...before.settings as object, testInstallSwitchedOff: { switches: on, at: now.toISOString() } },
        revision: before.revision + 1, updatedAt: now }).where(eq(gyms.id, gymId)).returning(projection);
      // The switches' own action, so whatever reads billing's history sees this pause as it sees a staff save.
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'settings.go_live.updated', targetType: 'gym',
        targetId: gymId, before: switches(before), after: switches(after!), occurredAt: now });
      return on;
    });
    if (names.length) {
      logInfo('settings.go_live.test_install_switched_off', { gymId, switches: names.join(',') });
      changed.push({ gymId, switches: names });
    }
  }
  return changed;
}
const dates = (rows: readonly { id: string; revision: number; nextDueOn: string }[]) =>
  rows.map(({ id, revision, nextDueOn }) => ({ id, revision, nextDueOn })).sort((a, b) => a.id.localeCompare(b.id));

async function pastDue(tx: Transaction, today: string, lock = false) {
  const query = tx.select({ id: memberships.id, revision: memberships.revision, nextDueOn: memberships.nextDueOn,
    memberId: members.id, memberName: members.firstName, lastName: members.lastName, planName: plans.name })
    .from(memberships).innerJoin(members, eq(members.id, memberships.memberId)).innerJoin(plans, eq(plans.id, memberships.planId))
    .where(and(eq(memberships.status, 'active'), lt(memberships.nextDueOn, today)))
    .orderBy(asc(memberships.nextDueOn), asc(memberships.id));
  const rows = await (lock ? query.for('update', { of: memberships }) : query);
  return rows.map(({ memberName, lastName, ...row }) => ({ ...row, memberName: `${memberName} ${lastName}`.trim() }));
}

/**
 * A restore check clears billing only for the Stripe mode it read. Both credential save paths record the mode
 * atomically in their audit, so this gate checks it under the same gym lock as enabling billing.
 */
async function reconciliation(tx: Transaction, stripe: boolean) {
  const [pending] = await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(inArray(paymentAttempts.status, ['pending', 'processing'])).limit(1);
  const [processingInvoice] = await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.status, 'processing')).limit(1);
  const [pendingRefund] = await tx.select({ id: refunds.id }).from(refunds).where(eq(refunds.status, 'pending')).limit(1);
  const { restore, request, checked, report } = await readRestoreCheck(tx);
  const snapshotAt = (request?.after as { snapshotAt?: string } | undefined)?.snapshotAt ?? null;
  const savedMode = await readSavedStripeMode(tx);
  const clear = report?.unresolved === 0 && restoreCheckCoversStripe(report, stripe, savedMode);
  const inFlight = !!pending || !!processingInvoice || !!pendingRefund;
  return { applicable: !!restore || inFlight, restored: !!restore,
    modeMessage: stripe && savedMode && report?.stripeMode && savedMode !== report.stripeMode ? t('settings/go-live:reconcileModeChanged', {
      checkedMode: t('settings/integrations:payments.mode_' + report.stripeMode), savedMode: t('settings/integrations:payments.mode_' + savedMode),
    }) : undefined,
    detail: restore ? { restoreId: restore.id, snapshotAt, checkedAt: checked?.occurredAt.toISOString() ?? null,
      inspected: report?.inspected ?? null, unresolved: report?.unresolved ?? null, stripeConfigured: report?.stripeConfigured ?? null,
      stripeMode: report?.stripeMode ?? null } : null,
    ready: !inFlight && (!restore || clear),
    // Nothing was left to reconcile: no pending work, and any restore's check found no payment objects at all.
    empty: !inFlight && (!restore || (clear && report.inspected === 0)) };
}

export function createGoLiveService(options: {
  scope?: typeof forGym; clock?: Clock; smtpConfigured: (gymId: string) => Promise<boolean>; webhooks?: WebhookHealthQuery;
  /** The runtime's payments resolver; defaults to the gym's stored Stripe settings (demo sandboxes share an install account). */
  paymentsConfigured?: (gymId: string) => Promise<boolean>;
  /** The SMS readiness fallback when no status reader is supplied. Absent means no provider. */
  smsConfigured?: (gymId: string) => Promise<boolean>;
  /** The SMS resolver's read-only status for the checklist and enable guard. */
  smsStatus?: SmsResolver['status'];
  restoreCheck?: typeof rerunRestoreReconciliation;
  restoreCheckLease?: RestoreCheckLease;
  /** Run before a restore check is rerun; returns the keys of the catch-up steps that aren't done. */
  caughtUp?: (gymId: string) => Promise<readonly string[]>;
  /**
   * A local test install (`LOCAL_TEST_MODE`): billing, member emails and member texts are refused as `test_install`
   * when turned on, and the checklist says why (and which ones `turnOffSwitchesForTestInstall` turned off at start).
   * Turning one off is still allowed.
   */
  testInstall?: boolean;
}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const caughtUp = options.caughtUp ?? (gymId => ensureCaughtUp(gymId, scope));
  const webhooks = options.webhooks ?? createWebhookHealthQuery(scope);
  /**
   * The runtime resolver can throw when the saved configuration is unreadable. The checklist shows Payments as unchecked
   * and Online joining as missing Stripe, while a switch save treats `null` as a failed read and refuses to turn billing on.
   */
  async function readPayments(gymId: string): Promise<boolean | null | undefined> {
    if (!options.paymentsConfigured) return undefined;
    try { return await options.paymentsConfigured(gymId); }
    catch (error) {
      logWarn('settings.go_live.read_failed', { gymId, read: 'payments', error: errorName(error) });
      return null;
    }
  }
  async function canEnableSms(gymId: string): Promise<boolean> {
    if (!options.smsStatus) return await options.smsConfigured?.(gymId) ?? false;
    const { source, unreadable } = await options.smsStatus(gymId);
    return source !== null && !unreadable;
  }
  async function smsReadiness(gymId: string): Promise<GoLiveChecklistItem | null> {
    try {
      if (!options.smsStatus) return await canEnableSms(gymId) ? item('sms_ready', 'ready') : null;
      const status = await options.smsStatus(gymId);
      if (status.unreadable) return item('sms_ready', 'needs_attention', t('settings/go-live:check.sms_ready.unreadable'));
      return status.source === null ? null : item('sms_ready', 'ready');
    } catch { return item('sms_ready', 'needs_attention', t('settings/go-live:check.sms_ready.read_failed')); }
  }
  async function checklist(gymId: string): Promise<Checklist> {
    // These accessors open their own short transactions, so run outside our scope.
    const [smtp, webhook, payments, smsCheck] = await Promise.all([options.smtpConfigured(gymId), webhooks.get(gymId),
      readPayments(gymId), smsReadiness(gymId)]);
    return scope(gymId, async (tx) => {
      const [gym] = await tx.select(projection).from(gyms).where(eq(gyms.id, gymId));
      if (!gym) throw new AppError('not_found', t('settings/go-live:notFound'));
      const people = await tx.select({ id: members.id }).from(members).where(and(eq(members.status, 'active'), isNull(members.anonymizedAt)));
      const [member] = await tx.select({ id: members.id }).from(members).where(isNull(members.anonymizedAt)).limit(1);
      const [template] = await tx.select({ id: classTemplates.id }).from(classTemplates).limit(1);
      // A household that pays at the gym needs no saved card.
      const billable = (await tx.selectDistinct({ householdId: memberships.householdId, customerId: households.stripeCustomerId,
        collection: households.collection }).from(memberships)
        .innerJoin(households, eq(households.id, memberships.householdId))
        .where(and(inArray(memberships.status, ['active', 'trial', 'pending']), gt(memberships.amountCents, 0))))
        .filter(home => home.collection !== 'manual');
      const cards = await tx.select({ householdId: paymentMethods.householdId, expiryYear: paymentMethods.expiryYear, expiryMonth: paymentMethods.expiryMonth }).from(paymentMethods)
        .where(and(eq(paymentMethods.isDefault, true), isNull(paymentMethods.revokedAt)));
      const currentWaivers = await tx.selectDistinctOn([waiverTemplates.name]).from(waiverTemplates)
        .orderBy(waiverTemplates.name, desc(waiverTemplates.version));
      // Mirrors `joinable` in public/pages/join.service.ts: the join page lists only active plans in the gym's currency.
      const joinablePlans = await tx.$count(plans, and(eq(plans.active, true), eq(plans.currency, gym.currency)));
      const stripe = payments ?? Boolean(gym.stripeConfigured);
      // A failed resolver read blocks billing and /join, so Payments and Online joining don't trust the stored setting.
      const paymentsReadFailed = payments === null;
      const recovery = await reconciliation(tx, stripe);
      const joining = onlineJoining(gym.billingEnabled, stripe, paymentsReadFailed,
        currentWaivers.filter(w => !w.retiredAt).length, joinablePlans);
      const today = localDate(clock.now(), gym.timezone), thisMonth = today.slice(0, 7);
      const pastDueMemberships = await pastDue(tx, today);
      const setup = (gym.settings as { setup?: { completed?: boolean } }).setup;
      // The same phone and email the public pages and signed links show; advice only, it blocks no switch.
      const contact = publicContact((await readModuleSettings(tx, gymId, 'website')).value);
      const offAtStart = options.testInstall ? switchedOffAtStart(gym.settings) : [];
      const result = goLiveChecklistResponseSchema.shape.data.parse({ revision: gym.revision, ...switches(gym), pastDueMemberships,
        restoreReconciliation: recovery.detail, items: [
        // First, since it decides the switches: a test install keeps them off whatever else is ready.
        // It names the switches its start turned off, if any were on.
        ...options.testInstall ? [item('test_install', 'needs_attention', offAtStart.length
          ? t('settings/go-live:check.test_install.needs_attention') + ' ' + switchedOffNote(offAtStart) : undefined)] : [],
        item('gym_details', ready(!setup || setup.completed)),
        item('members_imported', ready(member)),
        item('schedule_ready', ready(template)),
        paymentsReadFailed ? item('stripe_ready', 'needs_attention', t('settings/go-live:check.stripe_ready.read_failed'))
        : item('stripe_ready', ready(stripe), gym.bankDebitsEnabled && gym.currency === 'CAD'
          ? t('settings/go-live:check.stripe_ready.' + ready(stripe)) + ' ' + t('settings/go-live:padEmails') : undefined),
        item('cards_collected', !stripe || !billable.length ? 'not_applicable'
          : ready(billable.every(home => home.customerId && cards.some(card => card.householdId === home.householdId
            && (!card.expiryYear || !card.expiryMonth || `${card.expiryYear}-${String(card.expiryMonth).padStart(2, '0')}` >= thisMonth))))),
        item('waivers_signed', !people.length || !currentWaivers.some(w => !w.retiredAt) ? 'not_applicable'
          : ready(await signedLinkWaiversComplete(tx, people.map(p => p.id)))),
        joining,
        item('public_contact', ready(hasPublicContact(contact))),
        item('smtp_ready', ready(smtp)),
        smsCheck ?? item('sms_ready', gym.memberSmsEnabled ? 'needs_attention' : 'not_applicable'),
        item('backup_ready', ready(gym.backupPublicKey && gym.backupDestination)),
        item('webhook_ready', !stripe ? 'not_applicable'
          : ready(webhook.lastProcessedAt && !webhook.pendingCount && !webhook.failedCount)),
        item('reconciliation_complete', !stripe && recovery.empty ? 'not_applicable' : ready(recovery.ready), recovery.modeMessage
          ? t('settings/go-live:check.reconciliation_complete.needs_attention') + ' ' + recovery.modeMessage : undefined,
          recovery.modeMessage ? { modeChanged: true } : undefined),
        item('past_due_dates', ready(!pastDueMemberships.length)),
      ] });
      return { ...result, pastDueMemberships };
    });
  }
  return {
    checklist,
    async rerunReconciliation(context: MutationContext, input: { revision: number; restoreId: string }): Promise<Checklist> {
      try {
        return await (options.restoreCheckLease ?? restoreCheckLease)(context.gymId, async () => {
          // A restore an earlier release ran may have no record yet, and its check would end without running. Refused before
          // the request is recorded, since a request ends the last check's result.
          if ((await caughtUp(context.gymId)).includes(restoresCatchup.key))
            throw new AppError('unavailable', t('settings/go-live:reconcileCatchup'), { restoreId: ['catchup_failed'] });
          const snapshotAt = await scope(context.gymId, async tx => {
            const [gym] = await tx.select(projection).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
            if (!gym) throw new AppError('not_found', t('settings/go-live:notFound'));
            if (gym.revision !== input.revision) assertRevised([]);
            // Only the restore and its snapshot are read here; the check itself resolves the provider.
            const recovery = await reconciliation(tx, Boolean(gym.stripeConfigured));
            if (recovery.detail?.restoreId !== input.restoreId) throw new AppError('not_found', t('settings/go-live:notFound'));
            if (gym.billingEnabled || !recovery.detail.snapshotAt) throw new AppError('conflict', t('settings/go-live:reconcilePause'));
            await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
              ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
              action: 'settings.go_live.reconciliation_requested', targetType: 'restore', targetId: input.restoreId, occurredAt: clock.now() });
            return recovery.detail.snapshotAt;
          });
          try { await (options.restoreCheck ?? rerunRestoreReconciliation)(context.gymId, new Date(snapshotAt), input.restoreId); }
          catch {
            await scope(context.gymId, (tx) => writeAudit(tx, { gymId: context.gymId, actorKind: 'system',
              action: 'settings.go_live.reconciliation_failed', targetType: 'restore', targetId: input.restoreId, occurredAt: clock.now() }))
              .catch(() => undefined);
            throw new AppError('unavailable', t('settings/go-live:reconcileError'));
          }
          return checklist(context.gymId);
        });
      } catch (error) {
        if (error instanceof RestoreCheckBusyError)
          throw new AppError('conflict', t('settings/go-live:reconcileBusy'), { restoreId: ['check_running'] });
        throw error;
      }
    },
    async update(context: MutationContext, input: UpdateGoLiveRequest): Promise<Checklist> {
      const { revision, confirmedPastDueDates, ...changes } = updateGoLiveRequestSchema.parse(input);
      // Resolver reads can open their own transactions. Defer read errors until after the revision check.
      const payments = changes.billingEnabled ? await readPayments(context.gymId) : undefined;
      const sms = changes.memberSmsEnabled ? await canEnableSms(context.gymId).catch((error) => {
        logWarn('settings.go_live.read_failed', { gymId: context.gymId, read: 'sms', error: errorName(error) });
        return null;
      }) : undefined;
      await scope(context.gymId, async (tx) => {
        const [before] = await tx.select(projection).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
        if (!before) throw new AppError('not_found', t('settings/go-live:notFound'));
        const guard = revisionGuard(gyms.revision, revision);
        // Check revisions first, even if the stale request also needs a date confirmation.
        if (before.revision !== revision) assertRevised([]);
        // A test install takes no real payment and reaches no member: each switch the request turns on is refused.
        if (options.testInstall) {
          const refused = { ...changes.billingEnabled && !before.billingEnabled ? { billingEnabled: ['test_install'] } : {},
            ...changes.memberEmailsEnabled && !before.memberEmailsEnabled ? { memberEmailsEnabled: ['test_install'] } : {},
            ...changes.memberSmsEnabled && !before.memberSmsEnabled ? { memberSmsEnabled: ['test_install'] } : {} };
          if (Object.keys(refused).length) throw new AppError('conflict', t('settings/go-live:testInstall'), refused);
        }
        if (sms === null)
          throw new AppError('unavailable', t('settings/go-live:smsProviderReadFailed'), { memberSmsEnabled: ['read_failed'] });
        if (sms === false)
          throw new AppError('conflict', t('settings/go-live:smsProviderRequired'), { memberSmsEnabled: ['no_provider'] });
        let confirmed: ReturnType<typeof dates> | undefined;
        if (!before.billingEnabled && changes.billingEnabled) {
          if (payments === null)
            throw new AppError('unavailable', t('settings/go-live:paymentsReadFailed'), { billingEnabled: ['read_failed'] });
          // `payments` was read before the lock: settings stored since then also count, so a Stripe save that commits
          // between the two can't clear a check that ran without Stripe.
          const recovery = await reconciliation(tx, Boolean(payments) || Boolean(before.stripeConfigured));
          if (recovery.restored && !recovery.ready)
            throw new AppError('conflict', t('settings/go-live:check.reconciliation_complete.needs_attention'), { billingEnabled: ['reconciliation_needed'] });
          const overdue = await pastDue(tx, localDate(clock.now(), before.timezone), true);
          if (overdue.length) {
            confirmed = dates(overdue);
            if (!confirmedPastDueDates || JSON.stringify(dates(confirmedPastDueDates)) !== JSON.stringify(confirmed))
              throw new AppError('conflict', t('settings/go-live:confirmChanged'));
          }
        }
        // Turning a switch on ends the note of what a test install's start turned off; a later start writes a new one.
        const settings = before.settings as Record<string, unknown> | null;
        const endsNote = switchNames.some(name => changes[name] && !before[name]) && settings?.testInstallSwitchedOff !== undefined;
        const after = assertRevised(await tx.update(gyms).set({ ...changes, revision: guard.next, updatedAt: clock.now(),
          ...endsNote ? { settings: Object.fromEntries(Object.entries(settings).filter(([name]) => name !== 'testInstallSwitchedOff')) } : {} })
          .where(and(eq(gyms.id, context.gymId), guard.matches)).returning(projection));
        await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.go_live.updated', targetType: 'gym', targetId: context.gymId,
          before: switches(before), after: switches(after), occurredAt: clock.now() });
        if (confirmed) await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.go_live.past_due_dates_confirmed', targetType: 'gym', targetId: context.gymId,
          after: { memberships: confirmed }, occurredAt: clock.now() });
      });
      return checklist(context.gymId);
    },
  };
}
export type GoLiveService = ReturnType<typeof createGoLiveService>;

let configured: GoLiveService | undefined;
export function configureGoLive(options: Parameters<typeof createGoLiveService>[0]) { configured = createGoLiveService(options); }
export function goLiveService(): GoLiveService {
  if (!configured) throw new AppError('unavailable', t('settings/go-live:unavailable'));
  return configured;
}
