// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { publicBrowserScript } from './browser.js';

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

/** Runs the served script against a minimal two-waiver drop-in page and returns its submit handler and posts. */
function load(values: Record<string, string>, answers: ((path: string) => { status: number; body: unknown })) {
  const pads = [canvas(), canvas()];
  const waivers = pads.map((pad, i) => ({ dataset: { template: 'template-' + i, version: '1' }, querySelector: () => pad.pad }));
  const submit = { disabled: false }, feedback = { textContent: '' };
  let onSubmit: Listener | undefined;
  const form = { dataset: { publicForm: 'drop-in' }, reportValidity: () => true,
    querySelector: (selector: string) => selector === 'button[type=submit]' ? submit : null,
    querySelectorAll: (selector: string) => selector === 'canvas' ? pads.map(pad => pad.pad) : selector === '[data-waiver]' ? waivers : [],
    addEventListener: (_name: string, listener: Listener) => { onSubmit = listener; } };
  // Each hidden message span answers with its own key, so the feedback shows which message the script chose.
  const document = { querySelector: (selector: string) => selector === '[data-public-form]' ? form
    : /^\[data-message="(\w+)"\]$/.exec(selector) ? { textContent: /^\[data-message="(\w+)"\]$/.exec(selector)![1] } : null, getElementById: () => feedback };
  class FormData { get(name: string) { return values[name] ?? null; } }
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (path: string, init: { body: string }) => {
    posts.push({ path, body: JSON.parse(init.body) as Record<string, unknown> });
    const { status, body } = answers(path);
    return Response.json(body, { status });
  });
  const assign = vi.fn();
  new Function('document', 'window', 'fetch', 'FormData', publicBrowserScript)(document, { location: { assign } }, fetch, FormData);
  for (const pad of pads) pad.draw();
  return { posts, assign, feedback, submit: () => onSubmit!({ preventDefault() {} }) };
}

const visitor = { contactName: 'Alex Contact', email: 'visitor@example.invalid', firstName: 'New', lastName: 'Visitor', dateOfBirth: '1990-01-02', honeypot: '',
  'waiver-0-kind': 'self', 'waiver-0-name': 'New Visitor', 'waiver-1-kind': 'guardian', 'waiver-1-name': 'Parent', 'waiver-1-relationship': 'Mother' };
const images = { data: [0, 1].map(i => ({ templateId: 'template-' + i, templateVersion: 1, signatureImageKey: 'key-' + i, signatureImageHash: 'hash-' + i })) };
const signers = [{ kind: 'self', name: 'New Visitor' }, { kind: 'guardian', name: 'Parent', relationship: 'Mother' }];

describe('the browser drop-in script', () => {
  it('sends the signers with the admission, in waiver order, and the same signers with the drop-in', async () => {
    const page = load(visitor, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : { data: { status: 'received' } } }));
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/drop-in']);
    expect(page.posts[0]!.body.signers).toEqual(signers);
    expect((page.posts[0]!.body.signatures as { templateId: string }[]).map(s => s.templateId)).toEqual(['template-0', 'template-1']);
    expect((page.posts[1]!.body.waivers as { signer: unknown }[]).map(w => w.signer)).toEqual(signers);
    expect(page.assign).toHaveBeenCalledWith('/drop-in/received');
  });
  it('reuses the admission it has when only a signer changes', async () => {
    const values: Record<string, string> = { ...visitor };
    let dropIns = 0;
    const page = load(values, path => path === '/drop-in/signatures' ? { status: 200, body: images }
      : dropIns++ === 0 ? { status: 400, body: { error: { code: 'invalid_request' } } } : { status: 200, body: { data: { status: 'received' } } });
    await page.submit();
    expect(page.assign).not.toHaveBeenCalled();
    values['waiver-0-name'] = 'Corrected Visitor';
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/drop-in', '/api/public/drop-in']);
    expect((page.posts[2]!.body.waivers as { signer: unknown }[])[0]).toMatchObject({ signer: { kind: 'self', name: 'Corrected Visitor' } });
    expect(page.assign).toHaveBeenCalledWith('/drop-in/received');
  });
  it.each([
    ['Invalid signer', 'signerRefused'],
    ["Check the signer's name and relationship.", 'signerRefused'],
    ['A guardian must sign for this member', 'guardianRequired'],
    ['Invalid request', 'failed'],
  ])('shows the message for an admission refused with %s', async (said, key) => {
    const page = load(visitor, () => ({ status: 400, body: { error: { code: 'invalid_request', message: said } } }));
    await page.submit();
    expect(page.feedback.textContent).toBe(key);
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures']);
  });
  it('names the guardian rule when the drop-in refuses a signer after the admission', async () => {
    const page = load(visitor, path => path === '/drop-in/signatures' ? { status: 200, body: images }
      : { status: 400, body: { error: { code: 'invalid_request', message: 'A guardian must sign for this member' } } });
    await page.submit();
    expect(page.feedback.textContent).toBe('guardianRequired');
  });
  it.each([
    ['an empty guardian relationship', { 'waiver-1-relationship': '' }],
    ['a guardian relationship of only spaces', { 'waiver-1-relationship': '   ' }],
    ['a signer name of only spaces', { 'waiver-0-name': '  ' }],
  ])('names the signer fields for %s and posts nothing', async (_case, blank) => {
    const page = load({ ...visitor, ...blank }, () => ({ status: 200, body: images }));
    await page.submit();
    expect(page.feedback.textContent).toBe('signerRefused');
    expect(page.posts).toEqual([]);
  });
  it('posts once the blank relationship is filled in', async () => {
    const values: Record<string, string> = { ...visitor, 'waiver-1-relationship': '' };
    const page = load(values, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : { data: { status: 'received' } } }));
    await page.submit();
    expect(page.feedback.textContent).toBe('signerRefused');
    expect(page.posts).toEqual([]);
    values['waiver-1-relationship'] = 'Mother';
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/drop-in']);
    expect(page.assign).toHaveBeenCalledWith('/drop-in/received');
  });
  it('never reads the relationship of a signer signing for themselves', async () => {
    const page = load({ ...visitor, 'waiver-0-relationship': '' }, path => ({ status: 200, body: path === '/drop-in/signatures' ? images : { data: { status: 'received' } } }));
    await page.submit();
    expect(page.posts.map(post => post.path)).toEqual(['/drop-in/signatures', '/api/public/drop-in']);
    expect(page.posts[0]!.body.signers).toEqual(signers);
    expect(page.assign).toHaveBeenCalledWith('/drop-in/received');
  });
  it('still shows the conflict message for a 409', async () => {
    const page = load(visitor, () => ({ status: 409, body: { error: { code: 'conflict', message: 'Changed' } } }));
    await page.submit();
    expect(page.feedback.textContent).toBe('conflict');
  });
});
