// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AppError, createTranslator, errorResponse } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { TestClock } from '../../core/clock.js';
import { fieldScript, publicBrowserScript } from './browser.js';
import { fieldErrorClass, intakePage } from './page.js';
import { joinFormPage } from './join.page.js';
import { privatesPage } from './privates.page.js';

// jsdom can't load the server modules that read files, and neither value matters here.
vi.mock('../../core/cloudflare-ranges.js', () => ({ cloudflareRanges: [] }));
vi.mock('../../areas/health/version.js', () => ({ runningVersion: () => ({ version: '0.4.0', commit: 'test' }) }));
const { createJoinService } = await import('./join.service.js');
const { joinBrowserScript } = await import('./join.browser.js');
const { privatesBrowserScript } = await import('./privates.browser.js');

const t = createTranslator(locales.en ?? {});
const text = (key: string) => t('public/pages:' + key);
const gym = { name: 'Academy', revision: 1, logoKey: null, primaryColor: null };
const template = { id: '0190a0a0-0000-7000-8000-000000000001', name: 'Terms', version: 1, kind: 'waiver' as const, body: 'Rules.', retiredAt: null, createdAt: '2026-11-07T12:00:00.000Z' };
const plan = { id: '0190a0a0-0000-7000-8000-000000000002', name: 'Training', amountCents: 10000, currency: 'USD', interval: 'monthly' as const, plusTax: false, signupFeeCents: 0, trialDays: 0, commitmentMonths: null, revision: 1 };
const lessonType = { id: 'lesson', name: 'Private', description: null, durationMinutes: 60,
  instructors: [{ instructorId: 'coach', displayName: 'Coach', amountCents: 5000, currency: 'USD', price: '$50.00' }] };

const trialHtml = () => intakePage({ gym, t, kind: 'trial', dropInFee: null });
const dropInHtml = () => intakePage({ gym, t, kind: 'drop-in', dropInFee: null, templates: [template] });
const joinHtml = () => String(joinFormPage({ gym, t, plan, count: 1, templates: [template] }));
const privatesHtml = () => privatesPage({ gym, t, templates: [], options: { state: 'open', timezone: 'UTC', from: '2026-12-01', to: '2026-12-31',
  lessonTypes: [lessonType], pay: ['gym'], waiversRequired: false } });

type Answer = { status: number; body: unknown };
/** Renders a page, runs its served script against it and answers every post with `answer`. */
function load(html: string, script: string, answer: (path: string, body: unknown) => Answer | Promise<Answer> = () => ({ status: 200, body: { data: [] } })) {
  document.documentElement.innerHTML = html;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: '' } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,aW1hZ2U=');
  const posts: string[] = [], sent: { waivers?: { signer: unknown }[] }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== 'POST') return Response.json({ data: [{ startsAt: '2026-12-01T10:00:00.000Z', instructors: lessonType.instructors }] });
    posts.push(path);
    sent.push(JSON.parse(init.body!) as (typeof sent)[number]);
    const { status, body } = await answer(path, sent.at(-1));
    return Response.json(body, { status });
  }));
  const assign = vi.fn();
  new Function('window', script)({ location: { assign } });
  return { posts, sent, assign };
}
const form = () => document.querySelector<HTMLFormElement>('[data-public-form], [data-join-form], [data-privates-form]')!;
const control = (name: string) => form().querySelector<HTMLInputElement>(`[name="${name}"]`)!;
const fill = (values: Record<string, string>) => { for (const [name, value] of Object.entries(values)) control(name).value = value; };
const draw = () => {
  const pad = form().querySelector('canvas')!;
  pad.setPointerCapture = () => {};
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) pad.dispatchEvent(new MouseEvent(type, { bubbles: true }));
};
const submit = () => form().requestSubmit();
const feedback = () => document.getElementById('feedback')!.textContent;
const marked = () => [...form().querySelectorAll('[aria-invalid="true"]')].map(element => element.getAttribute('name'));
/** The message a wrong field's `aria-describedby` names. */
const said = (name: string) => {
  const id = control(name).getAttribute('aria-describedby')?.split(' ').at(-1);
  return id ? document.getElementById(id)?.textContent : undefined;
};
const settled = () => vi.waitFor(() => expect(form().querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false));
const refusal = (details?: Record<string, string[]>, message = 'The request is invalid.'): Answer =>
  ({ status: 400, body: { error: { code: 'invalid_request', message, ...(details ? { details } : {}) } } });

