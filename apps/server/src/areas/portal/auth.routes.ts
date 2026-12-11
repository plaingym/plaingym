// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { portalContracts } from '@plaingym/shared/contracts';
import { createOwnLanguageReader, forgetSwitcherChoice, preferSavedLanguage, signInChoice, type OwnLanguage } from '../../core/language.js';
import { logWarn } from '../../core/log.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService, type MembersService } from '../members/members.js';
import { portalRoute as route, portalIdentity } from './auth.permissions.js';
import { createPortalPwaRoutes } from './auth.pwa.js';
import { createPortalCredentialService, type PortalCredentialService } from './credentials.js';
import { createPortalHouseholdService, type PortalHouseholdService } from './household.js';

export function createPortalAuthRoutes(households = createMemberHouseholdContext(), members: Pick<MembersService, 'adoptMemberLanguage'> = createMembersService(),
  portal: Pick<PortalHouseholdService, 'requireManaged'> = createPortalHouseholdService({ households }), ownLanguage: OwnLanguage = createOwnLanguageReader(),
  credentials: Pick<PortalCredentialService, 'keptForMembers'> = createPortalCredentialService({ households })) {
  const contract = portalContracts.context;
  return [route({ ...contract, responses: { 200: { description: 'Current member access', content: { 'application/json': { schema: contract.response } } } } }, async ctx => {
    const context = ctx.get('context'), identity = portalIdentity(context);
    const scope = await households.resolve(identity);
    // The portal reads its access first after a sign-in. A language saved for the login's own member wins over a choice
    // left in the browser. With none saved, a choice made with the sign-in page's switcher becomes the member's own when
    // the login decides it (an adult, not a child's own login: the payer decides for children). Either way the browser's
    // choice is then cleared, so a later change by the member or staff applies.
    const memberId = scope.memberId;
    const settle = async () => {
      if (await preferSavedLanguage(ctx, { ownLanguage })) return;
      const chosen = signInChoice(ctx);
      if (!chosen || !memberId) return;
      const own = await portal.requireManaged(identity, memberId, 'language.self', context.gym.timezone);
      if (own.language === null && await members.adoptMemberLanguage({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } }, memberId, chosen)) forgetSwitcherChoice(ctx);
    };
    // The language is a convenience: a login that doesn't decide its own keeps nothing, and a failure leaves the cookie
    // for the next read and never refuses access.
    await settle().catch((error: unknown) => {
      if (!(error instanceof AppError && error.code === 'forbidden')) logWarn('portal.language_adopt_failed', { gymId: identity.gymId }, error);
    });
    // Whether the menu lists the Credentials page. Like the language, it never refuses access: a failed read leaves it out.
    const memberCredentials = await credentials.keptForMembers(identity).catch((error: unknown) => {
      logWarn('portal.credentials_fact_failed', { gymId: identity.gymId }, error);
      return false;
    });
    ctx.header('Cache-Control', 'no-store');
    ctx.header('Vary', 'Cookie');
    return ctx.json({ data: scope.role === 'payer' ? { role: 'payer' as const, memberId: scope.memberId ?? null, memberCredentials }
      : { role: 'member' as const, memberId: scope.memberId, memberCredentials } }, 200);
  })];
}
export const routes = [...createPortalAuthRoutes(), ...createPortalPwaRoutes()];
