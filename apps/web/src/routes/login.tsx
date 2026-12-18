// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createFileRoute, Link, Navigate, useNavigate } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Label } from '../components/ui/label.js';
import { Card } from '../components/ui/card.js';
import { Alert } from '../components/ui/alert.js';
import { LoadingState, ErrorState } from '../components/ui/states.js';
import { PageHeader } from '../components/ui/page.js';
import { TestInstallBanner } from '../components/test-install-banner.js';
import { ApiError } from '../lib/api.js';
import { t } from '../lib/i18n.js';
import { bootstrapKey, useBootstrap, useShellServices } from '../app/context.js';
import { clearStoredReturnTo, destinationOptions, pageLeftBy, readSavedReturnTo, rememberReturnTo, resolveDestination, returnToFor, safeReturnTo, type ReturnToReader, type SavedReturnTo } from '../app/return-to.js';
import { useDemoDiscoveryStatus, useDemoMode } from '../features/demo/notice.js';
import { DemoShowcaseSignIn, DemoSignInLink } from '../features/demo/sign-in-link.js';
import { openInAnsweredLanguage, VisitorLanguageChoice } from '../features/account/language.js';
/** Messages for the error codes a sign-in returns with: Google's, and those of an email sign-in link (Better Auth's magic-link
 * verify codes). Any other code gets the generic message. */
const returnedErrors: Record<string, string> = {
  account_not_linked: 'auth/google:notLinked', signup_disabled: 'auth/google:noAccount', access_denied: 'auth/google:cancelled',
  // A used, expired or unknown link, or one tried too often.
  INVALID_TOKEN: 'shell/shell:linkUsed', EXPIRED_TOKEN: 'shell/shell:linkUsed', ATTEMPTS_EXCEEDED: 'shell/shell:linkUsed',
  new_user_signup_disabled: 'shell/shell:linkNoAccount',
  failed_to_create_user: 'shell/shell:linkFailed', failed_to_create_session: 'shell/shell:linkFailed', user_not_found: 'shell/shell:linkFailed',
  // The server's own codes from its sign-in switch page's form (`switchLogin` in the server's auth service): a refused switch
  // leaves the link unused, and a switch over the address limit says to wait.
  switch_refused: 'shell/shell:switchRefused', rate_limited: 'shell/shell:rateLimited',
};
/** A signed-in browser gets no form, so a message that sends it to one (or to an invitation) reads its own text instead. */
const signedInErrors: Record<string, string> = {
  'shell/shell:linkUsed': 'shell/shell:linkUsedSignedIn', 'shell/shell:linkFailed': 'shell/shell:linkFailedSignedIn',
  'shell/shell:linkNoAccount': 'shell/shell:linkNoAccountSignedIn',
};
/**
 * Only the server's own email-unavailable answer (`emailUnavailableCode` in `apps/server/src/infra/auth/service.ts`)
 * to an email-link request blames the gym's email; any other 503 keeps the generic text.
 */
