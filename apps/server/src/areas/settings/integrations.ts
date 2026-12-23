// SPDX-License-Identifier: AGPL-3.0-only
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { auditEvents, databaseCode, forGym, gyms, households, invoiceDisputeRecords, invoices, paymentAttempts, paymentMethods, payments, refunds, revisionGuard, assertRevised,
  signedLinks, signedLinkSessions, stripeCustomerCreations, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { gymProjection, presentGym } from './settings.js';
import { backupDestinationSchema, type BackupsIntegration, type ConfirmBackupKeyRequest, type CreateBackupKeyRequest, type EmailIntegration,
  type ReplaceBackupCredentialsRequest,
  type Integrations, type RemoveEmailIntegrationRequest, type RemoveStripeIntegrationRequest, type SaveEmailIntegrationRequest, type SaveStripeIntegrationRequest, type SmtpTestFailure, type StripeTestData,
  type GoogleLogin, type RemoveGoogleLoginRequest, type SaveGoogleLoginRequest,
  type SaveSmsIntegrationRequest, type RemoveSmsIntegrationRequest, type UpdateSmsDailyCapRequest, updateBankDebitsRequestSchema,
  stripeTestPaymentReference, terminalDisputeStatuses } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { decryptSecret, encryptSecret } from '../../core/secrets.js';
import { createContextTranslator, withLocale } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { gymIntegrationsEditable, type IntegrationKind } from '../../core/tenancy.js';
import { readStaffLocale } from '../../core/tenancy-locale.js';
import { passwordLogin, type AuthConfig } from '../../infra/auth/config.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { StripePayments, stripeTransport } from '../../infra/payments/stripe.js';
import type { PaymentTransport } from '../../infra/payments/transport.js';
import { setupTestMessage } from '../../emails/setup/setup.js';
import { localTestMode } from '../../core/local-test-mode.js';
import { createStripeConnection, readStripeConfig, restrictedKeyMode, stripeFailure, type StripeConfig, type StripeProvisionerFactory } from '../setup/stripe-step.js';
import { createMissedEvents, keptMissed, missedSinceDisconnect, queueMissed, returningDisconnect } from '../setup/stripe-step.missed.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { pauseRestoredBillingForStripe } from './go-live.restore.js';
import { backupColumns, backupKeyPair, newBlobKey, recipientOf } from '../setup/backup-key.js';
import { customerUnlinkedAction, recordCustomerUnlinks } from '../billing/customers.js';
import { stripeCustomerCreationsCatchup, stripeCustomerLinksCatchup } from '../billing/customers.catchup.js';
import { signedLinkSessionsCatchup } from '../billing/signed-link-sessions.catchup.js';
import { endErasedCustomerLinks } from '../members/erasure-redaction.query.js';
import { recordedByHandReference } from '../billing/paid-by-hand.js';
import { promoteDefaultCard } from '../billing/payments.mutations.js';
import { recordStripeSave, recordTestSwitch, stripeTestClearedAction as testClearedAction } from '../billing/stripe-writes.js';
import { clearTestReviews } from '../billing/transitions/refused-checkout.js';
import { testCleared } from '../billing/transitions/store.js';
import { configuredWebhookInbox } from '../billing/webhooks/inbox.jobs.js';
import { importedOnly, linkedCustomer, readsStripeReference, savedStripeMode, stripeReference, testCards } from './integrations.query.js';
import { encryptSmtpConfig, installSmtpFingerprint, readSmtpSchema, sendSmtpTest, smtpFromEnvironment, storedSmtpFromRequest, type SendSmtpTest } from './smtp.js';
import { readEmailSendFailure, type EmailSendFailure } from './email-status.js';
import { createGoogleClientResolver, encryptGoogleConfig, readGoogleConfig, requireGoogleClient, type CheckGoogle } from './google-login.js';
import { readStoredSecret } from './unreadable-secret.js';
import { requireBackupDestination, type CheckBackupDestination } from './backup-destination.js';
import { createStripeDisconnect, type StripeDisconnectTransitions } from './integrations.disconnect.js';
import { createSmsIntegration, type SmsIntegrationOptions } from './integrations.sms.js';
import { stripeStateCatchup } from './stripe-state.catchup.js';

const t = createContextTranslator();

/** Validates the integration policy before runtime opens the database. */
export function checkIntegrationsEnvironment(mode: AuthConfig['tenancy'], env: NodeJS.ProcessEnv): void {
  gymIntegrationsEditable(mode, env, 'payments');
}

type Gym = typeof gyms.$inferSelect;
export type IntegrationSave = (context: MutationContext, revision: number,
  change: (gym: Gym, tx: Transaction) => Promise<{ set: Partial<Gym>; action: string; before: Record<string, unknown>; after: (gym: Gym) => Record<string, unknown>;
    /** Records state kept beside the save's audit row, in the save's transaction under the gym row lock. */
    recorded?: (tx: Transaction, audit: { id: string; occurredAt: Date }, transaction: JobTransaction) => Promise<void> }>,
  options?: { emailTestSent?: boolean }) => Promise<Gym>;
/** A new destination and key waiting for the owner to prove they saved the private key. Kept in the gym's opaque settings. */
// Read from the gym's settings: a newer release may store more keys, which this one ignores after a rollback.
const storedDestinationSchema = z.object(backupDestinationSchema.shape);
const pendingBackupSchema = z.object({ destination: storedDestinationSchema, publicKey: z.string(), s3Config: z.string() });
type PendingBackup = z.infer<typeof pendingBackupSchema>;
const defaultRetentionBytes = 8_000_000_000n;
const smtpPorts = [25, 465, 587, 2525];
/** Invoices a charge or Checkout can still pay: their sessions and reservations are the open ones a switch drops. */
const payableStatuses = ['open', 'past_due'];
/** How long a switch's request waits for the old test key to retire the dropped Stripe objects; the rest finish after it. */
const retireBudgetMs = 10_000;
/** The final status a switch from test to live gives the open disputes of the payments it marks as test. */
const closedTestDispute = 'closed';
/** Stripe expires a Checkout session at most 24 hours after it is created. */
const checkoutLifetimeMs = 24 * 60 * 60 * 1000;

export interface IntegrationsOptions {
  /** `APP_ENCRYPTION_KEY`: stored credentials are encrypted with it. */
  key: Buffer;
  /** The install's environment, for its `SMTP_*` fallback. */
  env: NodeJS.ProcessEnv;
  /** The runtime's auth configuration: tenancy and `AUTH_PASSWORD_LOGIN`. */
  config: AuthConfig;
  /** The gym's public origin, where Stripe sends its webhooks. */
  origin: (gymId: string) => Promise<string>;
  /** Whether a login has a password of its own. */
  hasPassword: (userId: string) => Promise<boolean>;
  /** Demo mode: email, SMS and payments are the demo's own, and nothing here can change. */
  sandbox?: boolean;
  /**
   * Queues a snapshot with the backup settings just confirmed, so the new destination and key hold one right away.
   * `key` is unique to the change. Absent where the install takes no snapshots (such as a server run without the
   * maintenance role); the hourly schedule then picks the new settings up.
   */
  requestSnapshot?: (key: string) => Promise<void>;
  /** Proves a new backup destination answers with its credentials before a key is made for it; tests replace it. */
  checkDestination?: CheckBackupDestination;
  /** The runtime's invoice transitions, so staff are told at once about a completed Checkout a Stripe disconnect can't record. */
  transitions?: StripeDisconnectTransitions;
  clock?: Clock; scope?: typeof forGym;
  /** Tests replace SMTP delivery, Stripe provisioning and the Stripe transport used to identify an account. */
  sendTest?: SendSmtpTest; provisioner?: StripeProvisionerFactory; transport?: (key: string) => PaymentTransport;
  /** Tests fake Google's token endpoint; production asks it about each client before saving. */
  checkGoogle?: CheckGoogle;
  smsFactory?: SmsIntegrationOptions['smsFactory'];
  /** Run before a live key is saved, so before a switch from test to live or its offer; returns the keys of the catch-up steps that aren't done. */
  caughtUp?: (gymId: string) => Promise<readonly string[]>;
}

/**
 * Email, SMS, Stripe and backups after setup (owners only). Each change goes through the same service parts as its setup
 * step, writes an audit without credentials, and uses the gym revision like the other settings sections. Nothing returned,
 * audited or logged here contains an SMTP password, a Stripe key or signing secret, storage credentials or a private key.
 */
export function createIntegrationsService(options: IntegrationsOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const caughtUp = options.caughtUp ?? (gymId => ensureCaughtUp(gymId, scope));
  const sandbox = options.sandbox ?? false, single = options.config.tenancy === 'single';
  // Email and SMS open together; payments may open alone (`GYM_INTEGRATIONS=payments`).
  const integrationsEditable = gymIntegrationsEditable(options.config.tenancy, options.env, 'email');
  const paymentsEditable = gymIntegrationsEditable(options.config.tenancy, options.env, 'payments');
  // A sandbox mails through the demo outbox and never reads the install's SMTP settings (as the runtime doesn't).
  const installSmtp = !sandbox && smtpFromEnvironment(options.env) !== null;
  const google = createGoogleClientResolver({ key: options.key, env: options.env, tenancy: options.config.tenancy, scope });
  // A local test install (`LOCAL_TEST_MODE`, read from the runtime's environment) takes test-mode Stripe keys only.
  const testInstall = localTestMode(options.env);
  const stripe = createStripeConnection({ provisioner: options.provisioner, testInstall, missed: createMissedEvents({ key: options.key, scope, clock }) });
  const transportFor = options.transport ?? ((apiKey: string) => stripeTransport(apiKey, { testOnly: testInstall }));

  const readGym = (tx: Transaction, gymId: string) => tx.select().from(gyms).where(eq(gyms.id, gymId));
  async function gymRow(gymId: string): Promise<Gym> {
    const [gym] = await scope(gymId, (tx) => readGym(tx, gymId));
    if (!gym) throw new AppError('not_found', 'Gym not found');
    return gym;
  }
  function pendingBackup(gym: Gym): PendingBackup | null {
    const parsed = pendingBackupSchema.safeParse((gym.settings as { integrations?: { backup?: unknown } }).integrations?.backup);
    return parsed.success ? parsed.data : null;
  }
  function gymSmtp(gym: Gym) {
    return readStoredSecret(options.key, 'smtp_config', gym.id, gym.smtpConfig, () =>
      readSmtpSchema.parse(JSON.parse(decryptSecret(options.key, { secretClass: 'smtp_config', owner: gym.id }, gym.smtpConfig!))));
  }
  /** The email settings an audit records: never the username or password. Its source describes the stored value, readable or not. */
  function emailAudit(gym: Gym, smtp = gymSmtp(gym)) {
    return { source: gym.smtpConfig ? 'gym' : installSmtp ? 'install' : 'none',
      host: smtp?.host ?? null, port: smtp?.port ?? null, security: smtp?.security ?? null, from: smtp?.from ?? null };
  }
  const signIn = (emailConfigured: boolean) => ({ password: passwordLogin(options.config, emailConfigured), magicLink: emailConfigured });
  async function email(gym: Gym, userId: string, sendFailure: EmailSendFailure | null = null): Promise<EmailIntegration> {
    const smtp = gymSmtp(gym);
    const { host, port, security, from } = emailAudit(gym, smtp);
    // The section reports the settings mail actually goes through: an unreadable stored value falls back.
    const source = smtp ? 'gym' : installSmtp ? 'install' : 'none';
    // Google matters only alongside the gym's stored SMTP settings: the removal check and its guidance.
    const googleConfigured = gym.smtpConfig ? await google.credentials(gym.id) !== null : false;
    // A sandbox signs in through the demo outbox, whatever is stored.
    const now = signIn(sandbox || smtp !== null || installSmtp);
    const afterRemove = gym.smtpConfig && !sandbox ? signIn(installSmtp) : null;
    // Removing the gym's email leaves the install's, the owner's password and the gym's Google client (the install's or a stored one).
    // Removing an unreadable value takes no sign-in method away, so it is never blocked.
    const removeBlocked = afterRemove !== null && now.magicLink && !afterRemove.magicLink
      && !(afterRemove.password && await options.hasPassword(userId)) && !googleConfigured;
    // A failure shows only while mail goes through the settings it failed on, so its wording matches the section.
    const lastSendFailure = sendFailure && sendFailure.source === source ? { failure: sendFailure.failure, at: sendFailure.at } : null;
    return { source, host, port, security, from, signIn: now, signInAfterSave: signIn(true),
      signInAfterRemove: afterRemove, removeBlocked, unreadable: !!gym.smtpConfig && !smtp, googleConfigured, lastSendFailure };
  }
  /**
   * Open card-setup Checkout sessions: the latest one started from each card or onboarding link that can still be used,
   * within the last 24 hours (Stripe expires a Checkout session by then). A session from before an earlier switch was
   * expired then; expiring it again changes nothing.
   */
  async function openSetups(tx: Transaction): Promise<string[]> {
    const now = clock.now();
    const starts = await tx.select({ linkId: signedLinkSessions.linkId, sessionId: signedLinkSessions.sessionId }).from(signedLinkSessions)
      .innerJoin(signedLinks, eq(signedLinks.id, signedLinkSessions.linkId)).where(and(eq(signedLinkSessions.kind, 'card_setup'),
        gt(signedLinkSessions.startedAt, new Date(now.getTime() - checkoutLifetimeMs)),
        inArray(signedLinks.purpose, ['update_card', 'onboarding']), isNull(signedLinks.usedAt), isNull(signedLinks.revokedAt), gt(signedLinks.expiresAt, now)))
      .orderBy(desc(signedLinkSessions.startedAt), desc(signedLinkSessions.id));
    const latest = new Map<string, string>();
    for (const { linkId, sessionId } of starts) if (!latest.has(linkId)) latest.set(linkId, sessionId);
    return [...latest.values()];
  }
  /** Processor payments a switch would mark as test, over the mark of one left to staff (`paidByHand`) too. */
  const unmarkedCardPayments = and(inArray(payments.method, ['card', 'bank_debit']),
    or(isNull(payments.reference), eq(payments.reference, recordedByHandReference)),
    or(isNotNull(payments.paymentIntentId), isNotNull(payments.chargeId)));
  /**
   * The invoices whose dispute a switch would close: an open dispute (any status that isn't final) on an invoice with a
   * card payment the switch marks as test. The live key can't read or answer them.
   */
  const testDisputes = (tx: Transaction) => and(
    inArray(invoices.id, tx.select({ id: payments.invoiceId }).from(payments).where(unmarkedCardPayments)),
    isNotNull(invoices.disputeId), or(isNull(invoices.disputeStatus), notInArray(invoices.disputeStatus, [...terminalDisputeStatuses])));
  /**
   * What a switch from test to live would clear now, the imported references it keeps, the card payments it would mark
   * as test and the disputes it would close: counted in SQL with the switch's own conditions (`clearTestData`).
   * The Stripe references the gym's test key made are the ones a switch clears: household customers the app linked
   * (`customerLinks`) and cards saved through Stripe. Imported customer IDs stay, with the cards imported for them,
   * and a customer the live account can't read is replaced the first time it is needed (`readableCustomer`). A card on
   * a household whose customer is cleared is revoked whatever its source, since it belongs to that customer (`testCards`).
   */
  async function testData(tx: Transaction, gymId: string): Promise<StripeTestData> {
    const total = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n ?? 0;
    const customers = await total(tx.select({ n: count() }).from(households).where(linkedCustomer(tx, gymId, true)));
    const importedCustomers = await total(tx.select({ n: count() }).from(households).where(linkedCustomer(tx, gymId, false)));
    const cards = await total(tx.select({ n: count() }).from(paymentMethods).where(testCards(tx, gymId)));
    const unrevoked = await total(tx.select({ n: count() }).from(paymentMethods).where(isNull(paymentMethods.revokedAt)));
    const checkouts = await total(tx.select({ n: count() }).from(invoices)
      .where(and(isNotNull(invoices.checkoutSessionId), inArray(invoices.status, payableStatuses))));
    const paid = await total(tx.select({ n: count() }).from(payments).where(unmarkedCardPayments));
    const disputes = await total(tx.select({ n: count() }).from(invoices).where(testDisputes(tx)));
    return { customers, cards, checkouts: checkouts + (await openSetups(tx)).length, payments: paid, disputes,
      importedCustomers, importedCards: unrevoked - cards };
  }
  /** The switch waits while a charge or refund is in flight: its outcome would be recorded against the cleared references. */
  async function assertSettled(tx: Transaction) {
    const [inFlight] = [...await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(inArray(paymentAttempts.status, ['pending', 'processing'])).limit(1),
      ...await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.status, 'processing')).limit(1),
      ...await tx.select({ id: refunds.id }).from(refunds).where(eq(refunds.status, 'pending')).limit(1)];
    if (inFlight) paymentsInProgress();
  }
  /** Refuses the switch while a payment write is in progress; the save's transaction rolls back, so nothing changes. */
  function paymentsInProgress(): never {
    throw new AppError('conflict', 'A payment or refund is still being processed. A refund reservation that never reached Stripe clears automatically after 23 hours, within the next hourly check. If still blocked after 24 hours, ask an owner or admin to check Stripe and payment reconciliation.',
      { restrictedKey: ['payments_in_progress'] });
  }
  /**
   * Refuses the switch, or the offer of one, while a catch-up step whose tables the switch or its counts read isn't done:
   * a live card an earlier release imported may be only in its audit row, and would be counted and removed as a test one.
   * The other steps fill nothing it reads, so one that keeps failing doesn't keep a gym from going live.
   */
  function assertCaughtUp(behind: readonly string[]) {
    // Read here, not when this module loads: the steps import billing code, which can lead back to it.
    const steps = [stripeStateCatchup, stripeCustomerLinksCatchup, stripeCustomerCreationsCatchup, signedLinkSessionsCatchup];
    if (steps.some(step => behind.includes(step.key)))
      throw new AppError('unavailable', 'The upgrade is still finishing, so nothing was switched; try again in a few minutes', { restrictedKey: ['catchup_failed'] });
  }
  /** Refuses the switch while another write holds a row the clear locks; the save's transaction rolls back, so nothing changes. */
  function rowBusy(): never {
    throw new AppError('conflict', 'Another change for this gym is being saved; try again in a moment', { restrictedKey: ['busy'] });
  }
  /**
   * The switch from test to live, inside the save's transaction once the live key has connected: clears the Stripe
   * customer IDs the test key made (`testData`; each audited as unlinked, so a customer creation or card setup
   * reserved for the old ID no longer counts), revokes the cards it saved, drops the invoices' Checkout sessions and
   * reservations, closes action-needed attempts (their PaymentIntents can't be cancelled with a live key) and marks the
   * card payments as test. Imported customer IDs and cards, test payments, refunds, attempts and invoices stay. Returns
   * the Stripe objects to retire with the old test key afterwards.
   */
  async function clearTestData(tx: Transaction, gymId: string, userId: string, timezone: string) {
    // The save holds the gym row, which every payment write's first insert or update waits for (its foreign key) after
    // locking its own invoice, attempt, household, card or payment: waiting here for one of those rows would deadlock.
    // Every row lock below is taken without waiting, and one held by another write refuses the switch instead.
    try {
      return await clearTestRows(tx, gymId, userId, timezone);
    } catch (error) {
      if (databaseCode(error) === '55P03') rowBusy();
      throw error;
    }
  }
  async function clearTestRows(tx: Transaction, gymId: string, userId: string, timezone: string) {
    // The charge runner reserves an attempt under its invoice's lock: holding every payable invoice first means no attempt
    // is reserved with a test card while the switch runs, and any reserved before is seen as in flight. Like every lock
    // the switch takes, it doesn't wait: the switch is refused while another write holds one of these invoices.
    const payable = await tx.select({ id: invoices.id, sessionId: invoices.checkoutSessionId, reservedUntil: invoices.checkoutExpiresAt })
      .from(invoices).where(inArray(invoices.status, payableStatuses)).for('update', { noWait: true });
    await assertSettled(tx);
    const now = clock.now();
    const setups = await openSetups(tx);
    // Card removal and default selection use this same lock. Read the flags after acquiring it, since a payer may
    // have changed their default before it. A card goes with its cleared customer, whatever its source.
    await tx.select({ id: households.id }).from(households).where(inArray(households.id,
      tx.select({ id: paymentMethods.householdId }).from(paymentMethods).where(testCards(tx, gymId))))
      .orderBy(households.id).for('update', { noWait: true });
    await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(testCards(tx, gymId))
      .orderBy(paymentMethods.id).for('update', { noWait: true });
    const testCardRows = await tx.select({ id: paymentMethods.id, householdId: paymentMethods.householdId, isDefault: paymentMethods.isDefault })
      .from(paymentMethods).where(testCards(tx, gymId));
    const testCardIds = testCardRows.map(row => row.id);
    // Where it revokes the default test card, the switch makes a kept card the default (`promoteDefaultCard`): those
    // households' active cards are locked the same way first, since a card writer may hold one without the household lock.
    const promoted = [...new Set(testCardRows.filter(row => row.isDefault).map(row => row.householdId))];
    for (let index = 0; index < promoted.length; index += 500)
      await tx.select({ id: paymentMethods.id }).from(paymentMethods)
        .where(and(inArray(paymentMethods.householdId, promoted.slice(index, index + 500)), isNull(paymentMethods.revokedAt)))
        .orderBy(paymentMethods.id).for('update', { noWait: true });
    const linked = await tx.select({ id: households.id, customerId: households.stripeCustomerId }).from(households)
      .where(linkedCustomer(tx, gymId, true)).for('update', { noWait: true });
    const [kept] = await tx.select({ n: count() }).from(households)
      .where(linkedCustomer(tx, gymId, false));
    const [unrevoked] = await tx.select({ n: count() }).from(paymentMethods).where(isNull(paymentMethods.revokedAt));
    // A household without a customer may have a creation in flight with the test key: a new generation keeps it unlinked.
    // `last_reserved_at` outlives unlinks, so this is every household that ever reserved a creation, in any generation.
    const reserved = (await tx.select({ id: stripeCustomerCreations.householdId }).from(stripeCustomerCreations)
      .where(isNotNull(stripeCustomerCreations.lastReservedAt))).map((row) => row.id);
    const pending: { id: string; customerId: string | null }[] = [];
    for (let index = 0; index < reserved.length; index += 500)
      pending.push(...await tx.select({ id: households.id, customerId: households.stripeCustomerId }).from(households)
        .where(and(inArray(households.id, reserved.slice(index, index + 500)), isNull(households.stripeCustomerId))).for('update', { noWait: true }));
    const unlinked = [...linked, ...pending];
    for (let index = 0; index < unlinked.length; index += 500) {
      const chunk = unlinked.slice(index, index + 500);
      await tx.update(households).set({ stripeCustomerId: null }).where(inArray(households.id, chunk.map((row) => row.id)));
      const generations = await tx.insert(auditEvents).values(chunk.map((row) => ({ gymId, actorKind: 'user', actorUserId: userId,
        action: customerUnlinkedAction, targetType: 'household', targetId: row.id, before: { customerId: row.customerId },
        after: { customerId: null, reason: 'stripe_test_cleared' }, occurredAt: now })))
        .returning({ generationId: auditEvents.id, householdId: auditEvents.targetId });
      await endErasedCustomerLinks(tx, gymId, chunk.map((row) => row.id), now);
      await recordCustomerUnlinks(tx, gymId, generations);
    }
    const cards: { id: string }[] = [];
    for (let index = 0; index < testCardIds.length; index += 500)
      cards.push(...await tx.update(paymentMethods).set({ revokedAt: now, isDefault: false })
        .where(and(inArray(paymentMethods.id, testCardIds.slice(index, index + 500)), isNull(paymentMethods.revokedAt)))
        .returning({ id: paymentMethods.id }));
    for (const householdId of promoted)
      await promoteDefaultCard(tx, { gymId, actor: { kind: 'user', userId } }, clock, householdId, timezone);
    // Paid and void invoices keep their completed session's ID as history; nothing reads it with the new key.
    const sessions = payable.filter((row) => row.sessionId || row.reservedUntil);
    for (let index = 0; index < sessions.length; index += 500)
      await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null })
        .where(inArray(invoices.id, sessions.slice(index, index + 500).map((row) => row.id)));
    // A completed test Checkout that still waited for staff took no money, and the live key can't read it.
    await clearTestReviews(tx, { gymId, actor: { kind: 'user', userId } }, clock);
    const actionNeeded = await tx.select({ id: paymentAttempts.id, intentId: paymentAttempts.paymentIntentId, declineCode: paymentAttempts.declineCode })
      .from(paymentAttempts)
      .where(eq(paymentAttempts.status, 'requires_action'))
      .for('update', { noWait: true });
    for (let index = 0; index < actionNeeded.length; index += 500) {
      const chunk = actionNeeded.slice(index, index + 500);
      await tx.update(paymentAttempts).set({ status: 'failed', declineCode: testCleared, error: null, resolvedAt: now })
        .where(inArray(paymentAttempts.id, chunk.map(row => row.id)));
      await tx.insert(auditEvents).values(chunk.map(row => ({ gymId, actorKind: 'user', actorUserId: userId,
        action: 'billing.attempt.resolved', targetType: 'payment_attempt', targetId: row.id,
        before: { status: 'requires_action', declineCode: row.declineCode },
        after: { status: 'failed', declineCode: testCleared }, occurredAt: now })));
    }
    // The open disputes of the payments marked below are in the test account too: the live key can't read or answer
    // them, so they close here (a dispute's final status never reopens). The dispute writer waits for the gym row, so
    // none is attached to these invoices while the switch runs.
    const disputed = await tx.select({ id: invoices.id, disputeId: invoices.disputeId, disputeStatus: invoices.disputeStatus }).from(invoices)
      .where(testDisputes(tx)).for('update', { noWait: true });
    if (disputed.length) {
      // An invoice with several disputes names an open one as long as it has any, so its other open ones are found through it.
      const others = await tx.select({ id: invoiceDisputeRecords.invoiceId, disputeId: invoiceDisputeRecords.disputeId, disputeStatus: invoiceDisputeRecords.status })
        .from(invoiceDisputeRecords).innerJoin(invoices, and(eq(invoices.gymId, invoiceDisputeRecords.gymId), eq(invoices.id, invoiceDisputeRecords.invoiceId)))
        .where(and(inArray(invoices.id, disputed.map((row) => row.id)), ne(invoiceDisputeRecords.disputeId, invoices.disputeId),
          or(isNull(invoiceDisputeRecords.status), notInArray(invoiceDisputeRecords.status, [...terminalDisputeStatuses]))));
      const closed = [...disputed, ...others];
      await tx.update(invoices).set({ disputeStatus: closedTestDispute }).where(inArray(invoices.id, disputed.map((row) => row.id)));
      await tx.insert(auditEvents).values(closed.map((row) => ({ gymId, actorKind: 'user', actorUserId: userId,
        action: 'billing.invoice.disputed', targetType: 'invoice', targetId: row.id,
        before: { disputeId: row.disputeId, disputeStatus: row.disputeStatus },
        after: { disputeId: row.disputeId, disputeStatus: closedTestDispute, reason: 'stripe_test_cleared' }, occurredAt: now })));
      // Each closed dispute stays a test-mode one: alerts and reconciliation pass over it.
      const change = { status: closedTestDispute, testClosedAt: now };
      for (let index = 0; index < closed.length; index += 500)
        await tx.insert(invoiceDisputeRecords).values(closed.slice(index, index + 500).map((row) => ({ gymId, invoiceId: row.id,
          disputeId: row.disputeId!, ...change })))
          .onConflictDoUpdate({ target: [invoiceDisputeRecords.gymId, invoiceDisputeRecords.invoiceId, invoiceDisputeRecords.disputeId],
            set: change });
    }
    await tx.select({ id: payments.id }).from(payments).where(unmarkedCardPayments)
      .orderBy(payments.id).for('update', { noWait: true });
    const marked = await tx.update(payments).set({ reference: stripeTestPaymentReference }).where(unmarkedCardPayments)
      .returning({ id: payments.id });
    const checkouts = [...sessions.flatMap((row) => row.sessionId ? [row.sessionId] : []), ...setups];
    const cleared = { customers: linked.length, cards: cards.length, checkouts: checkouts.length, actionNeeded: actionNeeded.length,
      payments: marked.length, disputes: disputed.length };
    const switched = await writeAudit(tx, { gymId, actorKind: 'user', actorUserId: userId, action: testClearedAction, targetType: 'gym', targetId: gymId,
      before: null, after: { ...cleared, keptImportedCustomers: kept?.n ?? 0, keptImportedCards: (unrevoked?.n ?? 0) - testCardIds.length,
        reservations: sessions.length, abandonedCreations: pending.length, paymentIds: marked.map((row) => row.id),
        disputedInvoiceIds: disputed.map((row) => row.id) }, occurredAt: now });
    await recordTestSwitch(tx, gymId, switched);
    return { checkouts, intents: actionNeeded.flatMap((row) => row.intentId ? [row.intentId] : []) };
  }
  /**
   * After the switch is saved: expires the test Checkout sessions it dropped and cancels the action-needed PaymentIntents,
   * with the old test key, so none of them can complete. Test objects only; a failure is logged, never raised (the old
   * webhook endpoint is retired too, so nothing they did would reach the gym).
   */
  async function retireTestObjects(gymId: string, previous: StripeConfig, objects: { checkouts: string[]; intents: string[] }) {
    const provider = new StripePayments(gymId, { transport: transportFor(previous.apiKey), webhookSecret: previous.webhookSecret, mode: previous.mode });
    const work = [...objects.checkouts.map((id) => async () => {
      const expiry = await provider.expireCheckout(id);
      if (expiry.status !== 'expired') logError('settings.stripe_test_checkout_not_expired', { gymId, status: expiry.status });
    }), ...objects.intents.map((id) => async () => {
      const outcome = await provider.cancelCharge(id);
      if (outcome.status !== 'failed' && outcome.status !== 'succeeded')
        logError('settings.stripe_test_intent_not_cancelled', { gymId, status: outcome.status });
    })];
    const all = (async () => {
      for (let index = 0; index < work.length; index += 4)
        await Promise.all(work.slice(index, index + 4).map(async (step) => {
          try { await step(); } catch (error) { logError('settings.stripe_test_object_retire_failed', { gymId }, error); }
        }));
    })();
    // A gym with many open test sessions doesn't hold the owner's request (the switch is already saved): the rest carry on.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, retireBudgetMs); })]);
    clearTimeout(timer);
  }
  function backups(gym: Gym): BackupsIntegration | null {
    if (!single || sandbox) return null;
    const destination = storedDestinationSchema.safeParse(gym.backupDestination);
    const pending = pendingBackup(gym);
    return { configured: Boolean(gym.backupPublicKey && gym.backupBlobKey && gym.s3Config && gym.backupDestination),
      destination: destination.success ? destination.data : null, publicKey: gym.backupPublicKey,
      pending: pending ? { destination: pending.destination, publicKey: pending.publicKey } : null,
      retentionBudgetBytes: Number(gym.backupRetentionBytes ?? defaultRetentionBytes) };
  }
  async function present(gymId: string, userId: string): Promise<Integrations> {
    const { gym, config, reference, test, sendFailure } = await scope(gymId, async (tx) => {
      const [row] = await readGym(tx, gymId);
      if (!row) throw new AppError('not_found', 'Gym not found');
      const stored = readStripeConfig(options.key, row.stripeConfig, gymId), found = await stripeReference(tx, gymId);
      return { gym: row, config: stored, reference: found,
        test: stored?.mode === 'test' && found !== null && !sandbox ? await testData(tx, gymId) : null,
        sendFailure: await readEmailSendFailure(tx, gymId, { installSettings: installSmtpFingerprint(options.key, options.env) }) };
    });
    const imported = importedOnly(config, reference);
    return { email: await email(gym, userId, sendFailure), sms: sms.present(gym),
      payments: { configured: config !== null, mode: config?.mode ?? null, webhookRegistered: Boolean(config?.endpointId),
        accountLocked: reference !== null && !imported, testData: test, importedCustomersOnly: imported,
        ...(gym.stripeConfig && !config ? { unreadable: true } : {}) },
      backups: backups(gym), sandbox, integrationsEditable, paymentsEditable, revision: gym.revision };
  }
  const userOf = (context: MutationContext) => {
    if (context.actor.kind !== 'user') throw new AppError('forbidden', 'Owner access required');
    return context.actor.userId;
  };
  function assertChangeable(kind: IntegrationKind) {
    if (sandbox) throw new AppError('forbidden', 'A sandbox uses the demo’s own email and payments');
    if (kind === 'payments' ? !paymentsEditable : !integrationsEditable) {
      // With payments open (`GYM_INTEGRATIONS=payments`), only email and SMS are the operator's.
      throw new AppError('forbidden', paymentsEditable ? 'This install’s operator manages email and SMS' : 'This install’s operator manages email and payments',
        { integrations: ['operator_managed'] });
    }
  }
  function assertBackups() {
    if (!single || sandbox) throw new AppError('not_found', 'Backups are not available on this install');
  }
  /** A gym stores its own Google client only on a single-gym install whose configuration doesn't set one. */
  function assertGoogle() {
    if (!google.editable || sandbox) {
      if (google.install) throw new AppError('conflict', 'This install’s configuration sets Google sign-in', { google: ['install_configured'] });
      throw new AppError('not_found', 'Google sign-in settings are not available on this install');
    }
  }
  /** What a Google change records: where the client comes from, never its ID or secret. */
  const googleAudit = (gym: Gym) => ({ source: google.install ? 'install' : gym.googleConfig ? 'gym' : 'none' });
  async function googleLogin(gym: Gym, userId: string): Promise<GoogleLogin> {
    const editable = google.editable && !sandbox;
    const stored = editable ? readGoogleConfig(options.key, gym.googleConfig, gym.id) : null;
    const source = google.install ? 'install' : stored ? 'gym' : 'none';
    // Removing the stored client leaves email links (the gym's SMTP or the install's) and the owner's own password.
    const after = signIn(gymSmtp(gym) !== null || installSmtp);
    const removeBlocked = source === 'gym' && !after.magicLink && !(after.password && await options.hasPassword(userId));
    return { source, editable, unreadable: editable && Boolean(gym.googleConfig) && !stored, clientId: stored?.clientId ?? null,
      clientSecretSet: source === 'gym', removeBlocked, revision: gym.revision, ...(google.problem && single && !sandbox ? { installProblem: google.problem } : {}) };
  }
  /** Fails fast on a stale revision before any network call; the save checks it again. */
  async function assertCurrent(gymId: string, revision: number): Promise<Gym> {
    const gym = await gymRow(gymId);
    assertRevised(gym.revision === revision ? [gym] : []);
    return gym;
  }
  /** One short transaction: lock the gym, check the revision, apply the change and write its audit. */
  const save: IntegrationSave = async (context, revision, change, options = {}) => {
    const userId = userOf(context);
    return withJobTransaction(scope, context.gymId, async (transaction) => {
      const { tx } = transaction;
      const [before] = await readGym(tx, context.gymId).for('update');
      if (!before) throw new AppError('not_found', 'Gym not found');
      assertRevised(before.revision === revision ? [before] : []);
      const plan = await change(before, tx);
      const guard = revisionGuard(gyms.revision, revision);
      const after = assertRevised(await tx.update(gyms).set({ ...plan.set, revision: guard.next, updatedAt: clock.now() })
        .where(and(eq(gyms.id, context.gymId), guard.matches)).returning());
      const audit = await writeAudit(tx, { gymId: context.gymId, actorKind: 'user', actorUserId: userId, action: plan.action, targetType: 'gym',
        targetId: context.gymId, before: plan.before, after: { ...plan.after(after), revision: after.revision }, occurredAt: clock.now() });
      await plan.recorded?.(tx, audit, transaction);
      if (options.emailTestSent) await writeAudit(tx, { gymId: context.gymId, actorKind: 'user', actorUserId: userId,
        action: 'integrations.email_tested', targetType: 'gym', targetId: context.gymId, after: { test: 'sent' }, occurredAt: clock.now() });
      return after;
    });
  };
  const sms = createSmsIntegration({ key: options.key, scope, clock, tenancy: options.config.tenancy, sandbox,
    assertChangeable: () => assertChangeable('sms'), userOf, assertCurrent, save, ...(options.smsFactory ? { smsFactory: options.smsFactory } : {}) });
  const disconnectStripe = createStripeDisconnect({ key: options.key, scope, clock, transportFor, origin: options.origin, connection: stripe, save,
    openSetups, caughtUp, paymentsInProgress, rowBusy, ...(options.transitions ? { transitions: options.transitions } : {}) });
  return {
    async bankDebitStatus(gymId: string) {
      return scope(gymId, async tx => {
        const [latest] = await tx.select({ action: auditEvents.action, occurredAt: auditEvents.occurredAt }).from(auditEvents)
          .where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.action, ['billing.bank_debits.unavailable', 'settings.bank_debits.changed'])))
          .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
        return { unavailableAt: latest?.action === 'billing.bank_debits.unavailable' ? latest.occurredAt.toISOString() : null };
      });
    },
    async updateBankDebits(context: MutationContext, input: z.infer<typeof updateBankDebitsRequestSchema>) {
      assertChangeable('payments');
      const { revision, bankDebitsEnabled } = updateBankDebitsRequestSchema.parse(input);
      const userId = userOf(context);
      return scope(context.gymId, async tx => {
        const [before] = await readGym(tx, context.gymId).for('update');
        if (!before) throw new AppError('not_found', 'Gym not found');
        assertRevised(before.revision === revision ? [before] : []);
        if (bankDebitsEnabled && !['USD', 'CAD'].includes(before.currency)) throw new AppError('conflict', t('settings/integrations:bankDebitsCurrency'));
        const guard = revisionGuard(gyms.revision, revision);
        const after = assertRevised(await tx.update(gyms).set({ bankDebitsEnabled, revision: guard.next, updatedAt: clock.now() })
          .where(and(eq(gyms.id, context.gymId), guard.matches)).returning(gymProjection));
        await writeAudit(tx, { gymId: context.gymId, actorKind: 'user', actorUserId: userId, action: 'settings.bank_debits.changed',
          targetType: 'gym', targetId: context.gymId, before: { bankDebitsEnabled: before.bankDebitsEnabled }, after: { bankDebitsEnabled }, occurredAt: clock.now() });
        return presentGym(after);
      });
    },
    updateSmsDailyCap(context: MutationContext, input: UpdateSmsDailyCapRequest) { return sms.updateDailyCap(context, input); },
    async saveSms(context: MutationContext, input: SaveSmsIntegrationRequest) {
      const { test, failure } = await sms.save(context, input);
      return { test, ...(failure ? { failure } : {}), integrations: await present(context.gymId, userOf(context)) };
    },
    async removeSms(context: MutationContext, input: RemoveSmsIntegrationRequest) {
      await sms.remove(context, input.revision);
      return present(context.gymId, userOf(context));
    },
    /** The gym's integrations for the signed-in owner (their own password decides whether email can be removed). */
    async get(gymId: string, userId: string): Promise<Integrations> { return present(gymId, userId); },

    /** Google sign-in for the signed-in owner (their own password decides whether the stored client can be removed). */
    async getGoogle(gymId: string, userId: string): Promise<GoogleLogin> { return googleLogin(await gymRow(gymId), userId); },

    /**
     * Stores the gym's own Google OAuth client, replacing any stored one; the next sign-in uses it. Single-gym installs
     * only, and refused when the install's configuration sets Google. Neither value is audited or logged.
     */
    async saveGoogle(context: MutationContext, input: SaveGoogleLoginRequest): Promise<GoogleLogin> {
      assertGoogle();
      const userId = userOf(context);
      // A stale form fails before Google is asked; then the check runs outside any transaction, and a refused client is not saved.
      await assertCurrent(context.gymId, input.revision);
      const credentials = { clientId: input.clientId, clientSecret: input.clientSecret };
      const check = await requireGoogleClient(credentials, await options.origin(context.gymId), options.checkGoogle);
      const value = encryptGoogleConfig(options.key, context.gymId, credentials);
      const after = await save(context, input.revision, async (gym) => ({ set: { googleConfig: value },
        action: 'integrations.google_saved', before: googleAudit(gym), after: googleAudit }));
      return { ...await googleLogin(after, userId), check };
    },

    /** Turns Google sign-in off for the gym. Refused while it would leave the signed-in owner no way to sign in. */
    async removeGoogle(context: MutationContext, input: RemoveGoogleLoginRequest): Promise<GoogleLogin> {
      assertGoogle();
      const userId = userOf(context);
      const gym = await assertCurrent(context.gymId, input.revision);
      const notConfigured = () => new AppError('conflict', 'The gym has no Google client of its own', { google: ['not_configured'] });
      if (!gym.googleConfig) throw notConfigured();
      if ((await googleLogin(gym, userId)).removeBlocked)
        throw new AppError('conflict', 'Google is your only way to sign in: set up email or a password first', { google: ['only_sign_in'] });
      const after = await save(context, input.revision, async (before) => {
        if (!before.googleConfig) throw notConfigured();
        return { set: { googleConfig: null }, action: 'integrations.google_removed', before: googleAudit(before), after: googleAudit };
      });
      return googleLogin(after, userId);
    },

    /** Sends a test message through the submitted settings and saves them only if it is accepted. */
    async saveEmail(context: MutationContext, input: SaveEmailIntegrationRequest): Promise<{ test: 'sent' | 'failed'; failure?: SmtpTestFailure; integrations: Integrations }> {
      assertChangeable('email');
      const userId = userOf(context);
      // On a multi-gym install the test connection is made for a tenant: only SMTP ports and public addresses, so it
      // can't probe other services or the operator's network. A refused host is simply a failed test, like a name that
      // doesn't resolve, so the answer says nothing about which internal names exist.
      if (!single && !smtpPorts.includes(input.port))
        throw new AppError('invalid_request', 'Use an SMTP port: ' + smtpPorts.join(', '), { port: ['port_not_allowed'] });
      await assertCurrent(context.gymId, input.revision);
      const stored = storedSmtpFromRequest(input);
      // The test email is for the owner who asked for it, so it is written in their language.
      const locale = await scope(context.gymId, (tx) => readStaffLocale(tx, context.gymId, userId));
      const failure = await sendSmtpTest(stored, withLocale(locale, () => setupTestMessage(input.testTo)), options.sendTest, !single);
      if (failure) {
        await scope(context.gymId, (tx) => writeAudit(tx, { gymId: context.gymId, actorKind: 'user', actorUserId: userId,
          action: 'integrations.email_tested', targetType: 'gym', targetId: context.gymId,
          after: { test: 'failed', failure }, occurredAt: clock.now() }));
        return { test: 'failed', failure, integrations: await present(context.gymId, userId) };
      }
      await save(context, input.revision, async (gym) => ({ set: { smtpConfig: encryptSmtpConfig(options.key, context.gymId, stored) },
        action: 'integrations.email_saved', before: emailAudit(gym), after: emailAudit }), { emailTestSent: true });
      return { test: 'sent', integrations: await present(context.gymId, userId) };
    },

    /** The gym falls back to the install's `SMTP_*`. Refused while it would leave the signed-in owner no way to sign in. */
    async removeEmail(context: MutationContext, input: RemoveEmailIntegrationRequest): Promise<Integrations> {
      assertChangeable('email');
      const userId = userOf(context);
      const gym = await assertCurrent(context.gymId, input.revision);
      if (!gym.smtpConfig) throw new AppError('conflict', 'The gym has no email settings of its own', { email: ['not_configured'] });
      if ((await email(gym, userId)).removeBlocked)
        throw new AppError('conflict', 'Email is your only way to sign in: set a password first', { email: ['only_sign_in'] });
      await save(context, input.revision, async (before) => {
        if (!before.smtpConfig) throw new AppError('conflict', 'The gym has no email settings of its own', { email: ['not_configured'] });
        return { set: { smtpConfig: null }, action: 'integrations.email_removed', before: emailAudit(before), after: emailAudit };
      });
      return present(context.gymId, userId);
    },

    /**
     * Replaces the restricted key: the same permission probe and webhook endpoint lifecycle as setup. Once the gym has
     * Stripe customers, cards or card payments, the new key must be in the same mode and read at least one of them, with
     * two exceptions: a switch from test to live confirmed with `clearTestData` clears the test-mode references once the
     * live key connects (see `clearTestData`), and imported customer IDs alone, before any Stripe settings, are not checked.
     */
    async saveStripe(context: MutationContext, input: SaveStripeIntegrationRequest): Promise<Integrations> {
      assertChangeable('payments');
      const userId = userOf(context), gymId = context.gymId;
      const mode = restrictedKeyMode(input.restrictedKey, { testInstall });
      // Before the reads below: an earlier release may have left a switch, a saved mode or an imported card only in its audit row.
      const behind = mode === 'live' ? await caughtUp(gymId) : [];
      const { gym, previous, reference, saved, switching } = await scope(gymId, async (tx) => {
        const [row] = await readGym(tx, gymId);
        if (!row) throw new AppError('not_found', 'Gym not found');
        const stored = readStripeConfig(options.key, row.stripeConfig, gymId);
        // Only test to live: the test references are cleared, so the live key needn't read them. Live to test stays refused.
        const clearing = input.clearTestData && stored?.mode === 'test' && mode === 'live';
        // Checked again by the switch; here, before any endpoint is registered.
        if (clearing && row.revision === input.revision) await assertSettled(tx);
        return { gym: row, previous: stored, reference: await stripeReference(tx, gymId), saved: await savedStripeMode(tx, gymId), switching: clearing };
      });
      assertRevised(gym.revision === input.revision ? [gym] : []);
      if (switching) assertCaughtUp(behind);
      // With no key stored (a setup skip, or settings that can't be read), the latest saved key's mode, while the app's own references exist.
      const locked = previous?.mode ?? (reference?.own ? saved : null);
      if (reference && locked && locked !== mode && !switching) {
        // This refusal offers the switch, and the owner confirms the counts (`testData`) read after it.
        if (previous?.mode === 'test') assertCaughtUp(behind);
        throw new AppError('conflict', 'Stripe customers and payments exist in ' + locked + ' mode', { restrictedKey: ['mode_locked'] });
      }
      const checked = reference && !switching && !importedOnly(previous, reference) ? reference : null;
      const origin = await options.origin(gymId);
      let connected: { config: StripeConfig; reused: boolean; sameAccount: boolean }, returning: string | null = null;
      try {
        // After the permission probe, so a key missing a permission is told which one; before any endpoint is registered.
        connected = await stripe.connect(gymId, origin, input.revision, input.restrictedKey, previous, async () => {
          if (checked && !await readsStripeReference(transportFor(input.restrictedKey), checked))
            throw new AppError('conflict', 'The key belongs to another Stripe account', { restrictedKey: ['account_locked'] });
          if (gym.stripeConfig === null) returning = await returningDisconnect(scope, gymId, mode,
            path => readsStripeReference(transportFor(input.restrictedKey), { paths: [path] }));
          return checked?.own === true;
        });
      } catch (error) { throw stripeFailure(gymId, error, 'settings.stripe_key_failed'); }
      const { config, reused } = connected;
      // Assigned inside the save's transaction; the cast keeps TypeScript from narrowing it to null here.
      let retire = null as { checkouts: string[]; intents: string[] } | null;
      // A failed save leaves an unreferenced endpoint, never active credentials; the next successful save retires it.
      await save(context, input.revision, async (before, tx) => {
        // A card or payment recorded while Stripe was called would need the account check, which ran without one.
        const now = await stripeReference(tx, gymId);
        if (!checked && !switching && now !== null && !importedOnly(previous, now))
          throw new AppError('conflict', 'Stripe customers were recorded while the key was checked; try again');
        if (switching) retire = await clearTestData(tx, gymId, userId, before.timezone);
        const was = readStripeConfig(options.key, before.stripeConfig, gymId);
        const paused = await pauseRestoredBillingForStripe(tx, context, before.billingEnabled, clock.now(), config.mode);
        const next = { ...config, ...keptMissed(was, config, connected.sameAccount),
          ...(before.stripeConfig === null ? await missedSinceDisconnect(tx, gymId, returning, clock.now()) : {}) };
        return { set: { stripeConfig: encryptSecret(options.key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(next)),
          ...(paused ? { billingEnabled: false } : {}) }, action: 'integrations.stripe_saved',
          before: { mode: was?.mode ?? null, endpointId: was?.endpointId ?? null },
          after: () => ({ mode: config.mode, endpointId: config.endpointId, endpointReused: reused, testDataCleared: switching }),
          recorded: async (tx, audit, transaction) => {
            await recordStripeSave(tx, gymId, { auditId: audit.id, before: was?.mode ?? null, after: config.mode, testDataCleared: switching });
            // Events whose retries ran out while no key worked are queued again (`billing/webhooks/inbox.md`). Imported
            // references may be another account's than the events, so only the app's own prove the account.
            await configuredWebhookInbox()?.keySaved(transaction, { id: audit.id, timezone: before.timezone, sameAccount: checked?.own === true });
            await queueMissed(transaction, next, before.timezone);
          } };
      });
      await stripe.retireStale(gymId, origin, previous, config, reused);
      if (retire && previous) await retireTestObjects(gymId, previous, retire);
      return present(gymId, userId);
    },

    /** Disconnects Stripe while billing is off and nothing is in progress, unless Stripe refuses the key (`integrations.disconnect.ts`). */
    async removeStripe(context: MutationContext, input: RemoveStripeIntegrationRequest): Promise<Integrations> {
      assertChangeable('payments');
      const userId = userOf(context);
      await disconnectStripe(context, userId, input);
      return present(context.gymId, userId);
    },

    /**
     * A new key pair for a new or changed destination. The private key is returned once; the destination and key wait in
     * the gym's settings, and snapshots keep using the current ones until `confirmBackupKey`.
     */
    async createBackupKey(context: MutationContext, input: CreateBackupKeyRequest): Promise<{ privateKey: string; publicKey: string; integrations: Integrations }> {
      assertBackups();
      const userId = userOf(context);
      await assertCurrent(context.gymId, input.revision);
      // A typo in the endpoint, bucket or credentials would otherwise replace working backups with failing ones on confirmation.
      await requireBackupDestination(input.destination, context.gymId, options.checkDestination);
      const { privateKey, publicKey } = await backupKeyPair();
      const { destination, s3Config } = backupColumns(options.key, context.gymId, input.destination);
      await save(context, input.revision, async (gym) => {
        const settings = gym.settings as { integrations?: Record<string, unknown> };
        return { set: { settings: { ...settings, integrations: { ...settings.integrations, backup: { destination, publicKey, s3Config } satisfies PendingBackup } } },
          action: 'integrations.backup_key_created', before: { destination: backups(gym)?.destination ?? null, publicKey: gym.backupPublicKey },
          after: () => ({ pendingDestination: destination, pendingPublicKey: publicKey }) };
      });
      return { privateKey, publicKey, integrations: await present(context.gymId, userId) };
    },

    /** Activates the pending destination and key once the pasted private key matches. The blob key is kept: see `newBlobKey`. */
    async confirmBackupKey(context: MutationContext, input: ConfirmBackupKeyRequest): Promise<Integrations> {
      assertBackups();
      const userId = userOf(context);
      const publicKey = await recipientOf(input.privateKey);
      const saved = await save(context, input.revision, async (gym) => {
        const pending = pendingBackup(gym);
        if (!pending) throw new AppError('conflict', 'Generate a new backup key first', { privateKey: ['no_pending_key'] });
        if (pending.publicKey !== publicKey) throw new AppError('invalid_request', 'Backup key does not match', { privateKey: ['mismatch'] });
        // Restore and key rotation re-encrypt the pending credentials too. Check they still open before activating
        // them, stored afresh in their column; corrupt or unreadable pending credentials require a new backup key.
        const s3 = { secretClass: 's3_config', owner: context.gymId } as const;
        let s3Config: string;
        try { s3Config = encryptSecret(options.key, s3, decryptSecret(options.key, s3, pending.s3Config)); }
        catch { throw new AppError('conflict', 'Generate a new backup key first', { privateKey: ['no_pending_key'] }); }
        const settings = gym.settings as { integrations?: Record<string, unknown> };
        const integrations = { ...settings.integrations };
        delete integrations.backup;
        return { set: { backupDestination: pending.destination, s3Config,
          backupPublicKey: publicKey, backupBlobKey: gym.backupBlobKey ?? newBlobKey(options.key, context.gymId),
          backupRetentionBytes: gym.backupRetentionBytes ?? defaultRetentionBytes, settings: { ...settings, integrations } },
        action: 'integrations.backup_key_confirmed', before: { destination: backups(gym)?.destination ?? null, publicKey: gym.backupPublicKey },
        after: (after) => ({ destination: backups(after)?.destination ?? null, publicKey: after.backupPublicKey }) };
      });
      // The change is saved either way; a snapshot that can't be queued now is taken by the next hourly run.
      try { await options.requestSnapshot?.('settings:' + context.gymId + ':' + saved.revision); }
      catch (error) { logError('settings.backup_snapshot_request_failed', { gymId: context.gymId }, error); }
      return present(context.gymId, userId);
    },

    /**
     * Replaces the stored storage access key, after the destination accepts it. A pending change for the same
     * destination receives the same newly encrypted credentials so confirming it keeps the rotated key; a pending
     * change for another destination (endpoint, region or bucket), and the endpoint, bucket, backup key, blob key, retention budget and snapshots stay
     * as they are. The next snapshot reads the new key.
     */
    async replaceBackupCredentials(context: MutationContext, input: ReplaceBackupCredentialsRequest): Promise<Integrations> {
      assertBackups();
      const userId = userOf(context);
      const gym = await assertCurrent(context.gymId, input.revision);
      const notConfigured = () => new AppError('conflict', 'Set up backups first', { accessKeyId: ['not_configured'] });
      const current = backups(gym);
      if (!current?.configured || !current.destination) throw notConfigured();
      const checked = { ...current.destination, accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey };
      await requireBackupDestination(checked, context.gymId, options.checkDestination);
      const { s3Config } = backupColumns(options.key, context.gymId, checked);
      await save(context, input.revision, async (before) => {
        // The probe ran outside the transaction: never store credentials checked against another destination.
        const stored = backups(before);
        if (!stored?.configured || stored.destination?.endpoint !== checked.endpoint || stored.destination.region !== checked.region
          || stored.destination.bucket !== checked.bucket) throw notConfigured();
        const waiting = pendingBackup(before);
        const pendingUpdated = waiting !== null
          && waiting.destination.endpoint === checked.endpoint
          && waiting.destination.region === checked.region
          && waiting.destination.bucket === checked.bucket;
        const settings = before.settings as { integrations?: Record<string, unknown> };
        // Spread the stored entry, not the parsed one: keys a newer release stored there stay after a rollback.
        const set: Partial<Gym> = pendingUpdated
          ? { s3Config, settings: { ...settings, integrations: { ...settings.integrations,
            backup: { ...settings.integrations?.backup as PendingBackup, s3Config } satisfies PendingBackup } } }
          : { s3Config };
        // The key ID and secret are never audited.
        return { set, action: 'integrations.backup_credentials_replaced',
          before: { destination: stored.destination }, after: (after) => ({ destination: backups(after)?.destination ?? null, pendingUpdated }) };
      });
      return present(context.gymId, userId);
    },
  };
}
export type IntegrationsService = ReturnType<typeof createIntegrationsService>;

let configured: IntegrationsService | undefined;
/** The runtime passes its key, environment, auth configuration, gym origin and account lookup. */
export function configureIntegrations(options: IntegrationsOptions): void { configured = createIntegrationsService(options); }
export function integrationsService(): IntegrationsService {
  if (!configured) throw new AppError('unavailable', 'Integrations are not configured');
  return configured;
}
