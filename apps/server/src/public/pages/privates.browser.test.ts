// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { privatesBrowserScript } from './privates.browser.js';

type Listener = (event?: unknown) => unknown;
/** A signature pad that already holds ink, as one the visitor drew on. */
function canvas() {
  const listeners = new Map<string, Listener>();
  const ctx = { fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} };
  const pad = { width: 10, height: 10, getContext: () => ctx, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    addEventListener: (name: string, listener: Listener) => { listeners.set(name, listener); },
    closest: () => ({ querySelector: () => ({ addEventListener() {} }) }), toDataURL: () => 'data:image/png;base64,aW1hZ2U=' };
  return { pad, draw() { listeners.get('pointerdown')!({ pointerId: 1, clientX: 1, clientY: 1 }); listeners.get('pointermove')!({ clientX: 2, clientY: 2 }); } };
}

/** Runs the served script against a minimal two-waiver booking page and returns its submit handler, reads and posts. */
function load(values: Record<string, string>, answers: ((path: string) => { status: number; body: unknown })) {
  const pads = [canvas(), canvas()];
  const waivers = pads.map((pad, i) => ({ dataset: { template: 'template-' + i, version: '1' }, querySelector: () => pad.pad }));
  const submit = { disabled: true, removeAttribute() {} };
  const element = () => ({ textContent: '', value: '', addEventListener() {}, replaceChildren() {} });
  const elements: Record<string, ReturnType<typeof element>> = { feedback: element(), times: element(),
    lessonType: { ...element(), value: values.lessonTypeId ?? '' }, date: { ...element(), value: '2026-12-01' } };
  let onSubmit: Listener | undefined;
  const form = { dataset: { locale: 'en', timezone: 'UTC' }, reportValidity: () => true,
    querySelector: (selector: string) => selector === '[data-privates-submit]' ? submit : null,
    querySelectorAll: (selector: string) => selector === 'canvas' ? pads.map(pad => pad.pad) : selector === '[data-waiver]' ? waivers : [],
    addEventListener: (_name: string, listener: Listener) => { onSubmit = listener; } };
  // Each hidden message span answers with its own key, so the feedback shows which message the script chose.
  const message = (selector: string) => /^\[data-message="(\w+)"\]$/.exec(selector)?.[1];
  const document = { querySelector: (selector: string) => selector === '[data-privates-form]' ? form
    : message(selector) ? { textContent: message(selector) } : null,
    getElementById: (id: string) => elements[id] ?? null, createElement: () => ({ textContent: '' }) };
  class FormData { get(name: string) { return values[name] ?? null; } }
  const reads: string[] = [], posts: { path: string; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (path: string, init: { method?: string; body?: string }) => {
    if (init.method !== 'POST') { reads.push(path.split('?')[0]!); return Response.json({ data: [] }); }
    posts.push({ path, body: JSON.parse(init.body!) as Record<string, unknown> });
    const { status, body } = answers(path);
    return Response.json(body, { status });
  });
  const assign = vi.fn();
  new Function('document', 'window', 'fetch', 'FormData', privatesBrowserScript)(document, { location: { assign } }, fetch, FormData);
  for (const pad of pads) pad.draw();
  return { reads, posts, assign, feedback: elements.feedback!, submit: () => onSubmit!({ preventDefault() {} }) };
}

const visitor = { contactName: 'Alex Contact', email: 'visitor@example.invalid', firstName: 'New', lastName: 'Visitor', dateOfBirth: '1990-01-02',
  lessonTypeId: 'lesson-type', slot: '2026-12-01T10:00:00.000Z|instructor', pay: 'online', website: '',
  'waiver-0-kind': 'self', 'waiver-0-name': 'New Visitor', 'waiver-1-kind': 'guardian', 'waiver-1-name': 'Parent', 'waiver-1-relationship': 'Mother' };
const images = { data: [0, 1].map(i => ({ templateId: 'template-' + i, templateVersion: 1, signatureImageKey: 'key-' + i, signatureImageHash: 'hash-' + i })) };
const booked = { data: { checkoutUrl: null } };
const signers = [{ kind: 'self', name: 'New Visitor' }, { kind: 'guardian', name: 'Parent', relationship: 'Mother' }];
const waiverSigners = (post: { body: Record<string, unknown> }) => (post.body.waivers as { signer: unknown }[]).map(w => w.signer);

