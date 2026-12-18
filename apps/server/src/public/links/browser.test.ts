// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppError, createTranslator, errorResponse } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { waiverValidation } from '../../areas/waivers/messages.js';
import { withLocale } from '../../core/context-locale.js';
import { linkBrowser } from './browser.js';
import { linkPage } from './page.js';

// jsdom can't load the module that reads the build's version from a file, and its value doesn't matter here.
vi.mock('../../areas/health/version.js', () => ({ runningVersion: () => ({ version: '0.4.0', commit: 'test' }) }));

// jsdom lays nothing out and has no scrollIntoView; each call records the element it was asked to show.
const scrolled = vi.fn();
beforeEach(() => { scrolled.mockClear(); Element.prototype.scrollIntoView = scrolled; });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); });
function fixture(purpose = 'update_card', tablet = false) {
  vi.useFakeTimers();
  const location = { pathname: '/l/token', href: 'https://gym.test/l/token?returned=1', reload: vi.fn(), replace: vi.fn(), assign: vi.fn() };
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: vi.fn() });
  document.body.dataset.purpose = purpose; document.body.dataset.tablet = String(tablet);
  document.body.innerHTML = '<main><p id="feedback"></p><button data-complete>Check again</button><footer>Source code</footer></main><template id="completed-message"><section tabindex="-1"><h1>You are all set</h1><p>Saved successfully</p></section></template>'
    + ['busy', 'confirming', 'incomplete', 'keepUnsigned', 'keepGone', 'conflict', 'retry', 'limited', 'failed'].map(key => `<span hidden data-message="${key}">${key}</span>`).join('');
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: { completed: false } })));
  vi.stubGlobal('fetch', fetch);
  return { location, fetch, feedback: document.getElementById('feedback')!, button: document.querySelector('button')! };
}
it.each(['update_card', 'pay_invoice', 'onboarding'])('automatically completes %s when the webhook arrives after the first request', async purpose => {
  const f = fixture(purpose);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: true } })));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('confirming'); expect(f.button.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.fetch).toHaveBeenCalledTimes(2); expect(f.location.reload).not.toHaveBeenCalled();
  expect(document.querySelector('h1')?.textContent).toBe('You are all set');
  expect(document.querySelector('footer')?.textContent).toBe('Source code');
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/l/token');
  await vi.advanceTimersByTimeAsync(20000); expect(f.fetch).toHaveBeenCalledTimes(2);
});
it('shows incomplete only after five increasing waits and retains the manual button', async () => {
  const f = fixture(); linkBrowser(); await vi.advanceTimersByTimeAsync(14999);
  expect(f.feedback.textContent).toBe('confirming'); expect(f.fetch).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.fetch).toHaveBeenCalledTimes(6); expect(f.feedback.textContent).toBe('incomplete'); expect(f.button.disabled).toBe(false);
  f.button.click(); await vi.advanceTimersByTimeAsync(0); expect(f.fetch).toHaveBeenCalledTimes(7);
});
it('keeps an overloaded request retryable without calling it a changed document', async () => {
  const f = fixture('sign_waiver'); f.location.href = 'https://gym.test/l/token';
  f.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'rate_limited', details: { reason: ['busy'] } } }),
    { status: 429, headers: { 'Retry-After': '1' } }));
  linkBrowser(); f.button.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('retry'); expect(f.button.disabled).toBe(false);
  expect(f.location.reload).not.toHaveBeenCalled();
});
it('calls any other 429, such as a demo quota, a limit rather than a busy server', async () => {
  const f = fixture('sign_waiver'); f.location.href = 'https://gym.test/l/token';
  f.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'The demo signature upload limit has been reached' } }), { status: 429 }));
  linkBrowser(); f.button.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('limited'); expect(f.location.reload).not.toHaveBeenCalled();
});
it('confirms an onboarding return even with an unsubmitted portal claim form', async () => {
  const f = fixture('onboarding');
  document.querySelector('main')!.insertAdjacentHTML('beforeend', '<form data-portal-claim><input name="email"><button>Create portal access</button></form>');
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: true } })));
  linkBrowser(); await vi.advanceTimersByTimeAsync(1000);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.fetch.mock.calls.every(([url]) => url.endsWith('/complete'))).toBe(true);
  expect(document.querySelector('h1')?.textContent).toBe('You are all set');
  expect(history.replaceState).toHaveBeenCalledWith(null, '', '/l/token');
  await vi.advanceTimersByTimeAsync(20000); expect(f.fetch).toHaveBeenCalledTimes(2);
});
it.each((['return', 'manual'] as const).flatMap(mode => [false, true].map(tablet => [mode, tablet] as const)))(
  'refreshes only the saved card while preserving a waiver draft and its Checkout button (%s, tablet %s)', async (mode, tablet) => {
  const f = fixture('onboarding', tablet);
  if (mode === 'manual') f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', '<section data-card-panel><p data-card-status>No saved card</p><button data-checkout>Add card</button></section>');
  const checkout = document.querySelector<HTMLButtonElement>('[data-checkout]')!;
  f.fetch.mockImplementation(async (_url, init) => init?.method === 'POST'
    ? new Response(JSON.stringify({ data: { completed: false } }))
    : new Response('<section data-card-panel><p data-card-status>Card ending in 4242</p><button data-checkout>Add card</button></section>'));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  // The member starts a waiver while the delayed completion checks are still running.
  document.body.insertAdjacentHTML('beforeend', '<form data-waiver><input name="name"><canvas></canvas></form>');
  const name = document.querySelector<HTMLInputElement>('[name="name"]')!, canvas = document.querySelector('canvas')!;
  name.value = 'Payer draft'; canvas.width = 1234;
  if (mode === 'manual') { f.button.click(); await vi.advanceTimersByTimeAsync(0); }
  else await vi.advanceTimersByTimeAsync(15000);
  const calls = mode === 'manual' ? 2 : 7;
  expect(f.fetch).toHaveBeenCalledTimes(calls);
  expect(document.querySelector('[data-card-status]')?.textContent).toBe('Card ending in 4242');
  expect(document.querySelector('[name="name"]')).toBe(name); expect(name.value).toBe('Payer draft');
  expect(document.querySelector('canvas')).toBe(canvas); expect(canvas.width).toBe(1234);
  expect(f.location.replace).not.toHaveBeenCalled();
  expect(f.location.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(20000); expect(f.fetch).toHaveBeenCalledTimes(calls);
  expect(document.querySelector('[data-checkout]')).toBe(checkout);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { url: 'https://checkout.example.test' } })));
  checkout.click(); await vi.advanceTimersByTimeAsync(0);
  expect(tablet ? f.location.replace : f.location.assign).toHaveBeenCalledWith('https://checkout.example.test');
});
it.each([201, 409, 503])('stops on HTTP %s and preserves the existing error message', async status => {
  const f = fixture(); f.fetch.mockResolvedValue(new Response('{}', { status })); linkBrowser();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.fetch).toHaveBeenCalledOnce(); expect(f.feedback.textContent).toBe(status === 409 ? 'conflict' : 'failed');
});
it('says that the gym is checking a payment, and neither reloads nor asks again', async () => {
  const f = fixture('pay_invoice');
  document.body.insertAdjacentHTML('beforeend', '<span hidden data-message="checkoutReview">checkoutReview</span>');
  f.fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'conflict', details: { reason: ['checkout_review'] } } }), { status: 409 }));
  linkBrowser(); await vi.advanceTimersByTimeAsync(20000);
  expect(f.fetch).toHaveBeenCalledOnce(); expect(f.feedback.textContent).toBe('checkoutReview');
  expect(f.location.reload).not.toHaveBeenCalled();
});
it('does not automatically retry waiver signing', async () => {
  const f = fixture('sign_waiver'); linkBrowser(); await vi.advanceTimersByTimeAsync(20000); expect(f.fetch).not.toHaveBeenCalled();
});
it('clears a completed tablet and stops polling when a tablet leaves', async () => {
  const f = fixture('update_card', true); f.fetch.mockResolvedValue(new Response(JSON.stringify({ data: { completed: true } })));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  expect(f.location.replace).toHaveBeenCalledWith('/l/cleared'); expect(document.body.textContent).toBe('');
  const next = fixture('update_card', true); linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  window.dispatchEvent(new Event('pagehide')); await vi.advanceTimersByTimeAsync(20000);
  expect(next.fetch).toHaveBeenCalledOnce(); expect(document.body.textContent).toBe('');
});
it.each([['email_sent', 'portalEmailSent'], ['claimed', 'portalReady']] as const)('reports a %s portal claim with its own message', async (status, key) => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.querySelector('main')!.insertAdjacentHTML('beforeend', '<form data-portal-claim><input name="email" value="member@example.test"><button>Create portal access</button></form>'
    + '<span hidden data-message="portalEmailSent">portalEmailSent</span><span hidden data-message="portalReady">portalReady</span>');
  f.fetch.mockImplementation(async url => new Response(JSON.stringify(url.endsWith('/portal') ? { data: { status } } : { data: { completed: false } })));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLFormElement>('[data-portal-claim]')!.requestSubmit(); await vi.advanceTimersByTimeAsync(0);
  const claim = f.fetch.mock.calls.find(([url]) => url.endsWith('/portal'))!;
  expect(JSON.parse(String(claim[1]!.body))).toEqual({ email: 'member@example.test' });
  expect(f.feedback.textContent).toBe(key); expect(document.querySelector<HTMLFormElement>('[data-portal-claim]')!.hidden).toBe(true);
});
const cardPanel = '<section data-card-panel><p data-card-status>Card ending in 4242</p>'
  + '<div data-card-actions><button data-keep-card>Keep this card</button><button data-checkout>Use a different card</button></div></section>';