const person = { firstName: 'New', lastName: 'Visitor', dateOfBirth: '1990-01-02', contactName: 'Alex Contact', email: 'visitor@example.invalid' };
const joiner = { contactName: 'Ann Lee', email: 'ann@example.invalid', 'member-0-firstName': 'Ann', 'member-0-lastName': 'Lee',
  'member-0-dateOfBirth': '1990-01-02', 'waiver-0-0-name': 'Ann Lee' };
const joinReady = () => { fill(joiner); control('waiver-0-0-consent').checked = true; draw(); };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.documentElement.innerHTML = ''; });

describe('the server marks only the optional fields, without the script', () => {
  /** The text of the label that names a field, without its choices or the field itself. */
  const label = (html: string, name: string) => {
    document.documentElement.innerHTML = html;
    const field = control(name), element = field.closest('label') ?? form().querySelector(`label[for="${field.id}"]`)!;
    return [...element.childNodes].filter(node => node.nodeName !== 'INPUT' && node.nodeName !== 'SELECT').map(node => node.textContent).join('');
  };
  /** A field that must be filled in says so to the browser, and its label carries no mark. */
  const required = (html: () => string, name: string) => {
    expect(label(html(), name), name).not.toMatch(/\((required|optional)\)/);
    expect(control(name).required, name).toBe(true);
  };
  it.each([['trial', trialHtml], ['drop-in', dropInHtml]])('on the %s form', (_kind, html) => {
    for (const name of ['firstName', 'lastName', 'dateOfBirth', 'contactName', 'email']) required(html, name);
    for (const name of ['phoneCountry', 'phone']) expect(label(html(), name), name).toContain('(optional)');
  });
  it('on the join form', () => {
    for (const name of ['contactName', 'email', 'member-0-firstName', 'member-0-lastName', 'member-0-dateOfBirth', 'waiver-0-0-name', 'waiver-0-0-consent']) required(joinHtml, name);
    expect(label(joinHtml(), 'waiver-0-0-kind')).toBe('Who is signing?');
    for (const name of ['phoneCountry', 'phone', 'smsNoticesConsent', 'smsAnnouncementsConsent', 'code']) expect(label(joinHtml(), name), name).toContain('(optional)');
    expect(label(joinHtml(), 'waiver-0-0-relationship')).toContain('(required for guardians)');
    expect(label(joinHtml(), 'waiver-0-0-image')).toBe('Or choose a PNG (up to 256 KB)');
  });
  it('on the private lesson form', () => {
    for (const name of ['lessonTypeId', 'date', 'contactName', 'email', 'firstName', 'lastName', 'dateOfBirth']) required(privatesHtml, name);
    for (const name of ['phoneCountry', 'phone']) expect(label(privatesHtml(), name), name).toContain('(optional)');
    expect(privatesHtml()).not.toContain('(required)');
  });
  it('under the same names on every form', () => {
    for (const [html, prefix] of [[trialHtml, ''], [privatesHtml, ''], [joinHtml, 'member-0-']] as const) {
      expect(['firstName', 'lastName', 'dateOfBirth'].map(name => label(html(), prefix + name))).toEqual(['First name', 'Last name', 'Date of birth']);
      expect(['contactName', 'email', 'phone'].map(name => label(html(), name))).toEqual(['Contact or parent/guardian name', 'Email', 'Phone (optional)']);
    }
    // Without a fieldset to say whose name is asked for, headings do.
    expect(trialHtml().toString()).toMatch(/Who will be training<\/h2>.*name="firstName".*Contact details<\/h2>.*name="contactName"/s);
  });
});

