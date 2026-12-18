// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { displaySettings, forGym, householdUsers, members, staffProfiles } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { shellContracts, type ShellBootstrap } from '@plaingym/shared/contracts';
import { createOwnLanguageReader, preferSavedLanguage, type OwnLanguage } from '../../core/language.js';
import { route } from '../../core/registry.js';
import { authConfig } from '../../infra/auth/config.js';
import { requestSession } from '../../infra/auth/middleware.js';
import { createSettingsService } from '../settings/settings.js';
import { hasBrandTokens, type BrandScheme } from '@plaingym/shared/brand';
import { brandScheme } from '../../public/pages/theme.js';

type LoginMethods = (gymId: string) => ShellBootstrap['login'] | Promise<ShellBootstrap['login']>;
let configuredLogin: LoginMethods | undefined;
/** Runtime wiring supplies each gym's login methods; without it, the install's settings apply. */
export function configureLoginMethods(login: LoginMethods): void { configuredLogin = login; }
let configuredTestInstall = false;
/** Runtime wiring passes local test mode (`LOCAL_TEST_MODE`, read at start), so every shell shows the test install banner. */
export function configureTestInstall(testInstall: boolean): void { configuredTestInstall = testInstall; }
function installLogin(): ShellBootstrap['login'] {
  const config = authConfig();
  return { password: config.passwordEnabled, magicLink: config.smtpConfigured };
}

const appBrand = (version: number, scheme: BrandScheme | undefined) => ({ version, ...(scheme ? { scheme } : {}) });

export function createAuthBootstrapRoutes(options: {
  scope?: typeof forGym;
  settings?: Pick<ReturnType<typeof createSettingsService>, 'get'>;
  login?: LoginMethods;
  ownLanguage?: OwnLanguage;
  /** Whether this is a local test install; defaults to what the runtime configured. */
  testInstall?: boolean;
} = {}) {
  const scope = options.scope ?? forGym;
  const settings = options.settings ?? createSettingsService();
  const ownLanguage = options.ownLanguage ?? createOwnLanguageReader(scope);
  const contract = shellContracts.bootstrap;
  return [route({
    method: contract.method, path: contract.path, permission: contract.permission,
    responses: { 200: { description: 'Current gym and login', content: { 'application/json': { schema: contract.response } } } },
  }, async (context) => {
    const { gym, principal, language } = context.get('context');
    const details = await settings.get(gym.gymId);
    let session: ShellBootstrap['session'] = null, leaderboardEnabled: boolean | undefined, shown = language;
    if (principal.kind === 'staff' || principal.kind === 'member') {
      const principalGym = principal.kind === 'staff' ? principal.gymId : principal.scope.gymId;
      if (principalGym !== gym.gymId) throw new AppError('forbidden', 'Authentication gym mismatch');
      // The first read of a signed-in page, the admin's or the portal's: a language saved for the login wins over a
      // switcher choice left in the browser, such as the sign-in page's.
      shown = (await preferSavedLanguage(context, { ownLanguage }))?.language ?? language;
      // The auth service decides what the login may be called here: in `multi` mode its own name is another gym's to set.
      const requested = requestSession(context.req.raw);
      const loginName = requested?.userName;
      const loginEmail = requested?.userEmail;
      session = await scope(gym.gymId, async (tx) => {
        // One read answers "has a link" and names the linked member. An erased member's link stays a link but names no one.
        const links = await tx.select({ householdId: householdUsers.householdId, memberId: householdUsers.memberId, firstName: members.firstName, lastName: members.lastName })
          .from(householdUsers).leftJoin(members, and(eq(members.gymId, householdUsers.gymId), eq(members.id, householdUsers.memberId), isNull(members.anonymizedAt)))
          .where(eq(householdUsers.userId, principal.userId)).orderBy(asc(householdUsers.createdAt), asc(householdUsers.id));
        // This gym's own records come first, so a login in two gyms is known by each gym's name for it.
        const [profile] = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName }).from(staffProfiles).where(eq(staffProfiles.userId, principal.userId)).limit(1);
        // A payer link with no member (the payer is not a person on the roster), or one to an erased member, has no name
        // here and falls back to the login's own.
        const portal = principal.kind === 'member' ? principal.scope : undefined;
        const linked = profile ? undefined : links.find(link => link.firstName !== null
          && (!portal || link.householdId === portal.householdId) && (!portal?.memberId || link.memberId === portal.memberId));
        // Without a request session there is no login name either: the shell shows its generic label, never the user ID.
        const displayName = [profile?.name, linked && `${linked.firstName} ${linked.lastName}`, loginName].map(value => value?.trim()).find(Boolean) ?? null;
        // Whether the leaderboard is on is told only to a signed-in login, whose portal offers its hide switch.
        const [display] = await tx.select({ leaderboardEnabled: displaySettings.leaderboardEnabled }).from(displaySettings).limit(1);
        leaderboardEnabled = display?.leaderboardEnabled ?? false;
        return { userId: principal.userId, staffProfileId: profile?.id ?? null, displayName, ...(loginEmail ? { email: loginEmail } : {}), roles: principal.kind === 'staff' ? [...principal.roles] : [], member: links.length > 0 };
      });
    }
    const login = await (options.login ?? configuredLogin ?? installLogin)(gym.gymId);
    context.header('Cache-Control', 'no-store');
    context.header('Vary', 'Cookie');
    return context.json({ data: { gym: { id: gym.gymId, name: details.name, timezone: gym.timezone, currency: details.currency, enabledModules: [...gym.enabledModules].sort(),
      ...(details.address.country ? { country: details.address.country } : {}), ...(leaderboardEnabled === undefined ? {} : { leaderboardEnabled }),
      // The language of the page: the language middleware's answer for this request, or the saved one that replaced the
      // browser's choice above. Beside it the gym's own language (the kiosk's) and country.
      ...(gym.language ? { language: gym.language } : {}), ...(gym.region ? { region: gym.region } : {}),
      // Only a gym that turned the switcher off says so; absent reads as on.
      ...(gym.languageSwitcher === false ? { languageSwitcher: false } : {}),
      // Only a gym that chose brand tokens says so: the portal and kiosk then load them.
      ...(details.branding && hasBrandTokens(details.branding) ? { brand: appBrand(details.revision, brandScheme(details.branding, 'app')) } : {}) },
      ...(shown ? { language: shown } : {}), session, login,
      // Told to everyone, signed in or not: the kiosk has no session, and the setup wizard reads it too.
      ...((options.testInstall ?? configuredTestInstall) ? { testInstall: true } : {}) } }, 200);
  })];
}