it.each([true, false])('keeps the saved card with keepCard, completed %s, while other completion checks send an empty body', async completed => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', cardPanel);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed } })));
  // A refused keep reads the page again: still offering the card, so a document is left to sign.
  if (!completed) f.fetch.mockResolvedValueOnce(new Response('<main>' + cardPanel + '</main>'));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-keep-card]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch).toHaveBeenCalledTimes(completed ? 1 : 2);
  expect(f.fetch.mock.calls[0]![0]).toBe('/api/links/onboarding/complete');
  expect(f.fetch.mock.calls[0]![1]!.body).toBe('{"keepCard":true}');
  if (completed) expect(document.querySelector('h1')?.textContent).toBe('You are all set');
  else {
    expect(f.fetch.mock.calls[1]![0]).toBe('/l/token');
    expect(f.feedback.textContent).toBe('keepUnsigned');
    expect(document.querySelector('[data-keep-card]')).not.toBeNull();
    f.fetch.mockResolvedValue(new Response(JSON.stringify({ data: { completed: false } })));
    f.button.click(); await vi.advanceTimersByTimeAsync(0);
    const manual = f.fetch.mock.calls.filter(([, init]) => init?.method === 'POST')[1]!;
    expect(manual[0]).toBe('/api/links/onboarding/complete'); expect(manual[1]!.body).toBe('{}');
  }
});
it('removes the keep button and says so when a refused keep finds the method no longer offered', async () => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', cardPanel);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response('<main><section data-card-panel><div data-card-actions><button data-checkout>Add card</button></div></section></main>'));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-keep-card]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.feedback.textContent).toBe('keepGone');
  expect(document.querySelector('[data-keep-card]')).toBeNull();
  expect(document.querySelector('[data-checkout]')).not.toBeNull();
});
it('redraws the card panel from the fresh page when a refused keep finds the method gone', async () => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', '<section data-card-panel><h2>Card</h2><p>Keep the saved payment method or use another.</p>'
    + '<p data-card-status>Card ending in 4242</p><div data-card-actions><button class="primary" data-keep-card>Keep this card</button>'
    + '<button class="secondary" data-checkout>Use a different card</button></div></section>');
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response('<main><section data-card-panel><h2>Card</h2><p>Add a payment method.</p>'
      + '<p data-card-status>No payment method on file</p><button class="primary" data-checkout>Add a payment method</button></section></main>'));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-keep-card]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('keepGone');
  const panel = document.querySelector('[data-card-panel]')!;
  expect(panel.textContent).not.toContain('Keep the saved payment method');
  expect(document.querySelector('[data-keep-card]')).toBeNull();
  expect([...panel.querySelectorAll('[data-card-status]')].map(row => row.textContent)).toEqual(['No payment method on file']);
  const checkout = [...panel.querySelectorAll<HTMLButtonElement>('[data-checkout]')];
  expect(checkout.map(button => [button.className, button.textContent])).toEqual([['primary', 'Add a payment method']]);
  expect(document.querySelectorAll('[data-card-panel]')).toHaveLength(1);
  expect(document.activeElement).toBe(checkout[0]);
  // The redrawn button still starts Checkout.
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { url: 'https://checkout.test/session' } })));
  checkout[0]!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch.mock.calls.at(-1)![0]).toBe('/api/links/onboarding/checkout');
  expect(f.location.assign).toHaveBeenCalledWith('https://checkout.test/session');
});
it('shows the link done when a refused keep finds it completed meanwhile', async () => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', cardPanel);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response('<body data-state="alreadyDone"><main><h1>Already done</h1></main></body>'));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-keep-card]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(document.querySelector('h1')?.textContent).toBe('You are all set');
  expect(f.feedback.textContent).not.toBe('keepGone');
});
it('says failed when the page read after a refused keep fails', async () => {
  const f = fixture('onboarding'); f.location.href = 'https://gym.test/l/token';
  document.body.insertAdjacentHTML('beforeend', cardPanel);
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: { completed: false } })))
    .mockResolvedValueOnce(new Response('', { status: 503 }));
  linkBrowser(); await vi.advanceTimersByTimeAsync(0);
  document.querySelector<HTMLButtonElement>('[data-keep-card]')!.click(); await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('failed');
  expect(document.querySelector('[data-keep-card]')).not.toBeNull();
});
/** A signing page with an uploaded signature file, filled with the signer details and submitted. */
function signing(kind: 'self' | 'guardian', name: string, relationship: string, files = [new File(['png'], 'signature.png', { type: 'image/png' })]) {
  const f = fixture('sign_waiver');
  document.body.insertAdjacentHTML('beforeend', '<form data-waiver data-template="t" data-version="1"><select name="kind"><option value="self">Self</option><option value="guardian">Guardian</option></select>'
    + '<input name="name"><label data-relationship hidden><input name="relationship"></label><canvas></canvas><button type="button" data-clear-signature>Clear</button><input name="image" type="file">'
    + '<button type="submit">Sign</button></form><span hidden data-message="signerRequired">signerRequired</span><span hidden data-message="signatureRequired">signatureRequired</span>');
  document.querySelector<HTMLSelectElement>('[name="kind"]')!.value = kind;
  document.querySelector<HTMLInputElement>('[name="name"]')!.value = name;
  document.querySelector<HTMLInputElement>('[name="relationship"]')!.value = relationship;
  Object.defineProperty(document.querySelector('[name="image"]')!, 'files', { value: files });
  linkBrowser();
  document.querySelector<HTMLFormElement>('form[data-waiver]')!.requestSubmit();
  return f;
}
it.each([['a name of only spaces', 'self', '   ', ''], ['an empty guardian relationship', 'guardian', 'Pat Payer', ''],
  ['a guardian relationship of only spaces', 'guardian', 'Pat Payer', '  ']] as const)('says to enter the signer details for %s before uploading anything', async (_label, kind, name, relationship) => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as unknown as CanvasRenderingContext2D);
  const f = signing(kind, name, relationship);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.feedback.textContent).toBe('signerRequired');
  expect(f.fetch).not.toHaveBeenCalled();
  expect(scrolled.mock.contexts).toEqual([f.feedback]);
  context.mockRestore();
});
it('brings the request for a signature into view', () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as unknown as CanvasRenderingContext2D);
  const f = signing('self', 'Pat Payer', '', []);
  expect(f.feedback.textContent).toBe('signatureRequired');
  expect(scrolled.mock.contexts).toEqual([f.feedback]);
  context.mockRestore();
});
it('starts the upload once the signer details are filled in, and never reads a self signer\'s relationship', () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as unknown as CanvasRenderingContext2D);
  expect(signing('self', 'Pat Payer', '').feedback.textContent).toBe('busy');
  expect(signing('guardian', 'Pat Payer', 'Mother').feedback.textContent).toBe('busy');
  context.mockRestore();
});

