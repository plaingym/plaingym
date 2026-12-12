// SPDX-License-Identifier: AGPL-3.0-only
import { instantLabel } from '../../lib/instant.js';
import { parseResponse } from '../../lib/response.js';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { demoEntryResponse, demoMenuResponse, demoHandoffResponse, type DemoLoginTarget, type DemoRole } from '@plaingym/shared/contracts';
import { CopyPrompt, CreateCopyButton, inPageLanguage, rememberDemoRole } from './copy.js';
import { SwitchGymType, useFlavourLink } from './flavours.js';
import { VisitorLanguageChoice } from '../account/language.js';
import { useBootstrap } from '../../app/context.js';
import { Button } from '../../components/ui/button.js';
import { Alert } from '../../components/ui/alert.js';
import { Dialog } from '../../components/ui/dialog.js';
import { LoadingState } from '../../components/ui/states.js';
import { saveToken } from '../kiosk/api.js';
import { ApiError, createJsonTransport } from '../../lib/api.js';
import { displayLocale, t } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
const request = createJsonTransport();
type DemoDiscovery = ReturnType<typeof demoEntryResponse.parse>['data'];
const DemoContext = createContext<DemoDiscovery | undefined>(undefined);
export const useDemoMode = () => useContext(DemoContext)?.mode;
const sandboxExpiry = (demo: DemoDiscovery | undefined) => demo?.mode === 'sandbox' ? demo.expiresAt : undefined;
export const useDemoExpiry = () => sandboxExpiry(useContext(DemoContext));
/** Whether this sandbox takes test-card joins (the shared Stripe test account is configured). */
export const useDemoJoin = () => { const discovery = useContext(DemoContext); return (discovery?.mode === 'sandbox' || discovery?.mode === 'showcase') && discovery.join; };
export const useDemoSandbox = () => { const mode = useDemoMode(); return mode === 'sandbox' || mode === 'showcase'; };
/** Whether demo discovery has settled: `pending` until `/api/demo` first answers; `error` while it has failed or the sandbox
 * has expired, so no mode is usable (the shell shows the error and its Retry); `ready` once `useDemoMode()` holds the answer.
 * Outside the shell nothing is discovered, so it reads `ready`. */
export type DemoDiscoveryStatus = 'pending' | 'error' | 'ready';
const DiscoveryStatusContext = createContext<DemoDiscoveryStatus>('ready');
export const useDemoDiscoveryStatus = () => useContext(DiscoveryStatusContext);

const DemoErrorPlacement = createContext<{
  menuOpen: boolean;
  setMenuOpen(open: boolean): void;
  cards: number;
  addCard(): () => void;
  /** Shell headers on the page holding the demo controls (`DemoHeaderControl`). */
  hosts: number;
  addHost(): () => void;
}>({ menuOpen: false, setMenuOpen: () => {}, cards: 0, addCard: () => () => {}, hosts: 0, addHost: () => () => {} });

/** Register the page's sign-in error card and let the menu show the error while it is open. */
export function useDemoErrorCard(): boolean {
  const { menuOpen, addCard } = useContext(DemoErrorPlacement);
  useEffect(() => addCard(), [addCard]);
  return !menuOpen;
}

