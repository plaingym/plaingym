// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the default app-role pools for the production registrations; no raw queries.
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { portalContracts as contracts } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import { areaContributions } from '../../core/registry-areas.js';
import type { Principal } from '../../core/context.js';
import type { RouteRegistration } from '../../core/registry.js';
import { createLanguageMiddleware } from '../../core/language.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService } from '../members/members.js';
import { createPortalAuthorization, isPortalRoute } from './auth.permissions.js';
import { createPortalAuthRoutes } from './auth.routes.js';
import { createPortalHouseholdService } from './household.js';
import { createPortalHouseholdProfileRoutes } from './household.routes.js';
import { adultPrincipal, answerFor, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalFixture, portalTestHeaders, rememberPortalApp, send, type PortalFixture } from './household.fixture.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-04T16:00:00Z');
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(closeDatabase);
const staff = createMembersService({ scope: db.forGym, clock });
const households = () => createMemberHouseholdContext(db.forGym);

/** The portal's routes as the runtime mounts them, with the gym's switcher setting and the language middleware after the session. */
function app(f: PortalFixture, principal: Principal, options: { switcher?: boolean; production?: boolean } = {}) {
  const service = createPortalHouseholdService({ households: households(), householdScope: db.forHousehold, members: staff, clock });
  const routes: readonly RouteRegistration[] = options.production ? areaContributions.routes ?? []
    : [...createPortalHouseholdProfileRoutes(service), ...createPortalAuthRoutes(households(), staff, service)];
  const language = createLanguageMiddleware({ ownLanguage: async () => null });
  return rememberPortalApp(createApp({ clock, skipSetup: true, origin: 'http://localhost', contributions: { routes },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set(),
      language: 'en', ...(options.switcher === false ? { languageSwitcher: false } : {}) } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await language(c, next); },
    authorize: createPortalAuthorization(households()),
  }), principal);
}
const path = (memberId: string) => `/api/portal/members/${memberId}/language`;
const response = contracts.changeMemberLanguage.response;
const languageAudits = (gymId: string, memberId: string) => db.forGym(gymId, async tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'member.language_changed'), eq(auditEvents.targetId, memberId))).orderBy(asc(auditEvents.id)));
const language = async (gymId: string, memberId: string) => (await staff.getMember(gymId, memberId)).language;
const revision = async (f: PortalFixture, memberId: string) => (await staff.getMember(f.gymId, memberId)).revision;
/** Whether the answer expires the browser's `lang` cookie. */
const clearsCookie = (answer: Response) => (answer.headers.get('set-cookie') ?? '').split(/,(?=\s*\w+=)/).some(cookie => /^\s*lang=;/.test(cookie) && /Max-Age=0/i.test(cookie));