const template = { id: 'terms', name: 'Terms', version: 1, kind: 'waiver' as const, body: 'Rules.', retiredAt: null, createdAt: '2026-11-07T12:00:00.000Z' };
const member = { id: 'member', firstName: 'Alex', lastName: 'Example', dateOfBirth: '1990-01-02', revision: 1 };
/** The served signing page in one language, its form filled in and submitted; the signature uploads and signing is answered with `refused`. */
function refusedSignature(language: 'en' | 'pt-BR', purpose: 'sign_waiver' | 'onboarding', refused: AppError) {
  const f = fixture(purpose); vi.useRealTimers(); f.location.href = 'https://gym.test/l/token';
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as unknown as CanvasRenderingContext2D);
  const t = createTranslator(locales[language] ?? {});
  const data = purpose === 'sign_waiver' ? { purpose, member, templates: [template], signatures: [] }
    : { purpose, members: [member], templates: [template], signatures: [], paymentMethods: [] };
  document.body.innerHTML = new DOMParser().parseFromString(linkPage({ data, now: new Date('2026-12-01T12:00:00Z'), timezone: 'UTC', language, t }), 'text/html').body.innerHTML;
  f.fetch.mockImplementation(async url => url.endsWith('/signature-images')
    ? Response.json({ data: { signatureImageKey: 'key', signatureImageHash: 'hash' } })
    : Response.json(errorResponse(refused, 'request'), { status: refused.status }));
  const form = document.querySelector<HTMLFormElement>('form[data-waiver]')!, feedback = document.getElementById('feedback')!;
  form.querySelector<HTMLInputElement>('[name="name"]')!.value = 'Pat\tPayer';
  form.querySelector<HTMLInputElement>('[name="consent"]')!.checked = true;
  Object.defineProperty(form.querySelector('[name="image"]')!, 'files', { value: [new File(['png'], 'signature.png', { type: 'image/png' })] });
  linkBrowser(); form.requestSubmit();
  const settled = () => vi.waitFor(() => expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false));
  // What the live region is given after "busy": a screen reader announces each write.
  const written: (string | null)[] = [];
  new MutationObserver(() => written.push(feedback.textContent)).observe(feedback, { childList: true });
  return { ...f, form, feedback, written, settled, text: (key: string) => t('public/links:' + key) };
}
/** The waiver service's own refusal of a signer, worded as a request in `language` gets it. */
const waiverRefusal = (key: 'signerDetails' | 'guardian', language: string) => new AppError('invalid_request',
  withLocale({ language, formattingLocale: language }, () => waiverValidation(key)));

