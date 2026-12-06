// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed upsert of gym-owned recovery rows from the gym's own audit rows, used inside forGym only; the stored events are locked by inbox-recovery.ts.
import { sql } from 'drizzle-orm';
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';
import { lockStoredEvents, webhookDispatchRecoveryExhausted, webhookDispatchRetried } from './inbox-recovery.js';

/**
 * Webhook dispatch recovery: each stored event's resets and exhaustion. Every release audits each of them, so an event
 * with a dispatch audit stamped after its row's last one has its row rebuilt from all its audits, by the rule of
 * migration `0063_webhook_recovery_state`. A row whose last stamp covers them all stays as it is.
 */
export const webhookRecoveryCatchup: AuditCatchupStep = {
  key: 'webhook_recovery',
  actions: [webhookDispatchRetried, webhookDispatchRecoveryExhausted],
  async apply(tx, gymId, rows) {
    // Every reset and exhaustion commits under its event's row lock, so the statement after it sees them all.
    const eventIds = await lockStoredEvents(tx, gymId, [...new Set(rows.map(row => row.targetId))]);
    if (!eventIds.length) return;
    // eslint-disable-next-line database/system-tables -- Names only audit_events and stripe_event_recovery, both gym-owned, with every value bound.
    await tx.execute(sql`
      with dispatch as (
        select audit.target_id, max(audit.occurred_at) as last_stamp,
          max(audit.occurred_at) filter (where audit.action = ${webhookDispatchRecoveryExhausted}) as exhausted_at
        from audit_events as audit
        where audit.gym_id = ${gymId} and audit.action in (${webhookDispatchRetried}, ${webhookDispatchRecoveryExhausted})
          and audit.target_id in ${eventIds}
        group by audit.target_id
      )
      insert into stripe_event_recovery as kept (id, gym_id, event_id, resets, last_reset_at, last_reset_stamp, exhausted_at,
        last_dispatch_stamp)
      select dispatch.target_id, ${gymId}::uuid, dispatch.target_id,
        (select count(*)::integer from audit_events as reset where reset.gym_id = ${gymId}
          and reset.action = ${webhookDispatchRetried} and reset.target_id = dispatch.target_id
          and reset.occurred_at >= coalesce(dispatch.exhausted_at, '-infinity'::timestamptz)),
        latest.own_at, latest.stamp, dispatch.exhausted_at, dispatch.last_stamp
      from dispatch
      left join lateral (
        -- Only a valid UTC ISO time is read as the reset's own time, so no audit row can fail the step.
        select coalesce(case when reset.after->>'at' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?Z$'
            and pg_input_is_valid(reset.after->>'at', 'timestamptz')
            then (reset.after->>'at')::timestamptz end, reset.occurred_at) as own_at,
          reset.occurred_at as stamp
        from audit_events as reset
        where reset.gym_id = ${gymId} and reset.action = ${webhookDispatchRetried} and reset.target_id = dispatch.target_id
          and reset.occurred_at >= coalesce(dispatch.exhausted_at, '-infinity'::timestamptz)
        order by reset.occurred_at desc, reset.id desc limit 1
      ) as latest on true
      on conflict (gym_id, event_id) do update set resets = excluded.resets, last_reset_at = excluded.last_reset_at,
        last_reset_stamp = excluded.last_reset_stamp, exhausted_at = excluded.exhausted_at,
        last_dispatch_stamp = excluded.last_dispatch_stamp
      where kept.last_dispatch_stamp is null or kept.last_dispatch_stamp < excluded.last_dispatch_stamp`);
  },
};
