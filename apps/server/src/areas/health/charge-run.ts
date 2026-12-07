// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { auditEvents, forGym, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { formatCount, type Clock } from '@plaingym/shared';
import { addDays, localDate, zonedInstant } from '@plaingym/shared/time';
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
/** Every audit that switches billing: the go-live switch, a pause for new Stripe settings after a restore, and a restore. */
const billingSwitches = ['settings.go_live.updated', 'settings.go_live.billing_paused_for_stripe', 'restore.completed'];
/**
 * When billing was last turned on (with no such record, when the gym was created), and each pause that ended with the
 * switch turned on again.
 */
async function billingHistory(tx: Transaction, gymId: string) {
  const saves = await tx.select({ action: auditEvents.action, before: auditEvents.before, after: auditEvents.after, occurredAt: auditEvents.occurredAt })
    .from(auditEvents)
    .where(and(inArray(auditEvents.action, billingSwitches), eq(auditEvents.targetType, 'gym'), eq(auditEvents.targetId, gymId)))
    .orderBy(asc(auditEvents.occurredAt));
  const pauses: { from: Date; to: Date; restored: boolean }[] = [];
  let onSince: Date | undefined, offSince: Date | undefined, restored = false;
  for (const save of saves) {
    if (billingOn(save.after) === false) {
      // A save of another switch records billing as off too: the pause starts at the first such record.
      offSince ??= save.occurredAt;
      restored ||= save.action === 'restore.completed';
    } else if (billingOn(save.before) === false && billingOn(save.after) === true) {
      onSince = save.occurredAt;
      if (offSince) pauses.push({ from: offSince, to: onSince, restored });
      offSince = undefined; restored = false;
    }
  }
  return { onSince: onSince ?? new Date((await readGymSettings(tx, gymId)).createdAt), pauses };
}
/** Whether a daily run, due at 09:00 gym time, fell after `from` and before `to`. */
function runDueBetween(from: Date, to: Date, timezone: string) {
  const dueOn = (date: string) => zonedInstant(date, '09:00', timezone, { gap: 'shift' })!;
  const date = localDate(from, timezone), sameDay = dueOn(date);
  return (sameDay > from ? sameDay : dueOn(addDays(date, 1))) < to;
}
export function createChargeRunHealthProvider(options: Pick<ChargeRunOptions, 'scope' | 'settings'>) {
  const scope = options.scope ?? forGym;
  return healthProvider('last_charge_run', async context => {
    const checkedAt = context.clock.now().toISOString(), gym = await options.settings.get(context.gymId);
    const { rows, reports, billing } = await scope(context.gymId, async tx => {
      const rows = await tx.select({ after: auditEvents.after }).from(auditEvents)
        .where(and(inArray(auditEvents.action, [started, completed]), eq(auditEvents.targetType, 'charge_run')))
        // Completion sorts before start even when the injected clock has not advanced.
        .orderBy(desc(auditEvents.targetId), asc(auditEvents.action)).limit(1);
      return { rows, reports: await openChargeFailures(tx, context.clock.now()),
        billing: gym.billingEnabled ? await billingHistory(tx, context.gymId) : null };
    });
    const details = rows.length ? chargeRunHealthDetailsSchema.parse(rows[0]!.after) : {
      lastStartedAt: null, lastCompletedAt: null, result: 'never_run' as const, invoicesProcessed: 0, failures: 0,
    };
    const age = (since: number) => context.clock.now().getTime() - since;
    // A completed run older than 26 hours or a running run older than 2 hours needs attention.
    const stale = details.lastStartedAt !== null && age(Date.parse(details.lastStartedAt))
      > (details.result === 'running' ? 2 : 26) * 3_600_000;
    // With no run since billing was turned on, the first daily run has the same 26 hours to appear.
    const awaited = (turnedOn: Date) => age(turnedOn.getTime()) < 26 * 3_600_000;
    const firstRunPending = billing !== null && awaited(billing.onSince);
    // A failed or stale run stops counting once a pause since it ended (or, with no end recorded, since it started) has
    // skipped a daily run. A pause that began with a restore counts too: the database has no runs from between its
    // snapshot and the restore.
    const endedAt = Date.parse(details.lastCompletedAt ?? details.lastStartedAt ?? '');
    const skipping = billing?.pauses.findLast(pause => pause.to.getTime() > endedAt
      && (pause.restored || runDueBetween(new Date(Math.max(pause.from.getTime(), endedAt)), pause.to, gym.timezone)));
    const outdated = details.result === 'failed' || stale ? skipping : undefined;
    // The next run's 26 hours count from the end of that pause: a later one that skipped nothing doesn't restart them.
    const state = !gym.billingEnabled ? 'disabled' : outdated ? (awaited(outdated.to) ? 'next_run_pending' : 'stale')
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
        : state === 'succeeded' || state === 'first_run_pending' || state === 'next_run_pending' ? 'healthy' : 'warning',
      message: t('health/charge-run:' + state) };
  });
}
