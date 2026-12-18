// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager } from '@tanstack/react-query';
import { createMemoryHistory } from '@tanstack/react-router';
import { App } from '../app.js';
import { createAppRouter } from '../app/router.js';
import { readStoredReturnTo, rememberReturnTo } from '../app/return-to.js';
import type { ShellBootstrap, ShellServices } from '../app/services.js';
import { ApiError } from '../lib/api.js';

const discovery = vi.hoisted(() => ({ mode: 'disabled' as 'disabled' | 'sandbox' | 'showcase', link: (_body: unknown) => Response.json({}, { status: 404 }),
  // Replaces the answer for the current mode, to hold or fail discovery.
  respond: undefined as undefined | (() => Response | Promise<Response>),
  extra: undefined as undefined | ((path: string, init?: RequestInit) => Response | undefined) }));
const fetcher = vi.hoisted(() => vi.fn(async (path: string, init?: RequestInit) => {
  const custom = discovery.extra?.(path, init);
  if (custom) return custom;
  if (path === '/api/demo' && discovery.respond) return discovery.respond();
  if (path === '/api/demo') return discovery.mode !== 'disabled'
    ? Response.json({ data: { mode: discovery.mode, expiresAt: new Date(Date.now() + 3600_000).toISOString(), join: discovery.mode === 'sandbox' } })
    : Response.json({ data: { mode: 'disabled' } });
  if (path === '/api/demo/login') return Response.json({ data: { redirect: '/admin' } });
  if (path === '/api/demo/sign-in-link') return discovery.link(JSON.parse(String(init?.body)));
  return Response.json({}, { status: 404 });
}));
vi.hoisted(() => vi.stubGlobal('fetch', fetcher));
const anonymous: ShellBootstrap = {
  gym: { id: 'gym-a', name: 'Training Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] }, session: null,
  login: { password: false, magicLink: true },
};
function services(): ShellServices {
  return { loadBootstrap: vi.fn().mockResolvedValue(anonymous), signInWithPassword: vi.fn().mockResolvedValue(undefined),
    requestMagicLink: vi.fn().mockResolvedValue(undefined), signOut: vi.fn().mockResolvedValue(undefined) };
}
const start = (path = '/login') => render(<App services={services()} router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
let assign: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  // The app reloads a page restored from the back-forward cache, which a test below dispatches.
  assign = vi.fn(); vi.stubGlobal('location', { ...window.location, assign, reload: vi.fn() });
});
afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); vi.unstubAllGlobals(); vi.stubGlobal('fetch', fetcher); fetcher.mockClear(); discovery.mode = 'disabled';
  discovery.link = () => Response.json({}, { status: 404 }); discovery.respond = undefined; discovery.extra = undefined; });