export function DemoShell({ children }: { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [cards, setCards] = useState(0);
  const addCard = useCallback(() => {
    setCards(count => count + 1);
    return () => setCards(count => count - 1);
  }, []);
  const [hosts, setHosts] = useState(0);
  const addHost = useCallback(() => {
    setHosts(count => count + 1);
    return () => setHosts(count => count - 1);
  }, []);
  // Capture before a child route's login guard can redirect and discard the fragment.
  const [kioskToken, setKioskToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('kioskToken'));
  const [tokenSaveFailed, setTokenSaveFailed] = useState(false);
  const [tokenSaveAttempt, setTokenSaveAttempt] = useState(0);
  const [copyToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('copyToken'));
  const handoff = useRef<Promise<ReturnType<typeof demoHandoffResponse.parse>> | null>(null);
  const [handoffError, setHandoffError] = useState(false);
  const [handoffSaveFailed, setHandoffSaveFailed] = useState(false);
  const [handoffSaveAttempt, setHandoffSaveAttempt] = useState(0);
  useEffect(() => {
    if (!copyToken) return;
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    handoff.current ??= request('/api/demo/handoff', { token: copyToken }).then(value => parseResponse(demoHandoffResponse, value));
    let active = true;
    void handoff.current.then(({ data }) => {
      if (!active) return;
      if (!saveToken(data.kioskToken)) { setHandoffSaveFailed(true); setHandoffError(true); return; }
      setHandoffSaveFailed(false); setHandoffError(false);
      window.location.assign(data.redirect);
    }).catch(() => { if (active) setHandoffError(true); });
    return () => { active = false; };
  }, [copyToken, handoffSaveAttempt]);
  const discovery = useQuery({
    queryKey: ['demo', 'discovery', window.location.origin],
    // Let an in-flight discovery finish across a StrictMode/root remount, so it
    // can be shared by the next observer rather than cancelled and requested twice.
    queryFn: async () => parseResponse(demoEntryResponse, await request('/api/demo')),
    staleTime: Infinity, gcTime: Infinity, retry: false,
    refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    refetchInterval: 300_000,
  });
  const mode = discovery.data?.data;
  const expires = sandboxExpiry(mode);
  const [expiredAt, setExpiredAt] = useState<string>();
  const login = useLoginState();
  const { refetch } = discovery;
  useEffect(() => {
    if (!expires) return;
    let checked = false;
    const checkExpiry = () => {
      if (checked || Date.parse(expires) > Date.now()) return;
      checked = true;
      setExpiredAt(expires);
      void refetch();
    };
    const timer = window.setTimeout(checkExpiry, Math.max(0, Date.parse(expires) - Date.now()));
    // Background tabs can throttle timers; recheck expiry when they return.
    window.addEventListener('focus', checkExpiry);
    window.addEventListener('online', checkExpiry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', checkExpiry);
      window.removeEventListener('online', checkExpiry);
    };
  }, [expires, refetch]);
  const expired = expires !== undefined && (expiredAt === expires || Date.parse(expires) <= Date.now());
  const activeSandbox = (mode?.mode === 'sandbox' || mode?.mode === 'showcase') && !discovery.isError && !expired;
  useEffect(() => {
    if (!activeSandbox || !kioskToken) return;
    if (!saveToken(kioskToken)) { setTokenSaveFailed(true); return; }
    setTokenSaveFailed(false);
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    if (fragment.has('kioskToken')) {
      fragment.delete('kioskToken');
      const remaining = fragment.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + (remaining ? '#' + remaining : ''));
    }
    setKioskToken(null);
  }, [activeSandbox, kioskToken, tokenSaveAttempt]);
  const status: DemoDiscoveryStatus = discovery.isError || expired ? 'error' : discovery.isPending ? 'pending' : 'ready';
  return <DemoErrorPlacement.Provider value={{ menuOpen, setMenuOpen, cards, addCard, hosts, addHost }}>
    <DemoContext.Provider value={status === 'error' ? undefined : mode}><DiscoveryStatusContext.Provider value={status}><LoginContext.Provider value={login}>
    {tokenSaveFailed && <div data-menu-covers className="space-y-3 p-4"><Alert key={tokenSaveAttempt} variant="error" focusOnReveal role="alert">{t('kiosk/kiosk:retrySaveError')}</Alert>
      <Button type="button" onClick={() => setTokenSaveAttempt(value => value + 1)}>{t('shell/shell:retry')}</Button></div>}
    {(discovery.isError || expired) && <div data-menu-covers className="p-4" role="alert">
      <p>{t('demo/demo:error')}</p><Button type="button" onClick={() => { void refetch(); }}>{t('shell/shell:retry')}</Button>
    </div>}
    {copyToken ? handoffError ? <div className="space-y-3 p-4"><Alert key={handoffSaveAttempt} variant="error" focusOnReveal={handoffSaveFailed}>{t(handoffSaveFailed ? 'kiosk/kiosk:retrySaveError' : 'demo/demo:handoffError')}</Alert>
      {handoffSaveFailed && <Button type="button" onClick={() => setHandoffSaveAttempt(value => value + 1)}>{t('shell/shell:retry')}</Button>}</div> : <LoadingState />
      : <><CopyPrompt showcase={mode?.mode === 'showcase'} /><div data-menu-covers><DemoNotice /><DemoEntry /></div>
        {kioskToken && (discovery.isPending || activeSandbox) ? (tokenSaveFailed ? null : <LoadingState />) : children}</>}
    </LoginContext.Provider></DiscoveryStatusContext.Provider></DemoContext.Provider>
  </DemoErrorPlacement.Provider>;
}
export function DemoEntry() {
  return useContext(DemoContext)?.mode === 'entry' ? <aside aria-label={t('demo/demo:entryTitle')} className="border-b border-border bg-secondary p-4 sm:p-6">
    <div className="mx-auto flex max-w-4xl flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1"><p className="font-semibold">{t('demo/demo:entryTitle')}</p><p>{t('demo/demo:entryHelp')}</p></div><TryDemoButton />
    </div></aside> : null;
}
/** The sample household to search for at the kiosk. The kiosk shows it only on its Name and PIN search, and only in a sandbox. */
export function DemoKioskHint() {
  return useDemoSandbox() ? <div className="rounded-xl border border-border bg-secondary p-3 text-sm">
    <p className="font-semibold">{t('demo/demo:kioskTitle')}</p><p>{t('demo/demo:kioskHint')}</p>
  </div> : null;
}
/** Whom a sign-in control signs in as: a seeded role, or a member who joined in this sandbox (by the ID the demo menu lists). */
export type DemoSignInAs = DemoRole | { member: string };
interface DemoLogin {
  login(target: DemoSignInAs, destination?: `/admin/${string}`): Promise<void>;
  readonly pending: boolean; readonly error: boolean;
}
const LoginContext = createContext<DemoLogin | undefined>(undefined);
/** One-click sign-in as a sandbox identity. The shell shares one state, so every sign-in control waits for the same request. */
export function useDemoLogin(): DemoLogin {
  const local = useLoginState();
  return useContext(LoginContext) ?? local;
}
/** The page leaves for the login's home (or a page within the admin) on success. */
function useLoginState(): DemoLogin {
  const [error, setError] = useState(false), [pending, setPending] = useState(false);
  async function login(target: DemoSignInAs, destination?: `/admin/${string}`) {
    if (pending) return;
    setPending(true); setError(false);
    try {
      const body: DemoLoginTarget = typeof target === 'string' ? { role: target } : target;
      const result = await request<{ data: { redirect: '/admin' | '/portal' } }>('/api/demo/login', body);
      if (typeof target === 'string') rememberDemoRole(target);
      window.location.assign(destination && result.data.redirect === '/admin' ? destination : result.data.redirect);
    }
    catch { setError(true); setPending(false); }
  }
  return { login, pending, error };
}
/** The sandbox's joined members and whether its website is on. Fetched only where they are shown: the open menu and the start page. */
export function useDemoMenu(enabled = true) {
  const sandbox = useDemoSandbox();
  return useQuery({ queryKey: ['demo', 'menu'], enabled: sandbox && enabled, retry: false,
    queryFn: async ({ signal }) => parseResponse(demoMenuResponse, await request('/api/demo/menu', undefined, signal)).data });
}
/** The demo's one navigation style, in the menu and on the start page alike: a full-width link with a forward arrow. */
export function DemoMenuLink({ href, children, current = false }: { href: string; children: ReactNode; current?: boolean }) {
  return <DemoMenuControl href={href} current={current}>{children}</DemoMenuControl>;
}
type DemoMenuControlProps = { children: ReactNode; current: boolean } &
  ({ href: string } | { onClick: () => void; disabled: boolean });
