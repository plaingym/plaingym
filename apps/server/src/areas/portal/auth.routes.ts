// SPDX-License-Identifier: AGPL-3.0-only
import { AppError, listedLanguage } from '@plaingym/shared';
import { portalContracts } from '@plaingym/shared/contracts';
import { deleteAppCookie, readAppCookie } from '../../core/cookies.js';
import { languageCookie } from '../../core/language.js';
import { logWarn } from '../../core/log.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService, type MembersService } from '../members/members.js';
import { portalRoute as route, portalIdentity } from './auth.permissions.js';
import { createPortalPwaRoutes } from './auth.pwa.js';
import { createPortalHouseholdService, type PortalHouseholdService } from './household.js';

export function createPortalAuthRoutes(households = createMemberHouseholdContext(), members: Pick<MembersService, 'adoptMemberLanguage'> = createMembersService(),
  portal: Pick<PortalHouseholdService, 'requireManaged'> = createPortalHouseholdService({ households })) {
  const contract = portalContracts.context;
  return [route({ ...contract, responses: { 200: { description: 'Current member access', content: { 'application/json': { schema: contract.response } } } } }, async ctx => {
    const context = ctx.get('context'), identity = portalIdentity(context);
    const scope = await households.resolve(identity);
    // The portal reads its access first after a sign-in. A language the visitor chose with the switcher before signing in
    // becomes the login's own member's language when they have none saved and decide it themselves (an adult, not a child's
    // own login: the payer decides for children); the browser's choice is then cleared, so a later change by the member or
    // staff applies.
    const chosen = context.gym.languageSwitcher === false ? undefined : listedLanguage(readAppCookie(ctx, languageCookie));
    const memberId = scope.memberId;
    const keep = async (language: string, id: string) => {
      const own = await portal.requireManaged(identity, id, 'language.self', context.gym.timezone);
      return own.language === null && await members.adoptMemberLanguage({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } }, id, language);
    };
    // Keeping the choice is a convenience: a login that doesn't decide its own language keeps nothing, and a failure to save
    // leaves the cookie for the next read and never refuses access.
    if (chosen && memberId && await keep(chosen, memberId).catch((error: unknown) => {
      if (!(error instanceof AppError && error.code === 'forbidden')) logWarn('portal.language_adopt_failed', { gymId: identity.gymId }, error);
      return false;
    })) deleteAppCookie(ctx, languageCookie);
    ctx.header('Cache-Control', 'no-store');
    ctx.header('Vary', 'Cookie');
    return ctx.json({ data: scope.role === 'payer' ? { role: 'payer' as const, memberId: scope.memberId ?? null }
      : { role: 'member' as const, memberId: scope.memberId } }, 200);
  })];
}
export const routes = [...createPortalAuthRoutes(), ...createPortalPwaRoutes()];