describe('the test install banner', () => {
  it.each([[true, true], [false, false], [undefined, false]])('shows the shared banner when the bootstrap says testInstall %s', async (testInstall, shown) => {
    const custom = services(); custom.loadBootstrap = async () => ({ ...anonymous, ...(testInstall === undefined ? {} : { testInstall }) });
    render(<App services={custom} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }))} />);
    await screen.findByLabelText('Email address');
    const banner = screen.queryByTestId('test-install-banner');
    expect(banner !== null).toBe(shown);
    if (banner) {
      expect(banner.textContent).toContain('Test install:');
      // It runs across the top of the page, before the sign-in card.
      expect(banner.compareDocumentPosition(screen.getByRole('main')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
  it('shows it on the card a signed-in browser sees when it comes back with an error', async () => {
    const custom = services(); custom.loadBootstrap = async () => ({ ...anonymous, testInstall: true,
      session: { userId: 'staff', displayName: 'Test User', roles: ['owner'], member: false } });
    render(<App services={custom} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login?error=switch_refused'] }))} />);
    await screen.findByRole('link', { name: 'Continue' });
    expect(screen.getByTestId('test-install-banner').textContent).toContain('Test install:');
  });
});
describe('a sign-in that came back with an error', () => {
  it.each([true, false])('shows forgotten-password help only when password login is available: %s', async password => {
    const custom = services(); custom.loadBootstrap = async () => ({ ...anonymous, login: { password, magicLink: true } });
    render(<App services={custom} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }))} />);
    await screen.findByLabelText('Email address');
    expect(screen.queryByText(/Forgot your password/) !== null).toBe(password);
    if (password) expect(screen.getByLabelText('Password').getAttribute('aria-describedby')).toBe('password-help');
  });
  it.each([
    ['INVALID_TOKEN', 'This sign-in link was already used or has expired. Request a new one below.'],
    ['EXPIRED_TOKEN', 'This sign-in link was already used or has expired. Request a new one below.'],
    ['ATTEMPTS_EXCEEDED', 'This sign-in link was already used or has expired. Request a new one below.'],
    ['new_user_signup_disabled', 'No login here uses that address. Check it, or ask your gym to invite you.'],
    ['failed_to_create_user', "That sign-in link didn't work. Request a new one below."],
    ['failed_to_create_session', "That sign-in link didn't work. Request a new one below."],
    ['user_not_found', "That sign-in link didn't work. Request a new one below."],
    ['switch_refused', "The switch couldn't be completed. You can open the link again while it's valid."],
    ['rate_limited', 'Too many attempts. Please wait before trying again.'],
  ])('explains the email link code %s without mentioning Google', async (code, message) => {
    start('/login?error=' + code);
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(document.body.textContent).not.toMatch(/Google/);
  });
  describe('in a signed-in browser', () => {
    const staff: ShellBootstrap = { ...anonymous, session: { userId: 'staff', displayName: 'Test User', roles: ['owner'], member: false } };
    const member: ShellBootstrap = { ...anonymous, session: { userId: 'member', displayName: 'Test User', roles: [], member: true } };
    function signedIn(state: ShellBootstrap, path: string) {
      const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
      render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(state) }} router={router} />);
      return router;
    }
    it.each([
      ['switch_refused', "The switch couldn't be completed. You can open the link again while it's valid."],
      // A signed-in browser gets no form to request a link from, so the link codes read their own texts.
      ['INVALID_TOKEN', "This sign-in link was already used or has expired. You're still signed in."],
      ['EXPIRED_TOKEN', "This sign-in link was already used or has expired. You're still signed in."],
      ['failed_to_create_session', "This sign-in link didn't work. You're still signed in."],
      ['user_not_found', "This sign-in link didn't work. You're still signed in."],
      ['new_user_signup_disabled', "This sign-in link isn't for an account at this gym. You're still signed in."],
    ])('shows the code %s with a link on to the staff page instead of the form, and stays', async (code, message) => {
      const router = signedIn(staff, '/login?error=' + code);
      expect((await screen.findByRole('alert')).textContent).toBe(message);
      expect(screen.getByRole('link', { name: 'Continue' }).getAttribute('href')).toBe('/admin');
      expect(screen.queryByLabelText('Email address')).toBeNull();
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(router.state.location.pathname).toBe('/login');
      expect(router.state.location.search).toEqual({ error: code });
    });
    it('links a portal login on to the portal, and goes there when asked', async () => {
      const router = signedIn(member, '/login?error=rate_limited');
      expect((await screen.findByRole('alert')).textContent).toBe('Too many attempts. Please wait before trying again.');
      await userEvent.click(screen.getByRole('link', { name: 'Continue' }));
      await waitFor(() => expect(router.state.location.pathname).toBe('/portal'));
    });
    it.each(['/login', '/login?error=state_mismatch', '/login?error=constructor'])('still sends the session on from %s', async path => {
      const router = signedIn(staff, path);
      await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
      expect(screen.queryByText('Continue')).toBeNull();
    });
  });
  it.each([
    ['account_not_linked', /must match your login's verified email/], ['signup_disabled', /No login at this gym uses that Google address/],
    ['access_denied', /Google sign-in was cancelled/], ['state_mismatch', /That sign-in didn't work/],
  ])('keeps the Google messages for the Google code %s', async (code, message) => {
    start('/login?error=' + code);
    expect((await screen.findByRole('alert')).textContent).toMatch(message);
  });
  it.each(['constructor', 'toString', '__proto__'])('gives the code %s, an object member name, the generic message', async (code) => {
    start('/login?error=' + code);
    expect((await screen.findByRole('alert')).textContent).toBe("That sign-in didn't work. Please try again.");
  });
});