describe('the line above the button', () => {
  const refusedLook = () => document.getElementById('feedback')!.hasAttribute('data-refused');
  it('looks like an error for a refusal only', async () => {
    let answer: ((value: Answer) => void) | undefined;
    load(trialHtml(), publicBrowserScript, () => new Promise<Answer>(resolve => { answer = resolve; }));
    expect(refusedLook()).toBe(false);
    submit();
    expect(feedback()).toBe(`${text('fixFields')} ${['firstName', 'lastName', 'dateOfBirth', 'contactName', 'email'].map(text).join(', ')}`);
    expect(refusedLook()).toBe(true);
    fill(person);
    submit();
    // Sending is no refusal.
    expect(feedback()).toBe(text('busy'));
    expect(refusedLook()).toBe(false);
    await vi.waitFor(() => expect(answer).toBeDefined());
    answer!({ status: 500, body: {} });
    await settled();
    expect(feedback()).toBe(text('failedInPerson'));
    expect(refusedLook()).toBe(true);
  });
});

describe('the browser check before posting', () => {
  it('holds the server email rule', () => {
    expect(fieldScript).toContain('/' + z.regexes.email.source + '/');
  });

  it.each(['visitor', 'visitor@example', 'a..b@example.com'])('marks and describes the invalid email %s, keeps the other values and posts nothing', email => {
    const page = load(trialHtml(), publicBrowserScript);
    fill({ ...person, email, phone: '555 0100' });
    submit();
    expect(marked()).toEqual(['email']);
    expect(said('email')).toBe(text('fieldEmail'));
    expect(document.getElementById('email-error')!.className).toBe(fieldErrorClass);
    expect(control('email').closest('label')!.nextElementSibling!.id).toBe('email-error');
    expect(document.activeElement).toBe(control('email'));
    expect(feedback()).toBe(text('fixFields') + ' ' + text('email'));
    expect(['firstName', 'lastName', 'contactName', 'phone', 'email'].map(name => control(name).value)).toEqual(['New', 'Visitor', 'Alex Contact', '555 0100', email]);
    expect(page.posts).toEqual([]);
  });

  it('marks each missing required field in order, then clears a mark once its field is edited', () => {
    const page = load(trialHtml(), publicBrowserScript);
    fill({ ...person, firstName: '   ', contactName: '' });
    submit();
    expect(marked()).toEqual(['firstName', 'contactName']);
    expect(said('firstName')).toBe(text('fieldRequired'));
    expect(document.activeElement).toBe(control('firstName'));
    expect(feedback()).toBe(`${text('fixFields')} ${text('firstName')}, ${text('contactName')}`);
    expect(control('email').value).toBe(person.email);
    expect(page.posts).toEqual([]);
    fill({ firstName: 'New' });
    control('firstName').dispatchEvent(new Event('input', { bubbles: true }));
    expect(marked()).toEqual(['contactName']);
    expect(document.getElementById('firstName-error')).toBeNull();
    expect(control('firstName').hasAttribute('aria-describedby')).toBe(false);
  });

  it('posts once everything is filled in, with the optional fields left empty', async () => {
    const page = load(trialHtml(), publicBrowserScript);
    fill(person);
    submit();
    await vi.waitFor(() => expect(page.assign).toHaveBeenCalledWith('/trial/received'));
    expect(page.posts).toEqual(['/api/public/trial']);
  });

  it('asks for a signature, a consent and a guardian relationship on the drop-in form', () => {
    const page = load(dropInHtml(), publicBrowserScript);
    fill({ ...person, 'waiver-0-kind': 'guardian', 'waiver-0-name': 'Parent' });
    submit();
    expect(marked()).toEqual(['waiver-0-relationship', 'waiver-0-image', 'waiver-0-consent']);
    expect([said('waiver-0-relationship'), said('waiver-0-image'), said('waiver-0-consent')])
      .toEqual([text('fieldRequired'), text('fieldSignature'), text('fieldConsent')]);
    expect(page.posts).toEqual([]);
    draw();
    expect(marked()).toEqual(['waiver-0-relationship', 'waiver-0-consent']);
    control('waiver-0-kind').dispatchEvent(new Event('change', { bubbles: true }));
    expect(marked()).toEqual(['waiver-0-consent']);
  });

  it('keeps the join form code help beside a mark on the code, and puts it back', async () => {
    load(joinHtml(), joinBrowserScript, () => refusal({ reason: ['code_refused'] }));
    joinReady(); fill({ code: 'NOPE' });
    submit();
    await settled();
    expect(marked()).toEqual(['code']);
    expect(control('code').getAttribute('aria-describedby')).toBe('code-help code-error');
    expect(feedback()).toBe(t('public/join:codeRefused'));
    control('code').dispatchEvent(new Event('input', { bubbles: true }));
    expect(control('code').getAttribute('aria-describedby')).toBe('code-help');
  });

  it('asks the private lesson form for a time', async () => {
    const page = load(privatesHtml(), privatesBrowserScript);
    await vi.waitFor(() => expect(form().querySelector('input[name=slot]')).not.toBeNull());
    fill({ ...person, email: 'nope' });
    submit();
    expect(marked()).toEqual(['slot', 'email']);
    expect(said('slot')).toBe(t('public/privates:chooseTime'));
    expect(said('email')).toBe(text('fieldEmail'));
    expect(feedback()).toBe(`${text('fixFields')} ${t('public/privates:times')}, ${t('public/privates:email')}`);
    expect(page.posts).toEqual([]);
  });

  it('drops the mark on the times when other times load', async () => {
    load(privatesHtml(), privatesBrowserScript);
    await vi.waitFor(() => expect(form().querySelector('input[name=slot]')).not.toBeNull());
    fill(person);
    submit();
    expect(marked()).toEqual(['slot']);
    fill({ date: '2026-12-02' });
    control('date').dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.getElementById('slot-error')).toBeNull();
    await vi.waitFor(() => expect(form().querySelector('input[name=slot]')).not.toBeNull());
    expect(marked()).toEqual([]);
  });

  it('clears the marks of the join fields the contact name fills in', () => {
    load(joinHtml(), joinBrowserScript);
    submit();
    const type = (name: string) => { fill({ contactName: name }); control('contactName').dispatchEvent(new Event('input', { bubbles: true })); };
    type('Ann');
    expect(marked()).toEqual(['email', 'member-0-lastName', 'member-0-dateOfBirth', 'waiver-0-0-image', 'waiver-0-0-consent']);
    type('Ann Lee');
    expect(marked()).toEqual(['email', 'member-0-dateOfBirth', 'waiver-0-0-image', 'waiver-0-0-consent']);
    expect(document.getElementById('member-0-lastName-error')).toBeNull();
  });

  const privatesSigningHtml = () => privatesPage({ gym, t, templates: [template], options: { state: 'open', timezone: 'UTC', from: '2026-12-01', to: '2026-12-31',
    lessonTypes: [lessonType], pay: ['gym'], waiversRequired: true } });
  const images = { data: [{ templateId: template.id, templateVersion: 1, signatureImageKey: 'key', signatureImageHash: 'hash' }] };

  it.each([
    ['drop-in', 'name of only spaces', dropInHtml, publicBrowserScript, { kind: 'self', name: 'New Visitor' }, 'waiver-0-name', '/api/public/drop-in', '/drop-in/received'],
    ['drop-in', 'empty guardian relationship', dropInHtml, publicBrowserScript, { kind: 'guardian', name: 'Parent', relationship: 'Mother' }, 'waiver-0-relationship',
      '/api/public/drop-in', '/drop-in/received'],
    ['private lesson', 'name of only spaces', privatesSigningHtml, privatesBrowserScript, { kind: 'self', name: 'New Visitor' }, 'waiver-0-name',
      '/api/public/privates/bookings', '/privates/return'],
  ])('on the %s form marks a signer %s, then posts the signer once it is filled in', async (kind, _case, html, script, signer, blank, post, done) => {
    const page = load(html(), script, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : { data: { status: 'received', checkoutUrl: null } } }));
    if (kind === 'private lesson') {
      await vi.waitFor(() => expect(form().querySelector('input[name=slot]')).not.toBeNull());
      control('slot').checked = true;
    }
    fill({ ...person, 'waiver-0-kind': signer.kind, 'waiver-0-name': signer.name, 'waiver-0-relationship': 'relationship' in signer ? signer.relationship! : '' });
    const filled = control(blank).value;
    fill({ [blank]: '  ' });
    control('waiver-0-consent').checked = true; draw();
    submit();
    expect(marked()).toEqual([blank]);
    expect(page.posts).toEqual([]);
    fill({ [blank]: filled });
    control(blank).dispatchEvent(new Event('input', { bubbles: true }));
    submit();
    await vi.waitFor(() => expect(page.assign).toHaveBeenCalledWith(done));
    expect(page.posts).toEqual(['/drop-in/signatures', post]);
    expect(page.sent[1]!.waivers!.map(waiver => waiver.signer)).toEqual([signer]);
  });
});