function DemoMenuControl({ children, current, ...action }: DemoMenuControlProps) {
  const props = {
    'aria-current': current ? 'page' as const : undefined,
    className: cn('flex min-h-11 w-full items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2 text-left text-sm font-medium',
      'hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', current && 'bg-muted'),
  };
  const label = <><span className="min-w-0">{children}</span><span aria-hidden="true">→</span></>;
  return 'href' in action ? <a {...props} href={action.href}>{label}</a> : <Button {...props} {...action} variant="outline">{label}</Button>;
}
const roles = ['owner', 'coach', 'student'] as const;
/** The seeded roles and joined members as sign-in buttons, one style wherever they appear. */
export function DemoSignInButtons({ members = [], className }: { members?: readonly { id: string; name: string }[]; className?: string }) {
  const { login, pending } = useDemoLogin();
  return <div className={cn('grid gap-2', className)}>
    {roles.map((role) => <Button key={role} type="button" variant="outline" className="w-full justify-start" disabled={pending}
      aria-label={t(`demo/demo:${role}`)} onClick={() => { void login(role); }}>{t(`demo/demo:${role}Label`)}</Button>)}
    {members.map((member) => <Button key={member.id} type="button" variant="outline" className="w-full justify-start" disabled={pending}
      aria-label={t('demo/demo:member', { name: member.name })} onClick={() => { void login({ member: member.id }); }}>
      <span className="min-w-0 truncate">{member.name}</span></Button>)}
  </div>;
}
const shortTime = (iso: string) => new Date(iso).toLocaleString(displayLocale(), { weekday: 'short', hour: 'numeric', minute: '2-digit' });
/** Which sandbox this is and, for a private copy, when it expires. */
function SandboxSummary({ showcase, expires }: { showcase: boolean; expires: string }) {
  return <><span className="font-semibold">{t(showcase ? 'demo/demo:sharedTitle' : 'demo/demo:sandbox')}</span>
    {!showcase && <>{' · '}<span className="text-muted-foreground">{t('demo/demo:barExpires', { time: shortTime(expires) })}</span></>}</>;
}
/** A sandbox's demo controls inside a shell's header, so they cover nothing of its pages: the Demo menu button (short on a
 * phone) and, on a wide screen, the sandbox and its expiry. While one is on the page, `DemoNotice` floats none of its
 * own. `onOpen` lets the shell close its phone menu first, which would otherwise hold the demo menu inert. */