describe('the language after a password sign-in', () => {
  async function signIn(roles: ['owner'] | [], language: string) {
    const replace = vi.fn(), shell = services();
    vi.stubGlobal('location', { ...window.location, assign, replace, reload: vi.fn() });
    const out = { ...anonymous, login: { password: true, magicLink: false } };
    // Signed out, the page shows English; signed in, the server answers in `language`, such as the login's saved one.
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(out).mockResolvedValue({ ...out, language,
      session: { userId: 'user', displayName: 'Test User', roles, member: roles.length === 0 } });
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'owner@gym.test');
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    return { replace, router };
  }
  it.each([['/admin', ['owner']], ['/portal', []]] as const)('loads %s as a new page when the login is answered in another language', async (destination, roles) => {
    const { replace, router } = await signIn([...roles] as ['owner'] | [], 'pt-BR');
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(destination));
    // The page being left doesn't go on to the destination in its old language.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(router.state.location.pathname).toBe('/login');
  });
  it('goes straight on when the answer is in this page\'s language', async () => {
    const { replace, router } = await signIn(['owner'], 'en');
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('an email-link request that fails', () => {
  async function ask(error: Error, login: ShellBootstrap['login'] = anonymous.login) {
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValue({ ...anonymous, login });
    shell.requestMagicLink = vi.fn().mockRejectedValue(error);
    shell.signInWithPassword = vi.fn().mockRejectedValue(error);
    render(<App services={shell} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }))} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'owner@gym.test');
    return shell;
  }
  it.each([
    [503, "The gym's email isn't working right now, so no sign-in link was sent. Try again later or sign in another way."],
    [500, 'Unable to sign in. Check your details and try again.'],
    [429, 'Too many attempts. Please wait before trying again.'],
  ])('explains a %i answer', async (status, message) => {
    await ask(new ApiError(status, status === 503 ? 'EMAIL_UNAVAILABLE' : 'error'));
    await userEvent.click(screen.getByRole('button', { name: /link/i }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
  });
  it.each(['request_failed', 'SOMETHING_ELSE'])('keeps the generic text for an email-link 503 coded %s', async (code) => {
    await ask(new ApiError(503, code));
    await userEvent.click(screen.getByRole('button', { name: /link/i }));
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to sign in. Check your details and try again.');
  });
  it('keeps the generic text for a password sign-in that answers 503', async () => {
    await ask(new ApiError(503, 'unavailable'), { password: true, magicLink: true });
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to sign in. Check your details and try again.');
  });
});