describe('a refused post', () => {
  it('marks the fields a trial refusal names, keeps what was typed and moves to the first', async () => {
    load(trialHtml(), publicBrowserScript, () => refusal({ fields: ['member.dateOfBirth', 'contact.email'] }));
    fill(person);
    submit();
    await settled();
    expect(marked()).toEqual(['dateOfBirth', 'email']);
    expect(said('dateOfBirth')).toBe(text('fieldBirthDate'));
    expect(said('email')).toBe(text('fieldEmail'));
    expect(document.activeElement).toBe(control('dateOfBirth'));
    expect(feedback()).toBe(`${text('fixFields')} ${text('dateOfBirth')}, ${text('email')}`);
    expect(control('email').value).toBe(person.email);
  });

  it('takes over the messages of a native post the server refused, and removes them as their fields change', () => {
    const { posts } = load(intakePage({ gym, t, kind: 'trial', dropInFee: null, refused: { values: person,
      problems: new Map([['dateOfBirth', 'fieldBirthDate'], ['email', 'fieldEmail']]) } }), publicBrowserScript);
    expect(marked()).toEqual(['dateOfBirth', 'email']);
    expect(said('email')).toBe(text('fieldEmail'));
    control('email').dispatchEvent(new Event('input', { bubbles: true }));
    expect(marked()).toEqual(['dateOfBirth']);
    expect(document.getElementById('email-error')).toBeNull();
    expect(control('email').hasAttribute('aria-describedby')).toBe(false);
    control('firstName').value = '';
    submit();
    expect(marked()).toEqual(['firstName']);
    expect(document.querySelector('[data-refused-summary]')).toBeNull();
    expect(document.getElementById('dateOfBirth-error')).toBeNull();
    expect(posts).toEqual([]);
  });

  it.each([['no details', undefined], ['no field on this form', { fields: ['honeypot', 'planId'] }]])('shows the generic message for a 400 with %s', async (_case, details) => {
    load(trialHtml(), publicBrowserScript, () => refusal(details));
    fill(person);
    submit();
    await settled();
    expect(marked()).toEqual([]);
    // This gym published no contact details, so the message says to ask there.
    expect(feedback()).toBe(text('failedInPerson'));
  });

  it('keeps the guardian summary and marks who is signing', async () => {
    load(dropInHtml(), publicBrowserScript, () => refusal({ fields: ['signers.0'] }, 'A guardian must sign for this member'));
    fill({ ...person, 'waiver-0-name': 'New Visitor' }); control('waiver-0-consent').checked = true; draw();
    submit();
    await settled();
    expect(marked()).toEqual(['waiver-0-kind']);
    expect(said('waiver-0-kind')).toBe(text('fieldGuardian'));
    expect(feedback()).toBe(text('guardianRequired'));
  });

  it('marks the join fields its service names', async () => {
    load(joinHtml(), joinBrowserScript, () => refusal({ fields: ['contact.email', 'members.0.member.dateOfBirth', 'members.0.signatures.0.signer'] }));
    joinReady();
    submit();
    await settled();
    expect(marked()).toEqual(['email', 'member-0-dateOfBirth', 'waiver-0-0-kind']);
    expect([said('member-0-dateOfBirth'), said('waiver-0-0-kind')]).toEqual([text('fieldBirthDate'), text('fieldGuardian')]);
    expect(feedback()).toBe(`${text('fixFields')} Email, Person 1: Date of birth, Person 1: Terms: Who is signing?`);
  });

  it.each(['contactName', 'member-0-firstName', 'member-0-lastName'])('names a join %s of only spaces and posts nothing', name => {
    const page = load(joinHtml(), joinBrowserScript);
    joinReady(); fill({ [name]: '   ' });
    submit();
    expect(marked()).toEqual([name]);
    expect(said(name)).toBe(text('fieldRequired'));
    expect(feedback()).toBe(`${text('fixFields')} ${control(name).dataset.label}`);
    expect(page.posts).toEqual([]);
  });

  // The join service checks the applicant and signers before it uses anything else, so its own refusal needs no database
  // and none of its other collaborators.
  // The address a demo install refuses for a login: another sandbox's seeded one.
  const refusedAddress = 'owner.00000000-0000-7000-8000-000000000002@example.invalid';
  const joins = createJoinService({ clock: new TestClock('2026-12-01T12:00:00Z'), scope: async () => { throw new Error('no database'); },
    accounts: { refusesAddress: (_gymId: string, email: string) => email === refusedAddress } } as unknown as Parameters<typeof createJoinService>[0]);
  const admitted = { data: [[{ templateId: template.id, templateVersion: 1, signatureImageKey: 'key', signatureImageHash: 'a'.repeat(64) }]] };

  it.each<[string, Record<string, string>, string, string, string]>([
    ['a member under 18 left on self', { 'member-0-dateOfBirth': '2016-05-06' }, 'waiver-0-0-kind', 'fieldGuardian', '/join/signatures'],
    ['a member under 18 left on self, at the submission', { 'member-0-dateOfBirth': '2016-05-06' }, 'waiver-0-0-kind', 'fieldGuardian', '/api/public/join'],
    ['a signer name with a tab', { 'waiver-0-0-name': 'Ann\tLee' }, 'waiver-0-0-name', 'fieldInvalid', '/join/signatures'],
    ['a relationship with a direction override', { 'waiver-0-0-kind': 'guardian', 'waiver-0-0-relationship': 'Mo\u{202E}ther' }, 'waiver-0-0-relationship',
      'fieldInvalid', '/join/signatures'],
    ['an applicant name with a tab, and no signer field', { contactName: 'Ann\tLee' }, 'contactName', 'fieldInvalid', '/join/signatures'],
    // The email field's own invalid-address message, as for any other address it can't take.
    ['an address the gym refuses for a login', { email: refusedAddress }, 'email', 'fieldEmail', '/join/signatures'],
    ['an address the gym refuses for a login, at the submission', { email: refusedAddress }, 'email', 'fieldEmail', '/api/public/join'],
  ])('names the field of the join service\'s refusal of %s', async (_case, values, name, key, refusedAt) => {
    const page = load(joinHtml(), joinBrowserScript, async (path, body) => {
      if (path !== refusedAt) return { status: 200, body: admitted };
      const error: unknown = await (path === '/join/signatures' ? joins.admit('gym', body, 'UTC') : joins.join('gym', body, 'UTC', 'test'))
        .then(() => null, (thrown: unknown) => thrown);
      if (!(error instanceof AppError)) throw new Error('The join service did not refuse', { cause: error });
      return { status: error.status, body: errorResponse(error, 'request') };
    });
    joinReady(); fill(values);
    submit();
    await settled();
    expect(page.posts.at(-1)).toBe(refusedAt);
    expect(marked()).toEqual([name]);
    expect(said(name)).toBe(text(key));
    expect(feedback()).toBe(`${text('fixFields')} ${control(name).dataset.label}`);
    expect(control(name).value).toBe(values[name] ?? 'self');
  });

  it('marks the join phone a text consent needs', async () => {
    load(joinHtml(), joinBrowserScript, () => refusal({ reason: ['sms_phone_required'] }));
    joinReady(); control('smsNoticesConsent').checked = true;
    submit();
    await settled();
    expect(marked()).toEqual(['phone']);
    expect(feedback()).toBe(t('public/join:smsPhoneRequired'));
  });

  it('marks the private lesson fields a refused booking names', async () => {
    const page = load(privatesHtml(), privatesBrowserScript, () => refusal({ fields: ['member.firstName', 'contact.name'] }));
    await vi.waitFor(() => expect(form().querySelector('input[name=slot]')).not.toBeNull());
    fill(person); control('slot').checked = true;
    submit();
    await vi.waitFor(() => expect(marked()).toEqual(['contactName', 'firstName']));
    expect(page.posts).toEqual(['/api/public/privates/bookings']);
    expect(said('firstName')).toBe(text('fieldInvalid'));
  });
});