describe('a member\'s own language in the portal', () => {
  it('lets an adult who isn\'t the payer change only their own, audited, and clears the browser\'s switcher choice', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const saved = await send(adult, 'PUT', path(f.adult.id), { language: 'pt-BR', revision: f.adult.revision });
    expect(clearsCookie(saved)).toBe(true);
    const answer = response.parse(await answerFor(saved, f.household.id));
    expect(answer.data).toMatchObject({ id: f.adult.id, language: 'pt-BR', manageable: true, revision: f.adult.revision + 1 });
    // The same choice again writes nothing; null goes back to the gym's.
    const same = response.parse(await answerFor(await send(adult, 'PUT', path(f.adult.id), { language: 'pt-BR', revision: answer.data.revision }), f.household.id));
    expect(same.data.revision).toBe(answer.data.revision);
    const back = response.parse(await answerFor(await send(adult, 'PUT', path(f.adult.id), { language: null, revision: same.data.revision }), f.household.id));
    expect(back.data.language).toBeNull();
    expect((await languageAudits(f.gymId, f.adult.id)).map(row => [row.actorUserId, row.before, row.after])).toEqual([
      [f.adultUser.id, null, { changeSource: 'portal' }],
      [f.adultUser.id, null, { changeSource: 'portal' }]]);
    // Other household members stay out of the adult's reach.
    for (const person of [f.child, f.payer])
      expect((await send(adult, 'PUT', path(person.id), { language: 'pt-BR', revision: person.revision })).status, person.firstName).toBe(404);
    expect(await language(f.gymId, f.child.id)).toBeNull();
    expect(await language(f.gymId, f.payer.id)).toBeNull();
  });

  it('lets the payer change a child\'s language but not another adult\'s, and a child\'s own login none', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const child = await send(payer, 'PUT', path(f.child.id), { language: 'pt-BR', revision: f.child.revision });
    // A child's language is the child's, so the payer's own browser keeps its switcher choice.
    expect(clearsCookie(child)).toBe(false);
    expect(response.parse(await answerFor(child, f.household.id)).data.language).toBe('pt-BR');
    expect((await send(payer, 'PUT', path(f.adult.id), { language: 'pt-BR', revision: f.adult.revision })).status).toBe(403);
    expect(await language(f.gymId, f.adult.id)).toBeNull();
    const own = await send(payer, 'PUT', path(f.payer.id), { language: 'en', revision: f.payer.revision });
    expect(clearsCookie(own)).toBe(true);
    expect(response.parse(await answerFor(own, f.household.id)).data.language).toBe('en');
    const childUser = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: f.household.id, userId: childUser.id, memberId: f.child.id, scope: 'member' });
    const childLogin = app(f, { kind: 'member', userId: childUser.id, scope: { gymId: f.gymId, householdId: f.household.id, memberId: f.child.id, role: 'member' } });
    expect((await send(childLogin, 'PUT', path(f.child.id), { language: 'en', revision: await revision(f, f.child.id) })).status).toBe(403);
    expect(await language(f.gymId, f.child.id)).toBe('pt-BR');
  });

  it('answers not found for another household\'s member, another gym\'s and non-member sessions', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    expect((await send(app(f, otherPayerPrincipal(f)), 'PUT', path(f.child.id), { language: 'pt-BR', revision: f.child.revision })).status).toBe(404);
    expect((await send(app(f, otherPayerPrincipal(f)), 'PUT', path(f.adult.id), { language: 'pt-BR', revision: f.adult.revision })).status).toBe(404);
    expect((await send(app(f, payerPrincipal(f)), 'PUT', path(foreign.child.id), { language: 'pt-BR', revision: foreign.child.revision })).status).toBe(404);
    for (const principal of [payerPrincipal(foreign), ...outsidePrincipals(f)])
      expect((await send(app(f, principal), 'PUT', path(f.child.id), { language: 'pt-BR', revision: f.child.revision })).status).toBe(404);
    for (const [gymId, person] of [[f.gymId, f.child], [f.gymId, f.adult], [foreign.gymId, foreign.child]] as const) {
      expect(await language(gymId, person.id)).toBeNull();
      expect(await languageAudits(gymId, person.id)).toEqual([]);
    }
  });

  it('refuses a language that isn\'t shipped, a stale revision and any change while the gym has the switcher off', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), off = app(f, payerPrincipal(f), { switcher: false });
    expect((await send(payer, 'PUT', path(f.child.id), { language: 'xx-YY', revision: f.child.revision })).status).toBe(400);
    expect((await send(payer, 'PUT', path(f.child.id), { language: 'pt-BR', revision: f.child.revision + 5 })).status).toBe(409);
    expect((await send(off, 'PUT', path(f.child.id), { language: 'pt-BR', revision: f.child.revision })).status).toBe(403);
    expect(await language(f.gymId, f.child.id)).toBeNull();
    expect(await languageAudits(f.gymId, f.child.id)).toEqual([]);
  });

  it('shows a staff change in the member\'s portal profile, audited as staff', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    await staff.updateMember({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } }, f.adult.id, { language: 'pt-BR', revision: f.adult.revision });
    const read = contracts.profile.response.parse(await answerFor(await adult.request(`/api/portal/members/${f.adult.id}`), f.household.id));
    expect(read.data.language).toBe('pt-BR');
    expect((await languageAudits(f.gymId, f.adult.id)).map(row => row.after)).toEqual([{ changeSource: 'staff' }]);
  });

  it('reads the language a member\'s own lead chose, for each member the login sees and no other household\'s', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    await factory('leads', f.gymId, { memberId: f.child.id, language: 'pt-BR' });
    await factory('leads', f.gymId, { memberId: f.adult.id, language: 'en' });
    await factory('leads', foreign.gymId, { memberId: foreign.payer.id, language: 'pt-BR' });
    const profile = async (principal: Principal, memberId: string, householdId: string) =>
      contracts.profile.response.parse(await answerFor(await app(f, principal).request(`/api/portal/members/${memberId}`), householdId)).data;
    expect(await profile(payerPrincipal(f), f.child.id, f.household.id)).toMatchObject({ language: null, leadLanguage: 'pt-BR' });
    expect((await profile(payerPrincipal(f), f.payer.id, f.household.id)).leadLanguage).toBeNull();
    expect((await profile(adultPrincipal(f), f.adult.id, f.household.id)).leadLanguage).toBe('en');
    const list = contracts.members.response.parse(await answerFor(await app(f, payerPrincipal(f)).request('/api/portal/members?limit=100&offset=0'), f.household.id));
    expect(new Map(list.data.map(row => [row.id, row.leadLanguage]))).toEqual(new Map([[f.payer.id, null], [f.child.id, 'pt-BR'], [f.adult.id, 'en']]));
    // The other household's own member has no lead, and its login reaches none of this household's.
    expect((await profile(otherPayerPrincipal(f), f.outsider.id, f.otherHousehold.id)).leadLanguage).toBeNull();
    for (const [principal, memberId] of [[otherPayerPrincipal(f), f.child.id], [adultPrincipal(f), f.child.id], [payerPrincipal(f), f.outsider.id],
      [payerPrincipal(f), foreign.payer.id], [payerPrincipal(foreign), f.child.id]] as const) {
      const refused = await app(f, principal).request(`/api/portal/members/${memberId}`);
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toContain('pt-BR');
    }
    // A saved language is kept beside it: clearing the saved one goes back to the lead's. The change's answer has it too.
    const saved = response.parse(await answerFor(await send(app(f, payerPrincipal(f)), 'PUT', path(f.child.id), { language: 'en', revision: f.child.revision }), f.household.id));
    expect(saved.data).toMatchObject({ language: 'en', leadLanguage: 'pt-BR' });
  });

  it('serves the production registration as a portal route', async () => {
    const contract = contracts.changeMemberLanguage;
    const registration = areaContributions.routes?.find(route => route.id === `${contract.method.toUpperCase()} ${contract.path}`);
    expect(registration).toBeDefined();
    expect(isPortalRoute(registration!)).toBe(true);
    const f = await portalFixture(factory);
    const answer = response.parse(await answerFor(await send(app(f, adultPrincipal(f), { production: true }), 'PUT', path(f.adult.id),
      { language: 'pt-BR', revision: f.adult.revision }), f.household.id));
    expect(answer.data.language).toBe('pt-BR');
  });
});

