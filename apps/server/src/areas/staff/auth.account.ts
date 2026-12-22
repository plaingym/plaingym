// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { and, asc, eq } from 'drizzle-orm';
import { forGym, householdUsers, households, revisionGuard, assertRevised, staffProfiles, staffRoles, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, staffRoles as validRoles, type Translator } from '@plaingym/shared';
import { accountContracts, type AccountSummary } from '@plaingym/shared/contracts';
import type { Context } from 'hono';
import { jsx } from 'hono/jsx/jsx-runtime';
import { route } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { cspNonce } from '../../core/csp.js';
import { createContextTranslator, currentLanguage, forgetSwitcherChoice, withPrincipalLanguage } from '../../core/language.js';
import { buildLabel, buildLabelItem } from '../health/build-label.js';
import { restartWhileBusy } from '../members/erasure-locks.js';
import { refuseAddressOpeningNotes } from '../members/staff-notes.js';
import { requestSession } from '../../infra/auth/middleware.js';
import { createEmailChangeService, emailChangePagePath, type EmailChangeMail, type EmailChangeService } from '../../infra/auth/email-change.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { configureAccountLimitKeyFromEnv, passwordLogin, type AuthConfig } from '../../infra/auth/config.js';

export interface AccountRouteOptions {
  readonly service: EmailChangeService;
  /** Whether the gym can send email (its own SMTP or the install's): the change needs its link delivered. */
  smtpConfigured(gymId: string): Promise<boolean>;
  /** The gym's mail and canonical origin, as for signed links. */
  readonly mail: EmailChangeMail;
  readonly scope?: typeof forGym;
  /** Changes the login's own password; without it (or `config`) the change is unavailable. */
  readonly accounts?: AccountService;
  readonly config?: AuthConfig;
}
let configured: AccountRouteOptions | undefined;
/** Runtime wiring supplies delivery; without it the page still shows the account, and changing the email is unavailable. */
export function configureAccount(options: AccountRouteOptions): void { configured = options; }

/** The request's own login in this gym, from its verified session; never from request input. */
function login(context: Context<RequestEnvironment>) {
  const { principal, gym } = context.get('context');
  if (principal.kind === 'staff' || principal.kind === 'member') {
    if ((principal.kind === 'staff' ? principal.gymId : principal.scope.gymId) !== gym.gymId) throw new AppError('forbidden', 'Authentication gym mismatch');
    return principal.userId;
  }
  throw new AppError('unauthenticated', 'Sign in to see your account');
}
/** The login's staff roles in this gym, read inside the gym's transaction. */
const ownRoles = async (tx: Transaction, userId: string) =>
  (await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, userId))).flatMap(({ role }) => validRoles.filter(value => value === role));
const t = createContextTranslator();
/**
 * The page the emailed link opens. The token stays in the fragment and is posted as JSON; the markup never contains it.
 * The fragment never reaches the server with the page's own request, so the script posts the token back to the page,
 * which answers in the language of the account the link names, and takes that answer's text unless Confirm was pressed
 * first or either page lacks its `main` or `footer`. The script is a fixed string: `'not_sent'` is `notSentReason` written out, which the page test holds them to,
 * and `'opens_own_notes'` the reason of `refuseAddressOpeningNotes`, which its route tests hold.
 */