function loginError(error: unknown, mode: 'password' | 'magic' | undefined): string {
  if (!(error instanceof ApiError)) return 'shell/shell:failed';
  if (error.status === 429) return 'shell/shell:rateLimited';
  return error.status === 503 && error.code === 'EMAIL_UNAVAILABLE' && mode === 'magic' ? 'shell/shell:emailUnavailable' : 'shell/shell:failed';
}
function LoginPage() {
  const showcase = useDemoMode() === 'showcase';
  const discovery = useDemoDiscoveryStatus();
  const bootstrap = useBootstrap();
  const services = useShellServices();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sent, setSent] = useState(false);
  // The browser is on its way to Google: the request has resolved, but the page hasn't left yet.
  const [leaving, setLeaving] = useState(false);
  // Signed in, and on the way to a new page in the login's language.
  const [reopening, setReopening] = useState(false);
  // A failed Google or email link sign-in returns here with an error code; only known codes pick their message.
  const search = Route.useSearch() as { error?: unknown; returnTo?: unknown };
  const returned = search.error;
  const queryReturnTo = safeReturnTo(search.returnTo);
  // Own keys only: a code such as `constructor` names nothing here.
  const knownError = typeof returned === 'string' && Object.hasOwn(returnedErrors, returned) ? returnedErrors[returned] : undefined;
  const returnedError = typeof returned === 'string' && returned ? knownError ?? 'auth/google:failed' : null;
  const gymId = bootstrap.data?.gym.id;
  const loaded = Boolean(bootstrap.data);
  const signedIn = Boolean(bootstrap.data?.session);
  const remembered = useRef<SavedReturnTo | null>(null);
  if (!queryReturnTo && !remembered.current && gymId && (returnedError || signedIn)) remembered.current = readSavedReturnTo(gymId);
  // Who left the page the address names, kept here because signing in clears the tab's own record of it.
  const asked = useRef<SavedReturnTo | null>(null);
  if (queryReturnTo && gymId && asked.current?.to !== queryReturnTo) {
    const leftBy = pageLeftBy(gymId, queryReturnTo);
    asked.current = { to: queryReturnTo, ...(leftBy === undefined ? {} : { leftBy }) };
  }
  const saved = queryReturnTo ? asked.current : remembered.current;
  // A target saved for an email link counts only for a sign-in as that address, whichever way the next attempt is made,
  // and one a login's session ended on only for that login.
  const returnToAs = (reader: ReturnToReader | undefined) => returnToFor(saved, reader ?? '');
  const carrying = Boolean(queryReturnTo ?? remembered.current);
  useEffect(() => {
    if (!loaded) return;
    if (signedIn && !knownError) clearStoredReturnTo();
    else if (!signedIn && !carrying && returned === undefined) clearStoredReturnTo();
  }, [loaded, signedIn, knownError, carrying, returned]);
  const clearReturnedError = async () => {
    if (returned === undefined) return;
    await navigate({ to: '/login', replace: true,
      search: (previous: Record<string, unknown>) => { const rest = { ...previous }; delete rest.error; return rest; } });
  };
  const google = useMutation({
    mutationFn: async () => {
      if (!services.signInWithGoogle) throw new Error('Google sign-in is not available');
      const url = await services.signInWithGoogle();
      // Google names no address yet, so a target saved for one stays saved for it: the session Google starts must match.
      const target = returnToAs(undefined);
      if (target && gymId) rememberReturnTo(gymId, target, 'tab', Date.now(), saved?.leftBy);
      else if (!carrying) clearStoredReturnTo();
      await clearReturnedError();
      setLeaving(true);
      window.location.assign(url);
    },
  });
  // Do not time out a navigation: a slow load must not mint a second OAuth state.
  // If the visitor stops the load, they can reload; a page restored from the back-forward cache reloads (`reloadRestoredPage`).
  const googleBusy = google.isPending || leaving;
  const login = useMutation({
    mutationFn: async (mode: 'password' | 'magic') => {
      if (mode === 'magic') {
        await services.requestMagicLink(email);
        const target = returnToAs(email);
        if (target && gymId) rememberReturnTo(gymId, target, { email }, Date.now(), saved?.leftBy);
        else clearStoredReturnTo();
        return null;
      }
      await services.signInWithPassword(email, password);
      setPassword('');
      // Clear all gym/user data before another identity's session is loaded.
      await queryClient.cancelQueries();
      queryClient.clear();
      const state = await queryClient.fetchQuery({ queryKey: bootstrapKey, queryFn: ({ signal }) => services.loadBootstrap(signal) });
      const destination = state.session && resolveDestination(state.session, returnToAs(state.session));
      if (!destination) throw new Error('No account access');
      clearStoredReturnTo();
      if (!openInAnsweredLanguage(state.language, destination)) return destination;
      setReopening(true);
      return null;
    },
    onSuccess: (destination, mode) => {
      if (mode === 'magic') setSent(true);
      else if (destination) void navigate(destinationOptions(destination));
    },
    onError: () => setPassword(''),
  });
  if (bootstrap.isPending || reopening) return <main id="main-content" className="mx-auto w-full max-w-md p-4 sm:p-6"><LoadingState /></main>;
  if (!bootstrap.data) return <main id="main-content" className="mx-auto w-full max-w-md p-4 sm:p-6">
    <ErrorState message={t('shell/shell:loadFailed')} onRetry={() => void bootstrap.refetch()} /></main>;
  const destination = bootstrap.data.session && resolveDestination(bootstrap.data.session, returnToAs(bootstrap.data.session));
  // A signed-in browser sent back here with a known code sees it, with a link on to its own page; with none it goes on.
  if (destination && knownError) return <><TestInstallBanner shown={bootstrap.data.testInstall} />
  <main id="main-content" className="flex flex-1 items-start justify-center px-4 py-6 sm:items-center sm:p-6">
    <Card className="w-full min-w-0 max-w-md space-y-6 p-4 sm:p-6">
      <PageHeader title={t('shell/shell:title')} description={bootstrap.data.gym.name} />
      <Alert variant="error" focusOnReveal>{t(signedInErrors[knownError] ?? knownError)}</Alert>
      <Button asChild className="w-full"><Link {...destinationOptions(destination)}>{t('shell/shell:continueTo')}</Link></Button>
    </Card>
  </main></>;
  if (destination) return <Navigate {...destinationOptions(destination)} />;
  // Until demo discovery answers, a showcase can't be told from a gym, and a showcase must never show the gym's sign-in form.
  if (discovery === 'pending') return <main id="main-content" className="mx-auto w-full max-w-md p-4 sm:p-6"><LoadingState /></main>;
  const methods = bootstrap.data.login;
  const googleOn = Boolean(methods.google && services.signInWithGoogle);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (login.isPending || google.isPending) return;
    void clearReturnedError();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const mode = submitter instanceof HTMLButtonElement ? submitter.value : methods.password ? 'password' : 'magic';
    if (mode === 'password' && methods.password) login.mutate('password');
    if (mode === 'magic' && methods.magicLink) login.mutate('magic');
  };
  // The page sits in the root's column, so the test install row runs across the top as it does in the shells.
  return <><TestInstallBanner shown={bootstrap.data.testInstall} />
  <main id="main-content" className="flex flex-1 items-start justify-center px-4 py-6 sm:items-center sm:p-6">
    <Card className="w-full min-w-0 max-w-md space-y-6 p-4 sm:p-6">
      <PageHeader title={t('shell/shell:title')} description={bootstrap.data.gym.name} />
      {returnedError && !sent && <Alert variant="error" focusOnReveal>{t(returnedError)}</Alert>}
      {/* A failed discovery shows no sign-in methods: the demo shell above shows its error and Retry. */}
      {discovery === 'error' ? null : showcase ? <DemoShowcaseSignIn /> : <>
        {googleOn && !sent && <div className="space-y-4">
          <Button type="button" variant="outline" className="w-full" disabled={googleBusy || login.isPending} onClick={() => { google.mutate(); }}>
            {t(googleBusy ? 'auth/google:pending' : 'auth/google:signIn')}</Button>
          {google.isError && <Alert variant="error" focusOnReveal>{t('auth/google:startFailed')}</Alert>}
          {(methods.password || methods.magicLink) && <p className="text-center text-sm text-muted-foreground">{t('auth/google:or')}</p>}
        </div>}
        {sent ? <div className="space-y-4"><p role="status">{t('shell/shell:sent')}</p><DemoSignInLink email={email} />
          <Button variant="outline" className="w-full" onClick={() => { setSent(false); setEmail(''); login.reset(); }}>{t('shell/shell:sendAgain')}</Button></div>
        : methods.password || methods.magicLink ? <form onSubmit={submit} className="space-y-4" aria-busy={login.isPending || google.isPending}>
          <div className="space-y-2"><Label htmlFor="login-email">{t('shell/shell:email')}</Label>
            <Input id="login-email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required value={email} onChange={(e) => setEmail(e.target.value)} disabled={login.isPending || google.isPending} /></div>
          {methods.password && <div className="space-y-2"><Label htmlFor="login-password">{t('shell/shell:password')}</Label>
            <Input id="login-password" type="password" autoComplete="current-password" aria-describedby="password-help" value={password} onChange={(e) => setPassword(e.target.value)} disabled={login.isPending || google.isPending} />
            <p id="password-help" className="text-sm text-muted-foreground">{t('shell/shell:forgotPassword')}</p></div>}
          {login.isError && <Alert variant="error" focusOnReveal>{t(loginError(login.error, login.variables))}</Alert>}
          {methods.password && <Button type="submit" value="password" className="w-full" disabled={login.isPending || google.isPending || !password}>{t(login.isPending ? 'shell/shell:pending' : 'shell/shell:passwordSubmit')}</Button>}
          {methods.magicLink && <><p className="text-sm text-muted-foreground">{t('shell/shell:magicHint')}</p>
            <Button type="submit" value="magic" variant={methods.password ? 'outline' : 'default'} className="w-full" disabled={login.isPending || google.isPending}>{t('shell/shell:magicSubmit')}</Button></>}
        </form> : !googleOn && <Alert>{t('shell/shell:unavailable')}</Alert>}
      </>}
      {/* A visitor chooses the language here; a member who signs in with none saved keeps it as their own. */}
      <VisitorLanguageChoice signIn />
    </Card>
  </main></>;
}
export const Route = createFileRoute('/login')({ component: LoginPage });
