// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gte, inArray, isNull, ne } from 'drizzle-orm';
import { auditEvents, forGym, households, paymentMethods, unsavedPaymentMethods, uuidv7, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { logInfo, logWarn } from '../../../../core/log.js';
import type { PaymentMethod, Payments } from '../../../../infra/payments/index.js';
import { holdGymSettings, readGymSettings } from '../../../settings/settings.js';
import { defaultRefusal, stillChargeable } from '../../payments.mutations.js';
import { audit } from '../../transitions/store.js';

/** How a method reached the app, when that changes whether it may become the household's default. */
interface Late {
  /** One given long ago, which staff settle only now: it never replaces a default that can still be charged. */
  keepDefault?: boolean | undefined;
  /** Saved for an event the app read back: it never replaces a default chosen since Stripe saved it. */
  readBack?: boolean | undefined;
}

/** Row locks serialize card changes per household; never re-enable a staff-revoked method. */
export function createCardHandlers(options: { scope: typeof forGym; clock: Clock }) {
  const { scope, clock } = options;
  const system = (gymId: string) => ({ gymId, actor: { kind: 'system' as const } });
  const incompleteBankSkipped = 'billing.payment_method.incomplete_bank_skipped';
  const collectionCompleted = 'billing.payment_method.deferred_collection_completed';
  const unsavedKey = [unsavedPaymentMethods.gymId, unsavedPaymentMethods.householdId, unsavedPaymentMethods.processorId];
  /**
   * The household's record of a bank method it hasn't saved: its revocation, its skip for missing digits (with the
   * skip's mandate, setup and time) and its completed collection. Callers hold the household row lock, under which
   * every write of the record happens.
   */
  async function readUnsaved(tx: Transaction, householdId: string, methodId: string) {
    return (await tx.select().from(unsavedPaymentMethods).where(and(
      eq(unsavedPaymentMethods.householdId, householdId), eq(unsavedPaymentMethods.processorId, methodId))))[0];
  }
  // Callers hold the household row lock. A method has no time of its own for when it was chosen, so this reads the
  // audit row of each choice.
  // TODO: keep that time on the payment method and read it here.
  async function defaultChangedSince(tx: Transaction, householdId: string, since: Date) {
    const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
      eq(auditEvents.action, 'billing.card.default_changed'), eq(auditEvents.targetType, 'payment_method'),
      inArray(auditEvents.targetId, tx.select({ id: paymentMethods.id }).from(paymentMethods)
        .where(eq(paymentMethods.householdId, householdId))),
      gte(auditEvents.occurredAt, since)));
    return rows.some(({ after }) => (after as { householdId?: unknown } | null)?.householdId === householdId);
  }
  async function save(gymId: string, method: PaymentMethod, collect = false, mandateId?: string,
    { eventId, keepDefault = false, readBack = false }: Late & { eventId?: string | undefined } = {}): Promise<{ setupId: string } | undefined> {
    if (!Number.isFinite(method.createdAt.getTime())) throw new Error('Payment method creation time is unresolved');
    return scope(gymId, async tx => {
      // Lock order: gym settings (key share), then household, as staff default changes and the Stripe key switch take
      // the gym before households. The held currency decides whether a collected method may become default.
      await holdGymSettings(tx, gymId);
      const gym = await readGymSettings(tx, gymId), { currency } = gym;
      const household = (await tx.select().from(households).where(eq(households.stripeCustomerId, method.customerId)).for('update'))[0];
      if (!household) {
        // A collection must find its household, so it fails for retry. An update for a customer no household is
        // linked to (an erased household's redacted card, or a dashboard card never imported) has nothing to change.
        if (collect) throw new Error('Saved card household is unresolved');
        logInfo('billing.payment_method.household_unresolved', { gymId, paymentMethodId: method.id,
          customerId: method.customerId, ...(eventId ? { eventId } : {}) });
        return;
      }
      const existing = (await tx.select().from(paymentMethods).where(eq(paymentMethods.processorId, method.id)).for('update'))[0];
      if (existing && existing.householdId !== household.id) throw new Error('Saved card household mismatch');
      if (existing?.revokedAt) return;
      const unsaved = method.type !== 'card' ? await readUnsaved(tx, household.id, method.id) : undefined;
      // A bank method revoked before it was saved is never saved.
      if (!existing && unsaved?.revokedAt) return;
      // The skip's time comes from the injected clock, as every default change's audit time does.
      const skipped = unsaved?.skippedAt
        ? { mandateId: unsaved.skipMandateId, setupId: unsaved.skipSetupId, skippedAt: unsaved.skippedAt } : undefined;
      // The skipped setup's link completion runs until it records a completion or terminal outcome.
      const collected = typeof skipped?.setupId === 'string' && !unsaved?.collectionCompletedAt
        ? { setupId: skipped.setupId } : undefined;
      // An update can finish a bank collection previously skipped for missing digits.
      if (!collect && !existing) {
        if (!skipped) return;
        collect = true;
        if (typeof skipped.mandateId === 'string') mandateId ??= skipped.mandateId;
      }
      if (!collect && method.type !== 'card' && existing) {
        const bankName = method.bankName ?? null;
        if (existing.bankName !== bankName || existing.last4 !== method.last4) {
          const details = { bankName, last4: method.last4 };
          await tx.update(paymentMethods).set(details).where(eq(paymentMethods.id, existing.id));
          await audit(tx, system(gymId), clock, 'billing.payment_method.updated', 'payment_method', existing.id, details);
        }
        return collected;
      }
      const current = (await tx.select().from(paymentMethods).where(and(eq(paymentMethods.householdId, household.id),
        eq(paymentMethods.isDefault, true))))[0];
      // A method the gym's currency can't charge automatically is saved but never made default here.
      const chargeable = defaultRefusal({ type: method.type, mandateId: mandateId ?? existing?.mandateId ?? null }, currency) === null;
      // A chargeable collection replaces a default the currency can't charge, whatever their processor times.
      const currentRefused = !!current && defaultRefusal({ type: current.type, mandateId: current.mandateId }, currency) !== null;
      const chosenSince = async (since: Date) => !!current && current.id !== existing?.id
        && await defaultChangedSince(tx, household.id, since);
      // A skipped bank collection never replaces a default chosen since its skip.
      const chosenSinceSkip = !!skipped && await chosenSince(skipped.skippedAt);
      // Nor does a method saved for an event read back late replace one chosen since Stripe saved it, unless the
      // currency can't charge that one.
      const chosenSinceSaved = collect && readBack && !currentRefused && await chosenSince(method.createdAt);
      // `keepDefault`: nothing stores when the default was chosen, so one that can still be charged stays, however old it is.
      const kept = keepDefault && !!current && stillChargeable(current, gym, clock.now());
      const newer = collect && !chosenSinceSkip && !chosenSinceSaved && !kept && chargeable && (!current || keepDefault || currentRefused || current.processorCreatedAt === null
        || current.processorCreatedAt < method.createdAt
        || (current.processorCreatedAt.getTime() === method.createdAt.getTime() && current.processorId < method.id));
      const rowId = existing?.id ?? uuidv7();
      const details = { last4: method.last4, expiryMonth: method.type === 'card' ? method.expiresMonth : null,
        expiryYear: method.type === 'card' ? method.expiresYear : null, processorCreatedAt: method.createdAt,
        ...(method.type === 'card' ? {} : { type: method.type, bankName: method.bankName ?? null, ...(mandateId ? { mandateId } : {}) }) };
      if (newer) await tx.update(paymentMethods).set({ isDefault: false }).where(and(
        eq(paymentMethods.householdId, household.id), eq(paymentMethods.isDefault, true), ne(paymentMethods.id, rowId)));
      const isDefault = newer ? true : existing?.isDefault ?? false;
      const changed = !existing || existing.last4 !== details.last4 || existing.expiryMonth !== details.expiryMonth
        || existing.expiryYear !== details.expiryYear || existing.isDefault !== isDefault
        || existing.processorCreatedAt?.getTime() !== method.createdAt.getTime()
        || (method.type !== 'card' && (existing.type !== method.type || existing.bankName !== details.bankName
          || (!!mandateId && existing.mandateId !== mandateId)));
      if (!existing) await tx.insert(paymentMethods).values({ id: rowId, gymId, householdId: household.id,
        processorId: method.id, brand: method.type === 'card' ? method.brand ?? null : null, ...details, isDefault, createdAt: clock.now() });
      else if (changed) await tx.update(paymentMethods).set({ ...details, isDefault }).where(eq(paymentMethods.id, rowId));
      if (changed) await audit(tx, system(gymId), clock, 'billing.payment_method.updated', 'payment_method', rowId,
        { ...details, isDefault });
      return collected;
    });
  }
  /** Saves a method the payer just gave, as the default when it is the newest. With `keepDefault` (one given long ago, which staff
   * settle only now) it becomes the default only when the household has none it can charge. */
  async function collect(gymId: string, provider: Payments, customerId: string, methodId: string, mandateId?: string, setupId?: string,
    late: Late = {}) {
    const found = await provider.readPaymentObject({ kind: 'payment_method', id: methodId });
    if (found.status === 'unknown' && found.incompleteBankMethod?.customerId === customerId) {
      logWarn('billing.payment_method.incomplete_bank', { gymId, paymentMethodId: methodId });
      const hasHousehold = await scope(gymId, async tx => {
        // Gym settings before the household, as in save.
        await holdGymSettings(tx, gymId);
        const household = (await tx.select({ id: households.id }).from(households)
          .where(eq(households.stripeCustomerId, customerId)).for('update'))[0];
        if (!household) return false;
        // The first skip keeps its mandate, setup and time; its audit is history.
        const skip = { skippedAt: clock.now(), skipMandateId: mandateId ?? null, skipSetupId: setupId ?? null };
        const [skipped] = await tx.insert(unsavedPaymentMethods).values({ id: uuidv7(), gymId, householdId: household.id,
          processorId: methodId, ...skip }).onConflictDoUpdate({ target: unsavedKey, set: skip,
          setWhere: isNull(unsavedPaymentMethods.skippedAt) }).returning({ id: unsavedPaymentMethods.id });
        if (skipped) await audit(tx, system(gymId), clock, incompleteBankSkipped, 'household', household.id,
          { paymentMethodId: methodId, ...(mandateId ? { mandateId } : {}), ...(setupId ? { setupId } : {}) });
        return true;
      });
      if (!hasHousehold) return;
      // An update may have arrived before the skip was committed.
      const refreshed = await provider.readPaymentObject({ kind: 'payment_method', id: methodId });
      if (refreshed.status === 'found' && refreshed.value.kind === 'payment_method' && refreshed.value.object.customerId === customerId)
        await save(gymId, refreshed.value.object, true, mandateId, late);
      return;
    }
    if (found.status !== 'found' || found.value.kind !== 'payment_method' || found.value.object.customerId !== customerId)
      throw new Error('Collected payment method is unresolved');
    await save(gymId, found.value.object, true, mandateId, late);
  }
  async function setup(gymId: string, provider: Payments, id: string, late?: Late) {
    const found = await provider.readPaymentObject({ kind: 'setup', id });
    if (found.status !== 'found' || found.value.kind !== 'setup') throw new Error('SetupIntent is unresolved');
    const setup = found.value.object;
    if (setup.metadata.gymId !== gymId) throw new Error('SetupIntent gym mismatch');
    if (setup.status !== 'succeeded') return;
    if (!setup.paymentMethodId) throw new Error('Successful SetupIntent has no payment method');
    await collect(gymId, provider, setup.customerId, setup.paymentMethodId, setup.mandateId, id, late);
  }
  /** Records once that a deferred collection's setup link completion ended, so later updates skip it. */
  async function markCollectionCompleted(gymId: string, customerId: string, methodId: string, setupId: string,
    outcome?: 'abandoned' | 'unlinked'): Promise<boolean> {
    return scope(gymId, async tx => {
      // Gym settings before the household, as in save.
      await holdGymSettings(tx, gymId);
      const household = (await tx.select({ id: households.id }).from(households)
        .where(eq(households.stripeCustomerId, customerId)).for('update'))[0];
      if (!household) return false;
      const completed = { collectionCompletedAt: clock.now(), collectionOutcome: outcome ?? 'completed' };
      const [marked] = await tx.insert(unsavedPaymentMethods).values({ id: uuidv7(), gymId, householdId: household.id,
        processorId: methodId, ...completed }).onConflictDoUpdate({ target: unsavedKey, set: completed,
        setWhere: isNull(unsavedPaymentMethods.collectionCompletedAt) }).returning({ id: unsavedPaymentMethods.id });
      if (!marked) return false;
      await audit(tx, system(gymId), clock, collectionCompleted, 'household', household.id,
        { paymentMethodId: methodId, setupId, ...(outcome ? { outcome } : {}) });
      return true;
    });
  }
  return { collect, setup, markCollectionCompleted,
    update: (gymId: string, method: PaymentMethod, eventId?: string, readBack?: boolean) =>
      save(gymId, method, false, undefined, { eventId, readBack }) };
}
