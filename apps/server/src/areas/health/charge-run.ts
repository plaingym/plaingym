// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { auditEvents, forGym, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { formatCount, type Clock } from '@plaingym/shared';
import { chargeRunHealthDetailsSchema } from '@plaingym/shared/contracts';
import type { ChargeRunHealthDetails } from '@plaingym/shared/contracts';
import type { ChargeRunner } from '../billing/runner/index.js';
import { openChargeFailures } from '../billing/runner/failures.js';
import { readGymSettings } from '../settings/settings.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import messages from '../../../../../locales/en/health/charge-run.json' with { type: 'json' };
import { healthProvider } from './status.js';
import { logError } from '../../core/log.js';
import { createContextTranslator, currentFormattingLocale } from '../../core/language.js';

const t = createContextTranslator({ 'health/charge-run': messages });
const started = 'billing.runner.run.started', completed = 'billing.runner.run.completed';
export interface ChargeRunOptions { scope?: typeof forGym; clock: Clock; settings: GymSettingsAccessor; }
/** Wrap the runner before composing its jobs. No payment calls occur inside the audit transactions. */
export function monitorChargeRunner(runner: ChargeRunner, options: ChargeRunOptions): ChargeRunner {
  const scope = options.scope ?? forGym;
  return { ...runner, async daily(gymId, run) {
    if (!(await options.settings.get(gymId)).billingEnabled) return runner.daily(gymId, run);
    const lastStartedAt = options.clock.now().toISOString(), runId = uuidv7(options.clock.now().getTime());
    const record = (details: ChargeRunHealthDetails) => scope(gymId, tx => writeAudit(tx, {
      gymId, actorKind: 'system', action: details.result === 'running' ? started : completed, targetType: 'charge_run', targetId: runId,
      after: details, occurredAt: options.clock.now(),
    }));
    await record({ lastStartedAt, lastCompletedAt: null, result: 'running', invoicesProcessed: 0, failures: 0 });
    let result: Awaited<ReturnType<ChargeRunner['daily']>>;
    try { result = await runner.daily(gymId, run); }
    catch (error) {
      try {
        await record({ lastStartedAt, lastCompletedAt: options.clock.now().toISOString(), result: 'failed', invoicesProcessed: 0, failures: 1 });
      } catch (recordError) {
        logError('billing.runner.failure_record_failed', { gymId, runId }, recordError);
      }
      throw error;
    }
    await record({ lastStartedAt, lastCompletedAt: options.clock.now().toISOString(),
      result: result.errors.length ? 'failed' : 'succeeded', invoicesProcessed: result.attempted, failures: result.errors.length });
    return result;
  } };
}
const billingOn = (switches: unknown) => (switches as { billingEnabled?: boolean } | null)?.billingEnabled;
/** When billing was last turned on, from the go-live switch's audit; with no such record, when the gym was created. */
async function billingOnSince(tx: Transaction, gymId: string) {
  const saves = await tx.select({ before: auditEvents.before, after: auditEvents.after, occurredAt: auditEvents.occurredAt }).from(auditEvents)
    .where(and(eq(auditEvents.action, 'settings.go_live.updated'), eq(auditEvents.targetType, 'gym'), eq(auditEvents.targetId, gymId)))
    .orderBy(desc(auditEvents.occurredAt));
  // The same audit records the other switches too: only a save that changed billing from off to on counts.
  const turnedOn = saves.find(save => billingOn(save.before) === false && billingOn(save.after) === true);
  return turnedOn?.occurredAt ?? new Date((await readGymSettings(tx, gymId)).createdAt);
}
export function createChargeRunHealthProvider(options: Pick<ChargeRunOptions, 'scope' | 'settings'>) {
  const scope = options.scope ?? forGym;
  return healthProvider('last_charge_run', async context => {
    const checkedAt = context.clock.now().toISOString(), gym = await options.settings.get(context.gymId);
    const { rows, reports, onSince } = await scope(context.gymId, async tx => {
      const rows = await tx.select({ after: auditEvents.after }).from(auditEvents)
        .where(and(inArray(auditEvents.action, [started, completed]), eq(auditEvents.targetType, 'charge_run')))
        // Completion sorts before start even when the injected clock has not advanced.
        .orderBy(desc(auditEvents.targetId), asc(auditEvents.action)).limit(1);
      return { rows, reports: await openChargeFailures(tx, context.clock.now()),
        onSince: gym.billingEnabled ? await billingOnSince(tx, context.gymId) : null };
    });
    const details = rows.length ? chargeRunHealthDetailsSchema.parse(rows[0]!.after) : {
      lastStartedAt: null, lastCompletedAt: null, result: 'never_run' as const, invoicesProcessed: 0, failures: 0,
    };
    const age = (since: number) => context.clock.now().getTime() - since;
    // A completed run older than 26 hours or a running run older than 2 hours needs attention.
    const stale = details.lastStartedAt !== null && age(Date.parse(details.lastStartedAt))
      > (details.result === 'running' ? 2 : 26) * 3_600_000;
    // With no run since billing was turned on, the first daily run has the same 26 hours to appear.
    const firstRunPending = onSince !== null && age(onSince.getTime()) < 26 * 3_600_000;
    // A run that ended before then (or, with no end recorded, started before then) and failed or went stale says nothing
    // about the runs due since: no run was due while billing was off.
    const endedAt = details.lastCompletedAt ?? details.lastStartedAt;
    const outdated = onSince !== null && endedAt !== null && Date.parse(endedAt) < onSince.getTime()
      && (details.result === 'failed' || stale);
    const state = !gym.billingEnabled ? 'disabled' : outdated ? (firstRunPending ? 'first_run_pending' : 'stale')
      : details.result === 'failed' ? 'failed' : stale ? 'stale'
      : details.result !== 'never_run' ? details.result : firstRunPending ? 'first_run_pending' : 'first_run_overdue';
    // A stopped run's failures stay until each invoice is collected or staff dismiss them, whatever later runs did.
    const failures = new Map(reports.flatMap(report => report.failures.map(failure => [failure.invoiceId, failure.number])));
    const numbers = [...failures.values()].flatMap(number => number === null ? [] : ['#' + number]);
    const count = formatCount(failures.size, currentFormattingLocale());
    if (state !== 'disabled' && failures.size) return { id: 'last_charge_run', checkedAt, details, status: 'error',
      message: numbers.length ? t('health/charge-run:chargeFailures', { count, invoices: numbers.slice(0, 5).join(', ') })
        : t('health/charge-run:chargeFailuresUnnumbered', { count }) };
    return { id: 'last_charge_run', checkedAt, details,
      status: state === 'disabled' ? 'not_configured' : state === 'failed' ? 'error'
        : state === 'succeeded' || state === 'first_run_pending' ? 'healthy' : 'warning',
      message: t('health/charge-run:' + state) };
  });
}
