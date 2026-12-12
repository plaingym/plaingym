// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import messages from '../../../../locales/en/demo/demo.json' with { type: 'json' };
import { publicCopyScript } from './copy.page.js';

const prompt = new Function(publicCopyScript + '\nreturn demoCopyPrompt;')() as (response: Response) => Promise<boolean>;

beforeEach(() => {
  const dialog = HTMLDialogElement.prototype;
  if (!dialog.showModal) Object.defineProperty(dialog, 'showModal', { configurable: true, value() { this.setAttribute('open', ''); } });
  if (!dialog.close) Object.defineProperty(dialog, 'close', { configurable: true, value() { this.removeAttribute('open'); } });
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function openCopyDialog(copy: Response, pathname = '/join', bootstrap = Response.json({ data: { session: null } })) {
  const assign = vi.fn();
  const fetcher = vi.fn().mockResolvedValueOnce(bootstrap).mockResolvedValueOnce(copy);
  vi.stubGlobal('location', { pathname, assign });
  vi.stubGlobal('fetch', fetcher);
  const refusal = Response.json({ error: { details: { reason: ['demo_showcase_read_only'] } } }, { status: 403 });
  expect(await prompt(refusal)).toBe(true);
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
  const [button, close] = dialog.querySelectorAll('button');
  // Without words from the refusal, the dialog's own English is the catalog's.
  expect([dialog.getAttribute('aria-label'), dialog.querySelector('h2')!.textContent, dialog.querySelector('p')!.textContent,
    button!.textContent, close!.textContent]).toEqual([messages.sharedTitle, messages.sharedTitle, messages.copyHelp, messages.copy, messages.copyClose]);
  button!.click();
  button!.click();
  function expectRequests() {
    expect(fetcher.mock.calls).toEqual([
      ['/api/auth/bootstrap', {}],
      ['/api/demo/sandboxes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'student', page: pathname }) }],
    ]);
  }
  return { button: button!, status: dialog.querySelector('[role="status"]')!, assign, fetcher, expectRequests };
}

const copyLimitResponse = (retryAfter?: string) => Response.json(
  { error: { details: { reason: ['demo_copy_limit'] } } },
  { status: 429, ...(retryAfter === undefined ? {} : { headers: { 'Retry-After': retryAfter } }) },
);

it.each([
  ['/join', '2400', 40],
  ['/join', '1800', 30],
  ['/trial', '59', 1],
  ['/drop-in', '61', 2],
] as const)('shows the hourly-limit wait on %s after Retry-After: %s', async (page, retryAfter, minutes) => {
  const dialog = await openCopyDialog(copyLimitResponse(retryAfter), page);
  await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.copyLimitError.replace('{minutes}', String(minutes))));
  expect(dialog.button.disabled).toBe(false);
  expect(dialog.assign).not.toHaveBeenCalled();
  dialog.expectRequests();
});

it.each(['0', 'abc', '1.5', '9007199254740992', undefined])('shows capacity for Retry-After: %s', async retryAfter => {
  const dialog = await openCopyDialog(copyLimitResponse(retryAfter));
  await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.capacityError));
  expect(dialog.button.disabled).toBe(false);
  expect(dialog.assign).not.toHaveBeenCalled();
  dialog.expectRequests();
});

it('shows capacity for a 429 with Retry-After: 1 and no demo_copy_limit reason', async () => {
  const dialog = await openCopyDialog(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }));
  await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.capacityError));
  expect(dialog.button.disabled).toBe(false);
  expect(dialog.assign).not.toHaveBeenCalled();
  dialog.expectRequests();
});

it('keeps the generic failure text for a server error, even after a limited bootstrap', async () => {
  const bootstrap = new Response(null, { status: 429, headers: { 'Retry-After': '2400' } });
  const dialog = await openCopyDialog(new Response(null, { status: 500 }), '/join', bootstrap);
  await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.copyFailed));
  expect(dialog.button.disabled).toBe(false);
  expect(dialog.assign).not.toHaveBeenCalled();
  dialog.expectRequests();
});

it('says the place in line ended when a progress poll answers 404', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const dialog = await openCopyDialog(Response.json({ data: { pending: true, ticket: 'a/b', position: 3 } }, { status: 202 }));
    dialog.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.queuePosition.replace('{position}', '3')));
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.queueLapsed));
    expect(dialog.fetcher.mock.calls[2]).toEqual(['/api/demo/creations/a%2Fb', {}]);
    expect(dialog.button.disabled).toBe(false);
    expect(dialog.assign).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('keeps the generic failure text for a 404 before any poll', async () => {
  const dialog = await openCopyDialog(new Response(null, { status: 404 }));
  await vi.waitFor(() => expect(dialog.status.textContent).toBe(messages.copyFailed));
  expect(dialog.button.disabled).toBe(false);
  dialog.expectRequests();
});

it('says the refusal\'s own words and carries the page\'s language to the copy', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { pathname: '/trial', assign });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ data: { session: null } }))
    .mockResolvedValueOnce(Response.json({ data: { origin: 'https://copy.example.test', handoffToken: 't' } }, { status: 201 })));
  const words = ['Título', 'Ajuda', 'Criar', 'Fechar', 'Fila: {position}', 'Limite {minutes}', 'Lotada', 'Falhou', 'Acabou'];
  document.documentElement.lang = 'pt-BR';
  try {
    expect(await prompt(Response.json({ error: { details: { reason: ['demo_showcase_read_only'], copyPrompt: words } } }, { status: 403 }))).toBe(true);
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    expect([dialog.getAttribute('aria-label'), dialog.querySelector('h2')!.textContent, dialog.querySelector('p')!.textContent,
      ...[...dialog.querySelectorAll('button')].map(button => button.textContent)]).toEqual(['Título', 'Título', 'Ajuda', 'Criar', 'Fechar']);
    dialog.querySelector('button')!.click();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('https://copy.example.test/demo?lang=pt-BR#copyToken=t'));
  } finally { document.documentElement.lang = ''; }
});

it('navigates to the new copy with its handoff token', async () => {
  const dialog = await openCopyDialog(Response.json({ data: { origin: 'https://copy.example.test', handoffToken: 't' } }, { status: 201 }));
  await vi.waitFor(() => expect(dialog.assign).toHaveBeenCalledExactlyOnceWith('https://copy.example.test/demo#copyToken=t'));
  expect(dialog.status.textContent).toBe('');
  dialog.expectRequests();
});