it.each([['en', 'en', 'sign_waiver'], ['pt-BR', 'pt-BR', 'onboarding'], ['pt-BR', 'en', 'sign_waiver']] as const)(
  'names the signer fields when a %s page gets the %s refusal of them (%s)', async (language, answered, purpose) => {
  const page = refusedSignature(language, purpose, waiverRefusal('signerDetails', answered));
  await page.settled();
  expect(page.feedback.textContent).toBe(page.text('signerRefused'));
  expect(page.fetch).toHaveBeenCalledTimes(2);
  expect(page.written).toEqual([page.text('signerRefused')]);
  expect(scrolled.mock.contexts).toEqual([page.feedback]);
});
// The page offered "self" when it was drawn, and the member's birth date was corrected before the signature arrived.
it.each([['en', 'en', 'sign_waiver'], ['pt-BR', 'pt-BR', 'onboarding'], ['pt-BR', 'en', 'sign_waiver'], ['en', 'pt-BR', 'onboarding']] as const)(
  'asks for a parent or guardian when a %s page gets the %s refusal of a self signature (%s)', async (language, answered, purpose) => {
  const page = refusedSignature(language, purpose, waiverRefusal('guardian', answered));
  await page.settled();
  expect(page.text('guardianRequired')).not.toBe('public/links:guardianRequired');
  expect(page.feedback.textContent).toBe(page.text('guardianRequired'));
  expect(page.written).toEqual([page.text('guardianRequired')]);
  expect(scrolled.mock.contexts).toEqual([page.feedback]);
  // The message names the question and the answer the form shows.
  expect(page.feedback.textContent).toContain(page.text('signerKind'));
  expect(page.feedback.textContent).toContain(page.text('guardianOption'));
  expect(page.form.querySelector('option[value="guardian"]')?.textContent).toBe(page.text('guardianOption'));
});
it('keeps the generic message for any other refused signature, and brings it into view too', async () => {
  const page = refusedSignature('en', 'sign_waiver', new AppError('invalid_request', 'The request is invalid.'));
  await page.settled();
  // The page was rendered without the gym's contact details, so it says to ask there.
  expect(page.feedback.textContent).toBe(page.text('failedInPerson'));
  expect(scrolled.mock.contexts).toEqual([page.feedback]);
});
it('stays where it is when a signature is accepted and the page loads again', async () => {
  const page = refusedSignature('en', 'sign_waiver', new AppError('invalid_request', 'The request is invalid.'));
  page.fetch.mockImplementation(async (url, init) => init?.method !== 'POST' ? new Response('<body data-state=""></body>')
    : Response.json({ data: url.endsWith('/signature-images') ? { signatureImageKey: 'key', signatureImageHash: 'hash' } : {} }));
  await vi.waitFor(() => expect(page.location.reload).toHaveBeenCalled());
  await page.settled();
  expect(scrolled).not.toHaveBeenCalled();
});