describe('the private lesson booking script', () => {
  it('sends the signers with the admission, in waiver order, and the same signers with the booking', async () => {
    const page = load(visitor, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : booked }));
    await page.submit();
    expect(page.reads).toContain('/api/public/privates/open-times');
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/privates/bookings']);
    expect(page.posts[0]!.body.signers).toEqual(signers);
    expect((page.posts[0]!.body.signatures as { templateId: string }[]).map(s => s.templateId)).toEqual(['template-0', 'template-1']);
    expect(waiverSigners(page.posts[1]!)).toEqual(signers);
    expect(page.posts[1]!.body).toMatchObject({ instructorId: 'instructor', startsAt: '2026-12-01T10:00:00.000Z', lessonTypeId: 'lesson-type' });
    expect(page.assign).toHaveBeenCalledWith('/privates/return');
  });

  it('reuses the admission it has when only a signer changes', async () => {
    const values: Record<string, string> = { ...visitor };
    let bookings = 0;
    const page = load(values, path => path === '/drop-in/signatures' ? { status: 200, body: images }
      : bookings++ === 0 ? { status: 400, body: { error: { code: 'invalid_request' } } } : { status: 201, body: booked });
    await page.submit();
    expect(page.assign).not.toHaveBeenCalled();
    values['waiver-0-name'] = 'Corrected Visitor';
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/privates/bookings', '/api/public/privates/bookings']);
    expect(waiverSigners(page.posts[2]!)).toEqual([{ kind: 'self', name: 'Corrected Visitor' }, signers[1]]);
    // The corrected details are a new request, so the booking isn't refused as a replay of the first.
    expect(page.posts[2]!.body.requestId).not.toBe(page.posts[1]!.body.requestId);
    expect(page.assign).toHaveBeenCalledWith('/privates/return');
  });

  it('asks for a new admission after one was refused for its signers, and books with the corrected signer', async () => {
    const values: Record<string, string> = { ...visitor };
    let admissions = 0;
    const page = load(values, path => path !== '/drop-in/signatures' ? { status: 201, body: booked }
      : admissions++ === 0 ? { status: 400, body: { error: { code: 'invalid_request', message: 'Invalid signer' } } } : { status: 200, body: images });
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures']);
    expect(page.assign).not.toHaveBeenCalled();
    values['waiver-0-name'] = 'Corrected Visitor';
    await page.submit();
    const corrected = [{ kind: 'self', name: 'Corrected Visitor' }, signers[1]];
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/drop-in/signatures', '/api/public/privates/bookings']);
    expect(page.posts[1]!.body.signers).toEqual(corrected);
    expect(waiverSigners(page.posts[2]!)).toEqual(corrected);
    expect(page.assign).toHaveBeenCalledWith('/privates/return');
  });

  it('names the signer fields when the admission refuses a signer', async () => {
    const page = load(visitor, () => ({ status: 400, body: { error: { code: 'invalid_request', message: 'Invalid signer' } } }));
    await page.submit();
    expect(page.feedback.textContent).toBe('signerRefused');
  });

  it.each([
    ['an empty guardian relationship', 'waiver-1-relationship', '', 'Mother'],
    ['a signer name of only spaces', 'waiver-1-name', ' ', 'Parent'],
  ])('names the signer fields for %s, and books once it is filled in', async (_case, field, blank, corrected) => {
    const values: Record<string, string> = { ...visitor, [field]: blank };
    const page = load(values, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : booked }));
    await page.submit();
    expect(page.feedback.textContent).toBe('signerRefused');
    expect(page.posts).toEqual([]);
    values[field] = corrected;
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/privates/bookings']);
    expect(waiverSigners(page.posts[1]!)).toEqual(signers);
  });

  it('names the guardian rule when the booking refuses a signer, and keeps the admission it has', async () => {
    const page = load(visitor, path => path === '/drop-in/signatures' ? { status: 200, body: images }
      : { status: 400, body: { error: { code: 'invalid_request', message: 'A guardian must sign for this member' } } });
    await page.submit();
    expect(page.feedback.textContent).toBe('guardianRequired');
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/privates/bookings', '/api/public/privates/bookings']);
  });
});