describe('Google sign-in on the login page', () => {
  const withGoogle: ShellBootstrap = { ...anonymous, login: { password: true, magicLink: true, google: true } };
  function googleServices(signInWithGoogle: () => Promise<string>) {
    return { ...services(), loadBootstrap: vi.fn().mockResolvedValue(withGoogle), signInWithGoogle };
  }
  const open = (shell: ShellServices, path = '/login') => render(<App services={shell} router={createAppRouter(createMemoryHistory({ initialEntries: [path] }))} />);
  it('keeps only Google pending through navigation and leaves the email form usable', async () => {
    const signInWithGoogle = vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=one');
    const shell = googleServices(signInWithGoogle);
    open(shell);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google.test/auth?state=one'));
    // The request has resolved, yet the browser hasn't left: only a second Google start is blocked.
    const button = screen.getByRole('button', { name: /Google/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).not.toBe('Sign in with Google');
    expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText('Password') as HTMLInputElement).disabled).toBe(false);
    await userEvent.type(screen.getByLabelText('Email address'), 'owner@gym.test');
    await userEvent.type(screen.getByLabelText('Password'), 'password');
    for (const submit of screen.getAllByRole('button').filter((control) => (control as HTMLButtonElement).type === 'submit')) expect((submit as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(button);
    expect(signInWithGoogle).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await waitFor(() => expect(shell.requestMagicLink).toHaveBeenCalledWith('owner@gym.test'));
  });
  it('reloads the page when it comes back from the back-forward cache', async () => {
    const signInWithGoogle = vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=one');
    open(googleServices(signInWithGoogle));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    // A plain pageshow (not from the cache) changes nothing.
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
    expect((screen.getByRole('button', { name: /Google/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(window.location.reload).not.toHaveBeenCalled();
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(window.location.reload).toHaveBeenCalledOnce();
  });
  it('does not allow another start after the former fallback while Google is still loading', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const signInWithGoogle = vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=slow');
      open(googleServices(signInWithGoogle));
      await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
      await waitFor(() => expect(assign).toHaveBeenCalled());
      expect((screen.getByRole('button', { name: /Google/ }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      const button = screen.getByRole('button', { name: /Google/ }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(false);
      await userEvent.click(button);
      expect(signInWithGoogle).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('enables everything again when starting Google fails', async () => {
    open(googleServices(vi.fn().mockRejectedValue(new Error('down'))));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(assign).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Sign in with Google' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(false);
  });
  it('keeps the returned banner and URL when starting Google fails', async () => {
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login?error=access_denied'] }));
    render(<App services={googleServices(vi.fn().mockRejectedValue(new Error('down')))} router={router}/>);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await screen.findByText(/Unable to open Google sign-in/);
    expect(screen.getByText(/Google sign-in was cancelled/)).toBeDefined();
    expect(router.state.location.searchStr).toContain('error=access_denied');
  });
  it('replaces the error search parameter on success and shows a later identical error', async () => {
    const history = createMemoryHistory({ initialEntries: ['/login?error=access_denied&keep=yes'] });
    const router = createAppRouter(history);
    render(<App services={googleServices(vi.fn().mockResolvedValue('https://accounts.google.test/auth'))} router={router}/>);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(router.state.location.searchStr).toBe('?keep=yes');
    expect(history.length).toBe(1);
    expect(screen.queryByText(/Google sign-in was cancelled/)).toBeNull();
    await act(async () => { history.push('/login?error=access_denied'); });
    expect(await screen.findByText(/Google sign-in was cancelled/)).toBeDefined();
  });
  it('takes a returned link error down when a new attempt starts, whichever way', async () => {
    const message = 'This sign-in link was already used or has expired. Request a new one below.';
    const shell = googleServices(vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=two'));
    open(shell, '/login?error=INVALID_TOKEN');
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    await userEvent.type(screen.getByLabelText('Email address'), 'owner@gym.test');
    await userEvent.click(screen.getByRole('button', { name: /link/i }));
    await waitFor(() => expect(shell.requestMagicLink).toHaveBeenCalledWith('owner@gym.test'));
    expect(screen.queryByText(message)).toBeNull();
  });
  it('takes a returned error down when Google starts', async () => {
    open(googleServices(vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=three')), '/login?error=access_denied');
    expect((await screen.findByRole('alert')).textContent).toMatch(/Google sign-in was cancelled/);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(screen.queryByText(/Google sign-in was cancelled/)).toBeNull();
  });
});

describe('demo sign-in choices', () => {
  const showcaseMessage = "This shared demo doesn't send sign-in emails. Choose who to sign in as, or open the Demo menu in the corner.";
  it('offers the three seeded roles on the showcase and signs in as owner', async () => {
    discovery.mode = 'showcase';
    start();
    await screen.findByText(showcaseMessage);
    expect(screen.queryByLabelText('Email address')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Email me a sign-in link' })).toBeNull();
    for (const role of ['owner', 'coach', 'student']) {
      expect(screen.getByRole('button', { name: 'Sign in as ' + role })).toBeDefined();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Sign in as owner' }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/admin'));
    const logins = fetcher.mock.calls.filter(([path]) => path === '/api/demo/login');
    expect(logins.map(([, init]) => [init?.method, JSON.parse(String(init?.body))])).toEqual([['POST', { role: 'owner' }]]);
  });
  it.each(['sandbox', 'disabled'] as const)('offers the email form in %s mode', async mode => {
    discovery.mode = mode;
    start();
    if (mode === 'sandbox') await screen.findByRole('button', { name: 'Demo menu' });
    await screen.findByLabelText('Email address');
    expect(screen.getByRole('button', { name: 'Email me a sign-in link' })).toBeDefined();
    expect(screen.queryByText(showcaseMessage)).toBeNull();
  });
});

describe('waiting for demo discovery before offering sign-in methods', () => {
  const showcaseMessage = "This shared demo doesn't send sign-in emails. Choose who to sign in as, or open the Demo menu in the corner.";
  const withGoogle: ShellBootstrap = { ...anonymous, login: { password: true, magicLink: true, google: true } };
  const loadBootstrap = () => vi.fn().mockResolvedValue(withGoogle);
  let router: ReturnType<typeof createAppRouter>;
  const open = (load = loadBootstrap()) => {
    router = createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }));
    render(<App services={{ ...services(), loadBootstrap: load, signInWithGoogle: vi.fn().mockResolvedValue('https://accounts.google.test/auth') }} router={router} />);
    return load;
  };
  function expectNoSignInMethods() {
    expect(screen.queryByLabelText('Email address')).toBeNull();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Email me a sign-in link' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Google/ })).toBeNull();
  }
  it('shows loading and no sign-in method while discovery is pending, then only the showcase choices', async () => {
    let answer!: (response: Response) => void;
    discovery.respond = () => new Promise<Response>(resolve => { answer = resolve; });
    const load = open();
    await waitFor(() => expect(load).toHaveBeenCalled());
    // Let the resolved bootstrap reach the page: the query cache notifies on a zero-delay timer.
    await act(async () => { await load.mock.results[0]?.value; await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(fetcher.mock.calls.some(([path]) => path === '/api/demo')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Loading...');
    expectNoSignInMethods();
    await act(async () => { answer(Response.json({ data: { mode: 'showcase', expiresAt: new Date(Date.now() + 3600_000).toISOString(), join: false } })); });
    await screen.findByText(showcaseMessage);
    expect(screen.getByRole('button', { name: 'Sign in as owner' })).toBeDefined();
    expectNoSignInMethods();
  });
  it('hides the sign-in methods when discovery fails, and a Retry that finds the showcase shows only its choices', async () => {
    discovery.respond = () => Response.json({}, { status: 500 });
    open();
    await screen.findByText('The demo is unavailable. Please try again later.');
    await screen.findByText('Training Academy');
    expectNoSignInMethods();
    expect(screen.queryByText(showcaseMessage)).toBeNull();
    expect(screen.queryByText(/Sign-in is currently unavailable/)).toBeNull();
    discovery.respond = undefined; discovery.mode = 'showcase';
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(showcaseMessage);
    expect(screen.queryByText('The demo is unavailable. Please try again later.')).toBeNull();
    expectNoSignInMethods();
  });
  it('offers the configured methods once discovery says demo mode is off', async () => {
    open();
    await screen.findByLabelText('Email address');
    expect(screen.getByLabelText('Password')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Email me a sign-in link' })).toBeDefined();
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('still sends a signed-in visitor on while discovery is pending', async () => {
    discovery.respond = () => new Promise<Response>(() => undefined);
    const member: ShellBootstrap = { ...anonymous, session: { userId: 'member', displayName: 'Test User', roles: [], member: true } };
    open(vi.fn().mockResolvedValue(member));
    await waitFor(() => expect(router.state.location.pathname).toBe('/portal'));
    expectNoSignInMethods();
  });
});

describe('the sign-in link in a demo sandbox', () => {
  async function sendLink(email: string) {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Email address'), email);
    await user.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await screen.findByText(/If this address can sign in/);
    return user;
  }
  it('says the link is in the outbox and opens it for the address just entered', async () => {
    discovery.mode = 'sandbox';
    const asked: unknown[] = [];
    discovery.link = (body) => { asked.push(body); return Response.json({ data: { href: '/api/auth/magic-link/verify?token=t' } }); };
    start();
    const user = await sendLink('riley@example.invalid');
    expect(screen.getByText(/the link went to the demo outbox/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Open my sign-in link' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/api/auth/magic-link/verify?token=t'));
    expect(asked).toEqual([{ email: 'riley@example.invalid' }]);
  });
  it('says when the outbox has no sign-in link for that address, and never follows another path', async () => {
    discovery.mode = 'sandbox';
    start();
    const user = await sendLink('nobody@example.invalid');
    await user.click(screen.getByRole('button', { name: 'Open my sign-in link' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/No sign-in link for this address is in the demo outbox/);
    discovery.link = () => Response.json({ data: { href: 'https://elsewhere.example/api/auth/magic-link/verify?token=t' } });
    await user.click(screen.getByRole('button', { name: 'Open my sign-in link' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not open your sign-in link/);
    expect(assign).not.toHaveBeenCalled();
  });
  it('shows neither the hint nor the button outside a sandbox', async () => {
    start();
    await sendLink('member@example.invalid');
    expect(screen.queryByRole('button', { name: 'Open my sign-in link' })).toBeNull();
    expect(screen.queryByText(/demo outbox/)).toBeNull();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/demo']);
  });
});

it('keeps the typed email when a background read of the gym fails', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const loadBootstrap = vi.fn<ShellServices['loadBootstrap']>().mockResolvedValueOnce(anonymous).mockRejectedValue(new Error('offline'));
    render(<App services={{ ...services(), loadBootstrap }} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login'] }))} />);
    const field = await screen.findByLabelText('Email address') as HTMLInputElement;
    await userEvent.type(field, 'owner@example.test');
    // The held summary is old enough for the window's return to read it again.
    vi.setSystemTime(Date.now() + 31_000);
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await waitFor(() => expect(loadBootstrap).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(screen.getByLabelText('Email address')).toBe(field);
    expect(field.value).toBe('owner@example.test');
    expect(screen.queryByText('Unable to load your gym. Please try again.')).toBeNull();
  } finally { focusManager.setFocused(undefined); vi.useRealTimers(); }
});

describe('return-to through sign-in', () => {
  const gymId = anonymous.gym.id;
  const householdId = '019a0af0-9c00-7000-8000-000000000001';
  const childId = '019a0af0-9c00-7000-8000-000000000003';
  const typeId = '019a0af0-9c00-7000-8000-000000000010';
  const recordId = '019a0af0-9c00-7000-8000-000000000020';
  const staffUserId = '019a0af0-9c00-7000-8000-000000000006';
  const staffProfileId = '019a0af0-9c00-7000-8000-000000000005';
  const credentialType = { id: typeId, name: 'Governing body membership', restricted: false, hasNumber: true, expires: true,
    validityMonths: 12, allowsProof: false, allowsSelfSubmission: true, archived: false };
  const credentialRecord = { id: recordId, typeId, number: 'M-100', issuedOn: '2025-04-01', expiresOn: '2026-03-31', status: 'current',
    state: 'expiring', hasProof: false, rejectionReason: null, verifiedAt: '2025-04-02T15:00:00Z', createdAt: '2026-03-01T15:00:00Z' };
  const portalMember: ShellBootstrap = { ...anonymous, login: { password: true, magicLink: true, google: true },
    session: { userId: 'member-1', displayName: 'Alex Rivera', roles: [], member: true } };
  const staffCoach: ShellBootstrap = { ...anonymous, login: { password: true, magicLink: true, google: true },
    session: { userId: staffUserId, displayName: 'Casey Coach', roles: ['coach'], member: false } };
  const withPassword: ShellBootstrap = { ...anonymous, login: { password: true, magicLink: true, google: true } };

  function stubCredentialApis() {
    discovery.extra = (path) => {
      if (path === '/api/portal/households') return Response.json({ data: { current: householdId, households: [{ householdId, name: 'Rivera Household', role: 'payer' }] } });
      if (path === '/api/portal/context') return Response.json({ data: { role: 'payer', memberId: null, memberCredentials: true }, householdId });
      if (path === '/api/portal/credentials') return Response.json({ data: { today: '2026-03-09', members: [
        { id: childId, name: 'Kim Rivera', manageable: true, credentials: [{ type: credentialType, state: 'expiring', record: credentialRecord, history: [], waiting: false, heldOnProfile: false, canSubmit: true }] },
      ] }, householdId });
      if (path === '/api/account') return Response.json({ data: { email: 'coach@gym.test', password: true, googleLinked: false, roles: ['coach'],
        households: [], pendingEmail: null, emailChange: 'available', emailChangeProof: 'current_address' } });
      if (path === '/api/credentials/own') return Response.json({ data: { today: '2026-03-09', holder: { staffProfileId, memberId: null, name: 'Casey Coach' },
        credentials: [{ type: credentialType, state: 'expiring', record: credentialRecord, history: [], waiting: false, heldOnProfile: false, canSubmit: true }] } });
      return undefined;
    };
  }

  it('carries a signed-out member from a credential reminder link through sign-in to the renewal form, and a reload does not reopen it', async () => {
    stubCredentialApis();
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue(portalMember);
    const router = createAppRouter(createMemoryHistory({ initialEntries: [`/portal/credentials?member=${childId}&type=${typeId}`] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'alex@gym.test');
    expect(router.state.location.pathname).toBe('/login');
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('For Kim Rivera')).toBeDefined();
    expect(router.state.location.pathname).toBe('/portal/credentials');
    expect(router.state.location.searchStr).toBe('');
    // Simulating a reload at the replaced URL must not reopen the dialog.
    const reloadedHref = router.state.location.href;
    cleanup();
    const reloadedRouter = createAppRouter(createMemoryHistory({ initialEntries: [reloadedHref] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(portalMember) }} router={reloadedRouter} />);
    expect(await screen.findByRole('heading', { name: 'Governing body membership' })).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('carries a signed-out staff holder from a credential reminder link through sign-in to the renewal form, and a reload does not reopen it', async () => {
    stubCredentialApis();
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue(staffCoach);
    const router = createAppRouter(createMemoryHistory({ initialEntries: [`/admin/account?type=${typeId}`] }));
    expect(router.state.location.href).toBe(`/admin/account?type=${typeId}`);
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'coach@gym.test');
    expect(router.state.location.pathname).toBe('/login');
    expect(router.state.location.search).toEqual({ returnTo: `/admin/account?type=${typeId}` });
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Expiry date')).toBeDefined();
    expect(router.state.location.pathname).toBe('/admin/account');
    expect(router.state.location.searchStr).toBe('');
    const reloadedHref = router.state.location.href;
    cleanup();
    const reloadedRouter = createAppRouter(createMemoryHistory({ initialEntries: [reloadedHref] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(staffCoach) }} router={reloadedRouter} />);
    expect(await screen.findByRole('heading', { name: 'Governing body membership' })).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reloads into the return-to path when password sign-in answers in another language', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, replace, reload: vi.fn() });
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue({ ...portalMember, language: 'pt-BR' });
    const link = `/portal/credentials?member=${childId}&type=${typeId}`;
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login?returnTo=' + encodeURIComponent(link)] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'alex@gym.test');
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(link));
  });

  it.each([
    'https://evil.example/portal',
    '//evil.example/admin',
    '/\\evil.example/portal',
    '/admin/../login',
    '/administrator',
    '/portals',
    '/login',
    '/admin/account?type=t1',
  ])('ignores outside, malformed or wrong-area return-to %s for a member and goes to /portal', async (bad) => {
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue(portalMember);
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login?returnTo=' + encodeURIComponent(bad)] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'alex@gym.test');
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/portal'));
    expect(router.state.location.searchStr).toBe('');
  });

  it('carries a reminder link across Google sign-in and a magic-link sign-in opened in a new tab', async () => {
    stubCredentialApis();
    const link = `/portal/credentials?member=${childId}&type=${typeId}`;
    const googleShell: ShellServices = {
      ...services(),
      loadBootstrap: vi.fn().mockResolvedValue(withPassword),
      signInWithGoogle: vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=ret'),
    };
    const router = createAppRouter(createMemoryHistory({ initialEntries: [link] }));
    render(<App services={googleShell} router={router} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google.test/auth?state=ret'));
    // Google callback returns to /admin in the same tab; AdminLayout forwards the member straight to the renewal form.
    cleanup();
    const afterGoogle = createAppRouter(createMemoryHistory({ initialEntries: ['/admin'] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(portalMember) }} router={afterGoogle} />);
    expect(within(await screen.findByRole('dialog')).getByText('For Kim Rivera')).toBeDefined();
    expect(afterGoogle.state.location.pathname).toBe('/portal/credentials');
    cleanup();

    // Magic-link sign-in for staff: requested in one tab, link opened in a new tab (empty sessionStorage).
    const staffLink = `/admin/account?type=${typeId}`;
    const magicShell: ShellServices = { ...services(), loadBootstrap: vi.fn().mockResolvedValue(withPassword) };
    const firstTab = createAppRouter(createMemoryHistory({ initialEntries: [staffLink] }));
    render(<App services={magicShell} router={firstTab} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'coach@gym.test');
    await userEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await screen.findByText(/If this address can sign in/);
    cleanup();
    sessionStorage.clear();
    const newTab = createAppRouter(createMemoryHistory({ initialEntries: ['/admin'] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue({ ...staffCoach, session: { ...staffCoach.session!, email: 'Coach@gym.test' } }) }} router={newTab} />);
    expect(within(await screen.findByRole('dialog')).getByLabelText('Expiry date')).toBeDefined();
    expect(newTab.state.location.pathname).toBe('/admin/account');
  });

  it('does not carry a reminder link requested for one address to another person who signs in by link', async () => {
    stubCredentialApis();
    const link = `/admin/account?type=${typeId}`;
    const firstTab = createAppRouter(createMemoryHistory({ initialEntries: [link] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(withPassword) }} router={firstTab} />);
    await userEvent.type(await screen.findByLabelText('Email address'), 'coach@gym.test');
    await userEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
    await screen.findByText(/If this address can sign in/);
    cleanup();
    const other = createAppRouter(createMemoryHistory({ initialEntries: ['/admin'] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue({ ...staffCoach, session: { ...staffCoach.session!, email: 'other@gym.test' } }) }} router={other} />);
    await screen.findByTestId('signed-in-identity');
    expect(other.state.location.pathname).toBe('/admin');
    expect(localStorage.length).toBe(0);
  });

  // A session that ended on a page, then a sign-in in the same tab within the 15 minutes a saved page lives.
  const otherCoach: ShellBootstrap = { ...staffCoach, session: { ...staffCoach.session!, userId: '019a0af0-9c00-7000-8000-000000000099', email: 'other@gym.test' } };
  const samePerson: ShellBootstrap = { ...staffCoach, session: { ...staffCoach.session!, email: 'coach@gym.test' } };
  async function leavePage() {
    stubCredentialApis();
    const link = '/admin/account';
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(samePerson) }}
      router={createAppRouter(createMemoryHistory({ initialEntries: [link] }))} />);
    await screen.findByRole('heading', { name: 'Governing body membership' });
    cleanup();
    return link;
  }
  it.each([
    ['another person', otherCoach, '/admin'],
    ['the same person', samePerson, '/admin/account'],
  ] as const)('after a session ended on a page, %s signing in with a password lands on their own place', async (_who, next, path) => {
    const link = await leavePage();
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue(next);
    const router = createAppRouter(createMemoryHistory({ initialEntries: [link] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), next.session!.email!);
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    await screen.findByTestId('signed-in-identity');
    await waitFor(() => expect(router.state.location.pathname).toBe(path));
  });
  it.each([
    ['another person', otherCoach, '/admin'],
    ['the same person', samePerson, '/admin/account'],
  ] as const)('after a session ended on a page, %s signing in with Google lands on their own place', async (_who, next, path) => {
    const link = await leavePage();
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(withPassword),
      signInWithGoogle: vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=left') }}
      router={createAppRouter(createMemoryHistory({ initialEntries: [link] }))} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google.test/auth?state=left'));
    cleanup();
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/admin'] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(next) }} router={router} />);
    await screen.findByTestId('signed-in-identity');
    await waitFor(() => expect(router.state.location.pathname).toBe(path));
    expect(readStoredReturnTo(gymId)).toBeNull();
  });

  it.each([
    ['another person', 'other@gym.test', '/admin'],
    ['the same person', 'Coach@gym.test', '/admin/account'],
  ])('after a failed link, %s signing in with a password (%s) lands on %s', async (_who, email, path) => {
    stubCredentialApis();
    rememberReturnTo(gymId, `/admin/account?type=${typeId}`, { email: 'coach@gym.test' });
    const shell = services();
    shell.loadBootstrap = vi.fn().mockResolvedValueOnce(withPassword).mockResolvedValue({ ...staffCoach, session: { ...staffCoach.session!, email } });
    const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login?error=INVALID_TOKEN'] }));
    render(<App services={shell} router={router} />);
    await userEvent.type(await screen.findByLabelText('Email address'), email);
    await userEvent.type(screen.getByLabelText('Password'), 'a-password-123');
    await userEvent.click(screen.getByRole('button', { name: /^sign in$/i }));
    await screen.findByTestId('signed-in-identity');
    await waitFor(() => expect(router.state.location.pathname).toBe(path));
    expect(localStorage.length).toBe(0);
  });

  it('after a failed link, a new link keeps the saved page only for the same address, and Google leaves it to that address', async () => {
    const link = `/admin/account?type=${typeId}`;
    const open = () => {
      cleanup();
      rememberReturnTo(gymId, link, { email: 'coach@gym.test' });
      const shell: ShellServices = { ...services(), loadBootstrap: vi.fn().mockResolvedValue(withPassword),
        signInWithGoogle: vi.fn().mockResolvedValue('https://accounts.google.test/auth?state=carry') };
      render(<App services={shell} router={createAppRouter(createMemoryHistory({ initialEntries: ['/login?error=INVALID_TOKEN'] }))} />);
    };
    for (const [email, kept] of [['other@gym.test', null], ['Coach@gym.test', link]] as const) {
      open();
      await userEvent.type(await screen.findByLabelText('Email address'), email);
      await userEvent.click(screen.getByRole('button', { name: 'Email me a sign-in link' }));
      await screen.findByText(/If this address can sign in/);
      expect(readStoredReturnTo(gymId, Date.now(), email)).toBe(kept);
    }
    open();
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google.test/auth?state=carry'));
    expect(sessionStorage.length).toBe(0);
    expect(readStoredReturnTo(gymId, Date.now(), 'other@gym.test')).toBeNull();
    expect(readStoredReturnTo(gymId, Date.now(), 'coach@gym.test')).toBe(link);
  });

  it('sends an already-signed-in staff user on /login to a valid admin return-to and ignores outside or portal return-to', async () => {
    stubCredentialApis();
    const valid = createAppRouter(createMemoryHistory({ initialEntries: ['/login?returnTo=' + encodeURIComponent(`/admin/account?type=${typeId}`)] }));
    render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(staffCoach) }} router={valid} />);
    expect(within(await screen.findByRole('dialog')).getByLabelText('Expiry date')).toBeDefined();
    expect(valid.state.location.pathname).toBe('/admin/account');
    cleanup();
    for (const bad of ['https://evil.example/admin', `/portal/credentials?member=${childId}&type=${typeId}`]) {
      const router = createAppRouter(createMemoryHistory({ initialEntries: ['/login?returnTo=' + encodeURIComponent(bad)] }));
      render(<App services={{ ...services(), loadBootstrap: vi.fn().mockResolvedValue(staffCoach) }} router={router} />);
      await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
      expect(router.state.location.searchStr).toBe('');
      cleanup();
    }
  });
});