export function DemoHeaderControl({ onOpen }: { onOpen?: () => void }) {
  const mode = useContext(DemoContext), expires = mode?.mode === 'sandbox' || mode?.mode === 'showcase' ? mode.expiresAt : undefined;
  const { setMenuOpen, addHost } = useContext(DemoErrorPlacement);
  useLayoutEffect(() => addHost(), [addHost]);
  if (!expires) return null;
  return <aside aria-label={t('demo/demo:controls')} className="flex shrink-0 items-center gap-3">
    <p className="hidden text-sm xl:block"><SandboxSummary showcase={mode?.mode === 'showcase'} expires={expires} /></p>
    <Button type="button" variant="outline" size="sm" className="shrink-0 whitespace-nowrap rounded-full" aria-haspopup="dialog"
      onClick={() => { onOpen?.(); setMenuOpen(true); }}>
      <span aria-hidden="true" className="sm:hidden">{t('demo/demo:short')}</span><span className="sr-only sm:not-sr-only">{t('demo/demo:menu')}</span>
    </Button>
  </aside>;
}
/** A sandbox's demo controls, on a page with no shell header to hold them (see `DemoHeaderControl`), float in the
 * screen's bottom corner, out of the page's flow: the Demo menu button and, beside it from `sm`, the sandbox and its
 * expiry. The fallback for a sign-in error floats there on every page. They sit under menus and dialogs. The root layout
 * leaves room below the page for what floats (`data-demo-control`), so it never covers its end or the source footer. */