describe('a visitor\'s language at sign-in', () => {
  const context = (server: ReturnType<typeof app>, cookie?: string, query = '') =>
    server.request('/api/portal/context' + query, { headers: cookie ? { cookie } : {} });
  /** What the browser holds after the sign-in page's switcher: the choice and the mark beside it. */
  const switched = (tag: string) => `lang=${tag}; lang_choice=${tag}`;

  it('clears the choice and the mark beside it when the member chooses the gym\'s default with none saved', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const chosen = await adult.request(path(f.adult.id), { method: 'PUT', body: JSON.stringify({ language: null, revision: f.adult.revision }),
      headers: { 'content-type': 'application/json', origin: 'http://localhost', ...portalTestHeaders(adult), cookie: switched('pt-BR') } });
    expect(chosen.status, await chosen.clone().text()).toBe(200);
    expect(chosen.headers.getSetCookie().filter(cookie => /Max-Age=0/i.test(cookie)).map(cookie => cookie.split('=')[0])).toEqual(['lang', 'lang_choice']);
    expect(await language(f.gymId, f.adult.id)).toBeNull();
  });

  it('saves the sign-in switcher\'s choice as the member\'s own when they have none, once, and clears the cookie', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const first = await context(adult, switched('pt-BR'));
    expect(first.status).toBe(200);
    expect(clearsCookie(first)).toBe(true);
    expect(await language(f.gymId, f.adult.id)).toBe('pt-BR');
    expect((await languageAudits(f.gymId, f.adult.id)).map(row => [row.actorUserId, row.after])).toEqual([[f.adultUser.id, { changeSource: 'sign_in' }]]);
    // A saved language wins over a later choice left in the browser: it stays saved, and the choice is cleared.
    const later = await context(adult, switched('en'));
    expect(clearsCookie(later)).toBe(true);
    expect(await language(f.gymId, f.adult.id)).toBe('pt-BR');
    expect(await languageAudits(f.gymId, f.adult.id)).toHaveLength(1);
  });

  it('saves nothing for a plain ?lang= visit, and keeps its cookie', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const visit = await context(adult, undefined, '?lang=pt-BR');
    expect(visit.headers.get('set-cookie')).toMatch(/^lang=pt-BR;/);
    for (const cookie of ['lang=pt-BR', 'lang=pt-BR; lang_choice=en']) {
      const read = await context(adult, cookie);
      expect(read.status).toBe(200);
      expect(clearsCookie(read), cookie).toBe(false);
    }
    expect(await language(f.gymId, f.adult.id)).toBeNull();
    expect(await languageAudits(f.gymId, f.adult.id)).toEqual([]);
  });

  it('clears another choice left in the browser at the first read, for a member with a saved language', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    await staff.updateMember({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } }, f.adult.id, { language: 'en', revision: f.adult.revision });
    expect(clearsCookie(await context(adult, 'lang=pt-BR'))).toBe(true);
    expect(await language(f.gymId, f.adult.id)).toBe('en');
    // The page asked for with ?lang= keeps it.
    expect(clearsCookie(await context(adult, 'lang=pt-BR', '?lang=pt-BR'))).toBe(false);
  });

  it('keeps nothing without a cookie, with one naming no shipped pack, or while the switcher is off', async () => {
    const f = await portalFixture(factory);
    expect((await context(app(f, adultPrincipal(f)))).status).toBe(200);
    expect((await context(app(f, adultPrincipal(f)), switched('xx'))).status).toBe(200);
    expect((await context(app(f, adultPrincipal(f), { switcher: false }), switched('pt-BR'))).status).toBe(200);
    expect(await language(f.gymId, f.adult.id)).toBeNull();
    expect(await languageAudits(f.gymId, f.adult.id)).toEqual([]);
  });

  it('saves only the signed-in login\'s own member', async () => {
    const f = await portalFixture(factory);
    expect((await context(app(f, payerPrincipal(f)), switched('pt-BR'))).status).toBe(200);
    expect(await language(f.gymId, f.payer.id)).toBe('pt-BR');
    for (const person of [f.child, f.adult, f.outsider]) expect(await language(f.gymId, person.id)).toBeNull();
  });

  it('keeps nothing for a child\'s own login: the payer decides a child\'s language', async () => {
    const f = await portalFixture(factory), childUser = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: f.household.id, userId: childUser.id, memberId: f.child.id, scope: 'member' });
    const childLogin = app(f, { kind: 'member', userId: childUser.id, scope: { gymId: f.gymId, householdId: f.household.id, memberId: f.child.id, role: 'member' } });
    const read = await context(childLogin, switched('pt-BR'));
    expect(read.status).toBe(200);
    expect(clearsCookie(read)).toBe(false);
    expect(await language(f.gymId, f.child.id)).toBeNull();
    expect(await languageAudits(f.gymId, f.child.id)).toEqual([]);
    // The language the payer saved for the child still wins over the child's browser.
    await staff.updateMember({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } }, f.child.id, { language: 'en', revision: f.child.revision });
    expect(clearsCookie(await context(childLogin, switched('pt-BR')))).toBe(true);
    expect(await language(f.gymId, f.child.id)).toBe('en');
  });
});
