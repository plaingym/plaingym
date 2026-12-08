// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { healthContracts } from '@plaingym/shared/contracts';
import type { EnsureCaughtUp } from '../../core/audit-catchup.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createContextTranslator } from '../../core/language.js';
import type { TransitionEffects } from '../billing/transitions/effects.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';

const t = createContextTranslator();

type EffectFailures = Pick<TransitionEffects, 'exhaustedEffects' | 'retryEffect' | 'dismissEffect'>;
let configured: EffectFailures | undefined;
export function configureEffectFailures(effects: EffectFailures) { configured = effects; }
/** Retry and Dismiss catch the gym up first, so they see a dismissal or retry an earlier release only audited. */
export function createEffectFailureRoutes(effects?: EffectFailures, caughtUp: EnsureCaughtUp = ensureCaughtUp): readonly RouteRegistration[] {
  const read = () => {
    const found = effects ?? configured;
    if (!found) throw new AppError('unavailable', t('health/effect-failures:serverUnavailable'));
    return found;
  };
  const list = healthContracts.listEffectFailures;
  return [
    route({ ...list, responses: { 200: { description: 'Exhausted invoice effects', content: { 'application/json': { schema: list.response } } } } }, async c => {
      const context = c.get('context'), principal = context.principal;
      if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Gym not found');
      const data = await read().exhaustedEffects(context.gym.gymId);
      c.header('Cache-Control', 'no-store');
      return c.json({ data }, 200);
    }),
    ...(['retryEffect', 'dismissEffect'] as const).map(action => {
      const contract = healthContracts[action];
      return route({ ...contract, request: { body: { required: true, content: { 'application/json': { schema: contract.body } } } },
        responses: { 200: { description: 'Invoice effect action', content: { 'application/json': { schema: contract.response } } } } }, async c => {
        const context = c.get('context'), principal = context.principal;
        if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Gym not found');
        const service = read();
        await caughtUp(context.gym.gymId);
        const data = await service[action]({ gymId: context.gym.gymId, actor: { kind: 'user', userId: principal.userId } }, c.req.valid('json').effectId);
        c.header('Cache-Control', 'no-store');
        return c.json({ data }, 200);
      });
    }),
  ];
}
export const routes = createEffectFailureRoutes();