export function DemoNotice() {
  const mode = useContext(DemoContext), expires = mode?.mode === 'sandbox' || mode?.mode === 'showcase' ? mode.expiresAt : undefined;
  const { error } = useDemoLogin();
  useFlavourLink(mode?.mode === 'showcase');
  const { menuOpen, setMenuOpen, cards, hosts } = useContext(DemoErrorPlacement);
  // An open menu belongs to this notice: when the sandbox stops being usable it must not
  // open by itself after discovery recovers. Activity moves `expires` later, so its own
  // cleanup cannot reset the flag; a separate effect handles the notice unmounting.
  useEffect(() => { if (expires === undefined) setMenuOpen(false); }, [expires, setMenuOpen]);
  useEffect(() => () => { setMenuOpen(false); }, [setMenuOpen]);
  // Reveal the fallback alert once per error occurrence, without moving focus out of the Demo menu button on close.
  const showFallback = !menuOpen && cards === 0;
  const revealed = useRef(false);
  const revealError = error && showFallback && !revealed.current;
  useEffect(() => { revealed.current = Boolean(error); }, [error, showFallback]);
  if (!expires) return null;
  const showcase = mode?.mode === 'showcase';
  // The corner box lets presses through around its two pieces; the menu renders beside it, since a dialog inherits that too.
  const corner = 'pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 flex max-w-[calc(100%-2rem)] flex-col items-end gap-2';
  const fallback = error && showFallback && <div className="pointer-events-auto w-80 max-w-full shadow-lg"><Alert variant="error" focusOnReveal={revealError}>{t('demo/demo:error')}</Alert></div>;
  return <>
    {hosts ? fallback && <div data-demo-control className={corner}>{fallback}</div>
      : <aside data-demo-control aria-label={t('demo/demo:controls')} className={corner}>
        {fallback}
        <div className="pointer-events-auto flex max-w-full items-center gap-3 rounded-full border border-border bg-secondary p-1 shadow-lg sm:pl-4">
          <p className="hidden min-w-0 text-sm leading-tight sm:block"><SandboxSummary showcase={showcase} expires={expires} /></p>
          <Button type="button" variant="outline" size="sm" className="shrink-0 whitespace-nowrap rounded-full" aria-haspopup="dialog" onClick={() => setMenuOpen(true)}>{t('demo/demo:menu')}</Button>
        </div>
      </aside>}
    {menuOpen && <DemoMenu showcase={showcase} expires={showcase ? undefined : expires} onClose={() => setMenuOpen(false)} />}
  </>;
}
/** The demo's navigation: a bottom sheet on phones and a side panel on wider screens, on the shared dialog. */
function DemoMenu({ showcase, expires, onClose }: { showcase: boolean; expires: string | undefined; onClose: () => void }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const menu = useDemoMenu(), join = useDemoJoin(), { login, pending, error } = useDemoLogin();
  const bootstrap = useBootstrap();
  const session = bootstrap.data?.session;
  const ownerSession = !!session && (session.roles.includes('owner') || session.roles.includes('admin'));
  const signedOut = !!bootstrap.data && !session;
  // The portal needs member access; a staff session without it signs in as a student instead.
  const needsSignIn = (role: DemoRole) => bootstrap.isPending || signedOut
    || (role === 'owner' && !!bootstrap.data && !ownerSession)
    || (role === 'student' && !!bootstrap.data && session?.member === false);
  const within = (path: string) => pathname === path || pathname.startsWith(path + '/');
  const destinations: [string, string, boolean, DemoRole?][] = [
    ['/demo', 'startPage', pathname === '/demo'],
    ...menu.data?.website ? [['/', 'website', false] as [string, string, boolean]] : [],
    ['/admin', 'admin', within('/admin') && !within('/admin/outbox'), 'owner'],
    ['/portal', 'portal', within('/portal'), 'student'],
    ['/kiosk', 'kiosk', within('/kiosk')],
    // Full page loads: the server answers each with the page under this gym's own display link.
    ['/api/demo/screens/leaderboard', 'leaderboard', false], ['/api/demo/screens/display', 'display', false],
    ['/api/demo/screens/timer', 'timer', false],
    ...join ? [['/join', 'join', false] as [string, string, boolean]] : [],
    ...menu.data?.privates ? [['/privates', 'privates', false] as [string, string, boolean]] : [],
    ['/admin/outbox', 'outbox', within('/admin/outbox'), 'owner'],
  ];
  const section = 'space-y-2', heading = 'text-sm font-semibold text-muted-foreground';
  return <Dialog title={t('demo/demo:menu')} closeLabel={t('demo/demo:closeMenu')} onClose={onClose}
    className={cn('mt-auto h-auto max-h-[85dvh] rounded-t-xl border-t border-border',
      'sm:m-0 sm:ml-auto sm:h-dvh sm:max-h-none sm:w-96 sm:max-w-[calc(100%-2rem)] sm:rounded-none sm:rounded-l-xl sm:border-0 sm:border-l')}>
    <div className="space-y-6">
      {showcase && <section className={section} aria-labelledby="demo-menu-copy"><h3 id="demo-menu-copy" className={heading}>{t('demo/demo:sharedTitle')}</h3>
        <p className="text-sm">{t('demo/demo:copyHelp')}</p><CreateCopyButton />
      </section>}
      <SwitchGymType headingId="demo-menu-switch" headingClassName={heading} />
      <section className={section} aria-labelledby="demo-menu-sign-in"><h3 id="demo-menu-sign-in" className={heading}>{t('demo/demo:signInAs')}</h3>
        {error && <Alert variant="error" focusOnReveal>{t('demo/demo:error')}</Alert>}
        <DemoSignInButtons members={menu.data?.members ?? []} />
      </section>
      <nav className={section} aria-labelledby="demo-menu-go-to"><h3 id="demo-menu-go-to" className={heading}>{t('demo/demo:goTo')}</h3>
        <ul className="space-y-2">{destinations.map(([href, key, current, role]) => <li key={href}>
          {role && needsSignIn(role)
            ? <DemoMenuControl current={current} disabled={bootstrap.isPending || pending}
                onClick={() => { void login(role, href.startsWith('/admin/') ? href as `/admin/${string}` : undefined); }}>{t(`demo/demo:${key}`)}</DemoMenuControl>
            : <DemoMenuLink href={href} current={current}>{t(`demo/demo:${key}`)}</DemoMenuLink>}
        </li>)}</ul>
      </nav>
      <section className={section} aria-labelledby="demo-menu-about"><h3 id="demo-menu-about" className={heading}>{t('demo/demo:about')}</h3>
        {expires && <><p className="text-sm">{t('demo/demo:expires', { time: instantLabel(expires) })}</p>
          <p className="text-sm">{t('demo/demo:bannerRule')}</p></>}
        <p className="text-sm">{t('demo/demo:roleHelp')}</p>
      </section>
      <VisitorLanguageChoice />
    </div>
  </Dialog>;
}
export function TryDemoButton({ navigate = (url: string) => window.location.assign(url) }: { navigate?: (url: string) => void } = {}) {
  const discovery = useContext(DemoContext);
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const active = useRef(false), button = useRef<HTMLButtonElement>(null);
  async function start() {
    if (discovery?.mode !== 'entry') return;
    if (discovery?.mode === 'entry' && discovery.showcase) { navigate(inPageLanguage(discovery.showcase)); return; }
    if (active.current) return;
    active.current = true;
    setPending(true); setError('');
    try {
      const deadline = Date.now() + 3_600_000;
      while (Date.now() < deadline) {
        const result = parseResponse(demoEntryResponse, await request('/api/demo')).data;
        if (result.mode === 'entry' && result.showcase) { navigate(inPageLanguage(result.showcase)); return; }
        await new Promise(resolve => window.setTimeout(resolve, 2000));
      }
      throw new Error('Showcase preparation timed out');
    } catch (error) {
      setError(t(error instanceof ApiError && error.status === 429 ? 'demo/demo:capacityError' : 'demo/demo:creationError'));
      active.current = false; setPending(false);
      button.current?.focus();
    }
  }
  return <div className="space-y-2 sm:max-w-sm"><Button ref={button} type="button" className="w-full" aria-disabled={pending} onClick={() => { void start(); }}>{t(pending ? 'demo/demo:starting' : error ? 'demo/demo:retryCreation' : 'demo/demo:try')}</Button>
    <div role="status" aria-live="polite" aria-atomic="true">{pending && <div className="flex items-start gap-2 rounded-lg border border-border bg-background p-3 text-sm">
      <span aria-hidden="true" className="mt-0.5 size-5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none" />
      <p>{t('demo/demo:creationProgress')}</p>
    </div>}</div>{error && <Alert variant="error">{error}</Alert>}</div>;
}
