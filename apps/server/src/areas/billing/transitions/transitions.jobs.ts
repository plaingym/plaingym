// SPDX-License-Identifier: AGPL-3.0-only
import { caughtUpFirst, type EnsureCaughtUp } from '../../../core/audit-catchup.js';
import type { JobRegistration } from '../../../core/registry.js';
import { ensureCaughtUp } from '../../health/audit-catchup.steps.js';
import type { TransitionEffects } from './effects.js';
import { effectJob } from './effects.js';
import { idSchema } from '@plaingym/shared/contracts';

let configured: TransitionEffects | undefined;
export function configureTransitionEffects(effects: TransitionEffects) { configured = effects; }
export function createTransitionJobs(read: () => TransitionEffects | undefined = () => configured,
  caughtUp: EnsureCaughtUp = ensureCaughtUp): readonly JobRegistration[] {
  return caughtUpFirst([
    // Recover interrupted zero-value issuance and effect publication after a crash or queue outage.
    { id: 'billing.transitions.publish', cron: '11 * * * *', async handler(_payload, context) {
      const service = read();
      let gym: Awaited<ReturnType<TransitionEffects['settings']>> | undefined;
      // A failed settlement still fails the job, but never stops the effect recovery below.
      try { gym = await service?.settings(context.gymId); await service?.settleZeroInvoices(context.gymId, gym); }
      finally {
        try { if (gym) await service?.publish(context.gymId, gym); }
        finally { await service?.recoverFailed(context.gymId); }
      }
    } },
    { id: effectJob, async handler(payload, context) {
      const service = read();
      if (!service) throw new Error('Invoice transition effects are not configured');
      await service.run(idSchema.parse((payload as { effectId?: unknown } | null)?.effectId), context);
    } },
  ], caughtUp);
}
export const jobs = createTransitionJobs();