export function emailChangePage(text: Translator, nonce: string) {
  const script = `const token=location.hash.slice(1);history.replaceState(null,'',location.pathname);const show=(id)=>{document.getElementById(id).hidden=false;};const send=(path)=>fetch(path,{method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});let pressed=false;const bind=()=>{const button=document.getElementById('confirm');button.addEventListener('click',async()=>{pressed=true;button.disabled=true;for(const id of ['error','notSent','expired','other','ownNotes','taken'])document.getElementById(id).hidden=true;try{const response=await send('/api/account/email/confirm');if(response.ok){const body=await response.json();button.hidden=true;if(body.data.status==='sent'){show('sent');return;}document.getElementById('address').textContent=body.data.email;show('success');return;}const reason=response.status===403||response.status===503?await response.json().then((body)=>body?.error?.details?.reason,()=>undefined):undefined;const says=(name)=>Array.isArray(reason)&&reason.includes(name);show(response.status===404?'expired':response.status===403?says('opens_own_notes')?'ownNotes':'other':response.status===409?'taken':says('not_sent')?'notSent':'error');}catch{show('error');}finally{button.disabled=false;}});};bind();const follow=async()=>{const response=await send(location.pathname);if(!response.ok)return;const page=new DOMParser().parseFromString(await response.text(),'text/html');if(pressed||page.documentElement.lang===document.documentElement.lang)return;const parts=['main','footer'].map((tag)=>[document.querySelector(tag),page.querySelector(tag)]);if(parts.some(([from,to])=>!from||!to))return;for(const [from,to] of parts)from.replaceWith(to);document.documentElement.lang=page.documentElement.lang;document.title=page.title;bind();};if(token)follow().catch(()=>undefined);`;
  return jsx('html', { lang: currentLanguage(), class: 'theme-system', children: [
    jsx('head', { children: [jsx('meta', { charset: 'utf-8' }), jsx('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }), jsx('meta', { name: 'color-scheme', content: 'light dark' }), jsx('meta', { name: 'referrer', content: 'no-referrer' }), jsx('title', { children: text('auth/account:confirmTitle') })] }),
    jsx('body', { children: [jsx('main', { children: [
      jsx('h1', { children: text('auth/account:confirmTitle') }), jsx('p', { children: text('auth/account:confirmDescription') }),
      jsx('button', { id: 'confirm', type: 'button', children: text('auth/account:confirmButton') }),
      jsx('p', { id: 'expired', role: 'alert', hidden: true, children: text('auth/account:confirmExpired') }),
      jsx('p', { id: 'other', role: 'alert', hidden: true, children: text('auth/account:confirmOtherLogin') }),
      jsx('p', { id: 'ownNotes', role: 'alert', hidden: true, children: text('auth/account:opensOwnNotes') }),
      jsx('p', { id: 'taken', role: 'alert', hidden: true, children: text('auth/account:confirmTaken') }),
      jsx('p', { id: 'error', role: 'alert', hidden: true, children: text('auth/account:confirmError') }),
      jsx('p', { id: 'notSent', role: 'alert', hidden: true, children: text('auth/account:confirmNotSent') }),
      jsx('p', { id: 'sent', role: 'status', hidden: true, children: text('auth/account:confirmSent') }),
      jsx('div', { id: 'success', role: 'status', hidden: true, children: [
        jsx('p', { children: [text('auth/account:confirmDone'), ' ', jsx('strong', { id: 'address' })] }),
        jsx('p', { children: [text('auth/account:confirmSessions'), ' ', jsx('a', { href: '/login', children: text('auth/account:signIn') })] }),
      ] }),
      jsx('noscript', { children: text('auth/account:javascriptRequired') }),
    ] }), jsx('footer', { children: [jsx('a', { href: '/source', children: text('auth/account:source') }), ' ', buildLabelItem('', buildLabel(undefined, undefined, text), { visibleName: true })] }),
    jsx('script', { nonce, dangerouslySetInnerHTML: { __html: script } })] }),
  ] });
}

export function createAccountRoutes(options?: AccountRouteOptions) {
  const dependencies = () => options ?? configured;
  const scope = () => dependencies()?.scope ?? forGym;
  let fallback: EmailChangeService | undefined;
  // Unwired, the account still shows; the install's tenancy decides whether a change could apply (demo mode is `multi`).
  // It also sets the sign-in limit key from `AUTH_SECRET`, which a process that never ran `authConfig` lacks.
  const unwired = () => {
    configureAccountLimitKeyFromEnv();
    return createEmailChangeService({ config: { tenancy: process.env.TENANCY === 'multi' ? 'multi' : 'single' } });
  };
  const service = () => dependencies()?.service ?? (fallback ??= unwired());
  /** Whether password sign-in is on for the gym, as the password change tests it: then a login with a password proves an email change with it. */
  const passwordOn = async (gymId: string) => {
    const deps = dependencies();
    return Boolean(deps?.config && deps.config.tenancy === 'single' && passwordLogin(deps.config, await deps.smtpConfigured(gymId)));
  };
  /** The login of the request's session, or null without one. */
  const sessionLogin = (context: Context<RequestEnvironment>) => {
    const { kind } = context.get('context').principal;
    return kind === 'staff' || kind === 'member' ? login(context) : null;
  };
  const showEmailChangePage = (context: Context<RequestEnvironment>) => {
    context.header('Cache-Control', 'no-store'); context.header('Referrer-Policy', 'no-referrer');
    return context.html(emailChangePage(t, cspNonce(context)).toString(), 200);
  };
  const { get, requestEmailChange, confirmEmailChange, changePassword, changeLanguage } = accountContracts;
  return [route({
    method: get.method, path: get.path, permission: get.permission, description: get.description,
    responses: { 200: { description: 'The signed-in login\'s account', content: { 'application/json': { schema: get.response } } } },
  }, async (context) => {
    const userId = login(context), { gym, clock } = context.get('context');
    context.header('Cache-Control', 'no-store');
    const own = await service().summary(gym.gymId, userId, clock);
    // This gym's own records of the login: its roles and household links here, never another gym's.
    const access = await scope()(gym.gymId, async (tx) => {
      const roles = await ownRoles(tx, userId);
      // A staff user's own language for the admin lives on their staff profile; a login without roles here has none to set.
      const [profile] = roles.length ? await tx.select({ language: staffProfiles.language }).from(staffProfiles).where(eq(staffProfiles.userId, userId)).limit(1) : [];
      return { roles,
        households: (await tx.select({ name: households.name, scope: householdUsers.scope }).from(householdUsers)
          .innerJoin(households, eq(households.id, householdUsers.householdId)).where(eq(householdUsers.userId, userId))
          .orderBy(asc(households.name), asc(households.id))).map(row => ({ name: row.name, scope: row.scope === 'member' ? 'member' as const : 'payer' as const })),
        ...(roles.length ? { language: profile?.language ?? null } : {}) };
    });
    const deps = dependencies();
    const emailChange: AccountSummary['emailChange'] = service().tenancy !== 'single' ? 'several_gyms'
      : deps && await deps.smtpConfigured(gym.gymId) ? 'available' : 'no_email';
    const emailChangeProof: AccountSummary['emailChangeProof'] = own.password && await passwordOn(gym.gymId) ? 'password' : 'current_address';
    return context.json({ data: { ...own, ...access, emailChange, emailChangeProof } }, 200);
  }), route({
    method: requestEmailChange.method, path: requestEmailChange.path, permission: requestEmailChange.permission, description: requestEmailChange.description,
    request: { body: { required: true, content: { 'application/json': { schema: requestEmailChange.body } } } },
    responses: { 200: { description: 'Change started: a link was sent to the new address (password proof) or to the current address (`awaiting`)', content: { 'application/json': { schema: requestEmailChange.response } } } },
  }, async (context) => {
    const userId = login(context), { gym, clock } = context.get('context');
    context.header('Cache-Control', 'no-store');
    const deps = dependencies();
    if (!deps || !await deps.smtpConfigured(gym.gymId)) throw new AppError('unavailable', 'This gym can\'t send email');
    const { newEmail, currentPassword } = context.req.valid('json');
    const sent = await deps.service.request({ gymId: gym.gymId, userId, sessionId: requestSession(context.req.raw)?.sessionId ?? null,
      newEmail, currentPassword, passwordLogin: await passwordOn(gym.gymId), clock, mail: deps.mail, rule: refuseAddressOpeningNotes });
    return context.json({ data: { email: sent.email, expiresAt: sent.expiresAt, awaiting: sent.awaiting } }, 200);
  }), route({
    method: confirmEmailChange.method, path: confirmEmailChange.path, permission: confirmEmailChange.permission, description: confirmEmailChange.description,
    request: { body: { required: true, content: { 'application/json': { schema: confirmEmailChange.body } } } },
    responses: { 200: { description: 'Link opened: the change applied (`changed`), or the new address was sent its link (`sent`)', content: { 'application/json': { schema: confirmEmailChange.response } } } },
  }, async (context) => {
    const { gym, clock } = context.get('context');
    context.header('Cache-Control', 'no-store');
    const sessionUserId = sessionLogin(context);
    const deps = dependencies();
    // The rule takes its turn with a member being added to the login's household; a confirmation that finds the household busy
    // has used nothing up, so it starts over. Asking for a change takes no turn: it moves no address.
    const opened = await restartWhileBusy(scope(), gym.gymId, () => service().confirm({ gymId: gym.gymId, token: context.req.valid('json').token, sessionUserId, clock,
      rule: (tx, change) => refuseAddressOpeningNotes(tx, change, { lock: true }), ...deps ? { mail: deps.mail } : {} }),
    () => new AppError('unavailable', 'The household is in use right now. Nothing was changed; try again.'));
    return context.json({ data: { email: opened.to, status: opened.status } }, 200);
  }), route({
    method: changePassword.method, path: changePassword.path, permission: changePassword.permission, description: changePassword.description,
    request: { body: { required: true, content: { 'application/json': { schema: changePassword.body } } } },
    responses: { 200: { description: 'Password changed', content: { 'application/json': { schema: changePassword.response } } } },
  }, async (context) => {
    const userId = login(context), { gym, clock } = context.get('context');
    context.header('Cache-Control', 'no-store');
    const deps = dependencies();
    if (!deps?.accounts || !deps.config) throw new AppError('unavailable', 'Password change is not configured');
    if (deps.config.tenancy !== 'single' || !passwordLogin(deps.config, await deps.smtpConfigured(gym.gymId)))
      throw new AppError('forbidden', 'Password login is off for this gym');
    const { currentPassword, newPassword } = context.req.valid('json');
    await deps.accounts.changeOwnPassword({ gymId: gym.gymId, userId, currentPassword, newPassword,
      keepSessionId: requestSession(context.req.raw)?.sessionId ?? null, clock });
    return context.json({ data: null }, 200);
  }), route({
    method: changeLanguage.method, path: changeLanguage.path, permission: changeLanguage.permission, description: changeLanguage.description,
    request: { body: { required: true, content: { 'application/json': { schema: changeLanguage.body } } } },
    responses: { 200: { description: 'The staff user\'s own language', content: { 'application/json': { schema: changeLanguage.response } } } },
  }, async (context) => {
    const userId = login(context), { gym, clock } = context.get('context');
    context.header('Cache-Control', 'no-store');
    const { language } = context.req.valid('json');
    // A staff user without a profile gets one, named as the shell names the login, so the admin shows the same name.
    const name = requestSession(context.req.raw)?.userName?.trim() || undefined;
    const fallbackName = async () => name ?? (await service().summary(gym.gymId, userId, clock)).email;
    const audit = (tx: Transaction, action: string, targetId: string, before?: Record<string, string>, after?: Record<string, string>) =>
      writeAudit(tx, { gymId: gym.gymId, actorKind: 'user', actorUserId: userId, action, targetType: 'staff_profile', targetId, occurredAt: clock.now(),
        ...(before ? { before } : {}), ...(after ? { after } : {}) });
    const found = await scope()(gym.gymId, async (tx) => {
      if (!(await ownRoles(tx, userId)).length) throw new AppError('forbidden', 'Members choose their language in the portal');
      const [profile] = await tx.select({ id: staffProfiles.id, language: staffProfiles.language, revision: staffProfiles.revision })
        .from(staffProfiles).where(eq(staffProfiles.userId, userId)).for('update');
      if (!profile) return false;
      if (profile.language === language) return true;
      // The profile's revision moves as for any profile edit, so an editor holding the old one gets a conflict.
      const guard = revisionGuard(staffProfiles.revision, profile.revision);
      assertRevised(await tx.update(staffProfiles).set({ language, revision: guard.next })
        .where(and(eq(staffProfiles.id, profile.id), guard.matches)).returning({ id: staffProfiles.id }));
      await audit(tx, 'staff.language_changed', profile.id, { language: profile.language ?? 'gym' }, { language: language ?? 'gym' });
      return true;
    });
    if (!found) {
      const displayName = await fallbackName();
      await scope()(gym.gymId, async (tx) => {
        if (!(await ownRoles(tx, userId)).length) throw new AppError('forbidden', 'Members choose their language in the portal');
        const [row] = await tx.insert(staffProfiles).values({ gymId: gym.gymId, userId, displayName, language, createdAt: clock.now() })
          .onConflictDoNothing().returning({ id: staffProfiles.id });
        if (!row) throw new AppError('conflict', 'The profile changed while saving; try again');
        await audit(tx, 'staff.profile_created', row.id);
        // Like an edit, following the gym's on a new profile is no change of language.
        if (language !== null) await audit(tx, 'staff.language_changed', row.id, { language: 'gym' }, { language });
      });
    }
    // The saved language, or the gym's for null, applies from the next page; the switcher's earlier choice in this browser,
    // such as the sign-in page's, would override it.
    forgetSwitcherChoice(context);
    return context.json({ data: { language } }, 200);
  }),
  // The page the emailed link opens is server-rendered HTML, outside the JSON contracts, like the staff invitation page.
  route({ method: 'get', path: emailChangePagePath, permission: { kind: 'public' },
    responses: { 200: { description: 'Confirm a sign-in email change', content: { 'text/html': { schema: z.string() } } } } }, showEmailChangePage),
  // The same page for the link its script posts: in the language of the account the link names, under the switcher's
  // rules as on other pages a link opens. A link that names none is answered as the page itself is. Changes nothing.
  route({ method: 'post', path: emailChangePagePath, permission: { kind: 'public' },
    request: { body: { required: true, content: { 'application/json': { schema: confirmEmailChange.body } } } },
    responses: { 200: { description: 'The confirmation page in the language of the account the link names', content: { 'text/html': { schema: z.string() } } } },
  }, async (context) => {
    const { gym, clock } = context.get('context');
    const locale = await service().linkLocale({ gymId: gym.gymId, token: context.req.valid('json').token, sessionUserId: sessionLogin(context), clock });
    return locale ? withPrincipalLanguage(context, async () => showEmailChangePage(context), { ownLanguage: async () => locale.language })
      : showEmailChangePage(context);
  })];
}
