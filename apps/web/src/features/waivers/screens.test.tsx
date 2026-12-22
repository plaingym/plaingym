// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Templates, MemberWaivers } from './screens.js';
import { createWaiversClient, WaiverRequestError, type WaiversClient } from './api.js';
const template = { id: '01900000-0000-7000-8000-000000000001', name: 'Participation', kind: 'waiver', version: 2, body: 'Original text', retiredAt: null, createdAt: '2026-10-24T12:00:00Z' };
function fixture() {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') return Response.json({ error: { code: 'conflict', message: 'Template changed; reload before saving' } }, { status: 409 });
    return Response.json({ data: path.includes('templates') ? [template] : [], pagination: { limit: 20, offset: 0, total: path.includes('templates') ? 1 : 0 } });
  });
  return { fetcher, client: createWaiversClient(fetcher) };
}
function mount(element: React.ReactNode) { return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{element}</QueryClientProvider>); }
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('edits in the shared dialog and preserves the draft on a stale save', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<Templates gymId="gym" manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Edit template' }));
  const dialog = screen.getByRole('dialog'), body = within(dialog).getByLabelText('Agreement text');
  await user.clear(body); await user.type(body, 'Changed terms'); await user.click(within(dialog).getByRole('button', { name: 'Publish version' }));
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Template changed; reload before saving'); expect((body as HTMLTextAreaElement).value).toBe('Changed terms');
  const call = f.fetcher.mock.calls.find(([, init]) => init?.method === 'POST')!;
  expect(JSON.parse(String(call[1]?.body))).toEqual({ name: template.name, kind: 'waiver', body: 'Changed terms', expectedVersion: 2 });
});
it('asks before discarding template edits through the template editor Close button, and keeps the draft when staying', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<Templates gymId="gym" manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Edit template' }));
  const dialog = screen.getByRole('dialog'), form = within(dialog), body = form.getByLabelText('Agreement text');
  await user.clear(body); await user.type(body, 'Changed terms');
  await user.click(form.getAllByRole('button', { name: 'Close' }).at(-1)!);
  expect(form.getByText('Discard your unsaved changes?')).toBeDefined();
  await user.click(form.getByRole('button', { name: 'Keep editing' }));
  expect((body as HTMLTextAreaElement).value).toBe('Changed terms');
  expect(screen.getByRole('dialog')).toBe(dialog);
});
it('closes an unedited template editor at once through Close', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<Templates gymId="gym" manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Edit template' }));
  const dialog = screen.getByRole('dialog');
  await user.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('shows unsigned state and guardian fields after reviewing the exact current text', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={f.client} />);
  expect(await screen.findByText('No signed copies for this member')).toBeTruthy();
  await user.click(await screen.findByRole('button', { name: 'Review and sign' }));
  const dialog = screen.getByRole('dialog'); expect(within(dialog).getByText('Original text')).toBeTruthy();
  expect(dialog.querySelector('canvas')!.classList.contains('bg-white')).toBe(true);
  await user.click(within(dialog).getByLabelText('I am signing as a parent or guardian'));
  expect(within(dialog).getByLabelText('Relationship to member')).toBeTruthy();
  expect(within(dialog).getByLabelText('I have read this text and agree to sign it electronically.').hasAttribute('required')).toBe(true);
});
it('asks before discarding a started signature through the dialog Close button', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Review and sign' }));
  const dialog = screen.getByRole('dialog'), form = within(dialog), signer = form.getByLabelText('Signer’s full name');
  await user.type(signer, 'Daniel Chen');
  await user.click(form.getAllByRole('button', { name: 'Close' }).at(-1)!);
  expect(form.getByText('Discard your unsaved changes?')).toBeDefined();
  await user.click(form.getByRole('button', { name: 'Keep editing' }));
  expect((signer as HTMLInputElement).value).toBe('Daniel Chen');
  expect(screen.getByRole('dialog')).toBe(dialog);
});
it('shows the publication validation message and keeps the unsupported draft editable', async () => {
  const f = fixture(), user = userEvent.setup(), original = f.fetcher.getMockImplementation()!;
  f.fetcher.mockImplementation((url, init) => init?.method === 'POST'
    ? Promise.resolve(Response.json({ error: { code: 'invalid_request', message: 'Unsupported template characters: 🦄 (U+1F984)' } }, { status: 400 }))
    : original(url, init));
  mount(<Templates gymId="gym" manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Edit template' }));
  const body = screen.getByLabelText('Agreement text'); await user.clear(body); await user.type(body, 'Terms 🦄');
  await user.click(screen.getByRole('button', { name: 'Publish version' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Unsupported template characters: 🦄 (U+1F984)');
  expect((body as HTMLTextAreaElement).value).toBe('Terms 🦄');
});
it('keeps configuration and signing actions off read-only views', async () => {
  const f = fixture(); mount(<Templates gymId="gym" manage={false} client={f.client} />);
  await screen.findByText('Participation'); expect(screen.queryByRole('button', { name: 'Edit template' })).toBeNull();
  cleanup(); mount(<MemberWaivers gymId="gym" memberId={template.id} manage={false} client={f.client} />);
  await waitFor(() => expect(screen.getByText(/Participation/)).toBeTruthy());
  expect(screen.queryByRole('button', { name: 'Review and sign' })).toBeNull();
});

const otherId = '01900000-0000-7000-8000-000000000002';
function signedCopy(current = false) {
  const signedTemplate = current ? template : { ...template, id: otherId, name: 'Original participation terms', version: 1 };
  const snapshot = { template: { id: signedTemplate.id, name: signedTemplate.name, version: signedTemplate.version, kind: 'waiver', body: 'Signed original terms' },
    member: { id: template.id, firstName: 'Ava', lastName: 'Chen', dateOfBirth: '2018-01-01' },
    signer: { kind: 'guardian', name: 'Daniel Chen', relationship: 'Parent' }, signedAt: '2026-10-24T01:30:00Z',
    signatureImage: { key: 'gym/signature.png', hash: 'a'.repeat(64) } };
  return { id: otherId, templateId: signedTemplate.id, memberId: template.id, snapshot: JSON.stringify(snapshot), snapshotHash: 'b'.repeat(64),
    signatureImageKey: snapshot.signatureImage.key, signatureImageHash: snapshot.signatureImage.hash, signedAt: '1999-01-01T00:00:00Z' };
}
it('uses snapshot details and gym-local dates, and checks current status outside the history page', async () => {
  const unsigned = { ...template, id: '01900000-0000-7000-8000-000000000003', name: 'New terms', version: 3 };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
    const path = new URL(String(url), 'https://gym.example.test');
    const data = path.pathname.includes('/templates') ? [template, unsigned]
      : path.searchParams.has('templateId') ? (path.searchParams.get('templateId') === template.id ? [signedCopy(true)] : [])
      : path.searchParams.get('offset') === '20' ? [signedCopy(true)] : [signedCopy()];
    return Response.json({ data, pagination: { limit: 20, offset: Number(path.searchParams.get('offset') ?? 0), total: path.pathname.includes('/templates') ? 2 : path.searchParams.has('templateId') ? data.length : 21 } });
  });
  const user = userEvent.setup();
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage timezone="America/Vancouver" locale="fr-CA" client={createWaiversClient(fetcher)} />);
  expect(await screen.findByRole('heading', { name: 'Original participation terms · Version 1' })).toBeTruthy();
  expect(screen.getByText('Guardian signature: Daniel Chen (Parent)')).toBeTruthy();
  const time = document.querySelector('time')!;
  expect(time.dateTime).toBe('2026-10-24T01:30:00Z');
  expect(time.textContent).toBe(new Intl.DateTimeFormat('fr-CA', { timeZone: 'America/Vancouver', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(time.dateTime)));
  expect(time.textContent).toContain('23'); // Previous calendar day in the gym, not the UTC date.
  expect(await screen.findByText('Signed — current version')).toBeTruthy();
  expect(await screen.findByText('Needs a signature')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByRole('heading', { name: 'Participation · Version 2' })).toBeTruthy();
  expect(screen.getByText('Signed — current version')).toBeTruthy();
  expect(screen.getByText('Needs a signature')).toBeTruthy();
});
it('does not count an old signed version as signing the current template', async () => {
  const f = fixture();
  f.fetcher.mockImplementation(async url => {
    const path = new URL(String(url), 'https://gym.example.test');
    const data = path.pathname.includes('/templates') ? [template] : path.searchParams.has('templateId') ? [] : [signedCopy()];
    return Response.json({ data, pagination: { limit: 20, offset: 0, total: data.length } });
  });
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={f.client} />);
  expect(await screen.findByText('Needs a signature')).toBeTruthy();
  expect(screen.queryByText('Signed — current version')).toBeNull();
});
type Snapshot = Record<string, unknown> & { member: Record<string, unknown> };
const newerKeys = (snapshot: Snapshot) => { snapshot.futureField = 'x'; snapshot.member.preferredName = 'Al'; };
const noSigningTime = (snapshot: Snapshot) => { delete snapshot.signedAt; };
const unreadableId = '01900000-0000-7000-8000-000000000004';
/** Mounts the member's waivers with a changed snapshot in the signed list, the current template's status check, or both. */
function mountSnapshots(list: ((snapshot: Snapshot) => void) | ((snapshot: Snapshot) => void)[], status: (snapshot: Snapshot) => void) {
  const changed = (change: (snapshot: Snapshot) => void) => {
    const row = signedCopy(true), snapshot = JSON.parse(row.snapshot) as Snapshot;
    change(snapshot);
    return { ...row, snapshot: JSON.stringify(snapshot) };
  };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
    const path = new URL(String(url), 'https://gym.example.test');
    // A list of changes gives one signed copy each; the copy that lacks its signing time gets its own ID.
    const data = path.pathname.includes('/templates') ? [template] : path.searchParams.has('templateId') ? [changed(status)]
      : [list].flat().map(change => ({ ...changed(change), ...(change === noSigningTime && { id: unreadableId }) }));
    return Response.json({ data, pagination: { limit: 20, offset: 0, total: data.length } });
  });
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={createWaiversClient(fetcher)} />);
  return { fetcher };
}
it('shows and counts a signed copy whose snapshot has keys this version does not know', async () => {
  mountSnapshots(newerKeys, newerKeys);
  expect(await screen.findByRole('heading', { name: 'Participation · Version 2' })).toBeTruthy();
  expect(screen.getByText('Guardian signature: Daniel Chen (Parent)')).toBeTruthy();
  expect(document.querySelector('time')!.dateTime).toBe('2026-10-24T01:30:00Z');
  expect(await screen.findByText('Signed — current version')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
const unreadable = "This signed copy can't be shown here. Reload the page; if it still isn't shown, the stored copy may be damaged.";
it('warns in the row of a signed copy whose snapshot lacks its signing time and keeps the readable copy', async () => {
  mountSnapshots([noSigningTime, newerKeys], newerKeys);
  const row = (await screen.findByText(unreadable)).closest('li')!;
  expect(screen.getByRole('heading', { name: 'Participation · Version 2' })).toBeTruthy();
  expect(within(row).queryByRole('heading')).toBeNull();
  expect(within(row).queryByText(/Participation|signature:|Signer/)).toBeNull();
  expect(row.querySelector('time')!.dateTime).toBe('1999-01-01T00:00:00Z');
  expect(within(row).getByText('b'.repeat(64))).toBeTruthy();
  expect((within(row).getByRole('button', { name: 'Prepare PDF' }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getAllByRole('button', { name: 'Prepare PDF' })).toHaveLength(2);
  expect(await screen.findByText('Signed — current version')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});
it('prepares the PDF of an unreadable signed copy by its own ID', async () => {
  const { fetcher } = mountSnapshots([newerKeys, noSigningTime], newerKeys);
  const answer = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => String(url).endsWith('/pdf')
    ? Response.json({ data: { url: 'https://gym.example.test/signed.pdf', expiresAt: '2026-10-24T12:05:00Z' } })
    : answer(url, init));
  const row = (await screen.findByText(unreadable)).closest('li')!;
  await userEvent.click(within(row).getByRole('button', { name: 'Prepare PDF' }));
  expect((await screen.findByRole('link', { name: 'Download PDF (valid for five minutes)' })).getAttribute('href')).toBe('https://gym.example.test/signed.pdf');
  const calls = fetcher.mock.calls.map(([url]) => String(url)).filter(url => url.endsWith('/pdf'));
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(unreadableId);
});
it('shows the error for a status check snapshot without its signing time, and says the status is unknown until a retry runs', async () => {
  const { fetcher } = mountSnapshots(newerKeys, noSigningTime);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(await screen.findByText("Couldn't check the signature status")).toBeTruthy();
  expect(screen.queryByText('Checking signature status…')).toBeNull();
  expect(screen.queryByText('Signed — current version')).toBeNull();
  const answer = fetcher.getMockImplementation()!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  fetcher.mockImplementation(async (url, init) => {
    if (String(url).includes('templateId')) await held;
    return answer(url, init);
  });
  await userEvent.click(within(screen.getByRole('alert')).getByRole('button'));
  expect(await screen.findByText('Checking signature status…')).toBeTruthy();
  expect(screen.queryByText("Couldn't check the signature status")).toBeNull();
  release();
  expect(await screen.findByText("Couldn't check the signature status")).toBeTruthy();
});
it('shows the renderer busy response next to signed copies', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => String(url).endsWith('/pdf')
    ? Response.json({ error: { code: 'conflict', message: 'PDF renderer busy; retry shortly' } }, { status: 409 })
    : Response.json({ data: String(url).includes('/templates') ? [] : [signedCopy()], pagination: { limit: 20, offset: 0, total: 1 } }));
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={createWaiversClient(fetcher)} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Prepare PDF' }));
  expect((await screen.findByRole('alert')).textContent).toBe('PDF renderer busy; retry shortly');
});
it('shows a full PDF queue\'s 429 as its retry message rather than a generic failure', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => String(url).endsWith('/pdf')
    ? Response.json({ error: { code: 'rate_limited', message: 'PDF processing is busy; please retry shortly', details: { reason: ['busy'] } } },
      { status: 429, headers: { 'Retry-After': '1' } })
    : Response.json({ data: String(url).includes('/templates') ? [] : [signedCopy()], pagination: { limit: 20, offset: 0, total: 1 } }));
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={createWaiversClient(fetcher)} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Prepare PDF' }));
  expect((await screen.findByRole('alert')).textContent).toBe('PDF processing is busy; please retry shortly');
});
it('names each editor help tip with a short noun and puts it right after the label or heading it explains', async () => {
  const f = fixture(), user = userEvent.setup(); mount(<Templates gymId="gym" manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'New template' }));
  const dialog = within(screen.getByRole('dialog'));
  const versions = dialog.getByRole('button', { name: 'More about Versions' });
  expect(versions.parentElement?.previousElementSibling).toBe(dialog.getByRole('heading', { name: 'Versions' }));
  expect(dialog.getByText('Publishing creates a new version.')).toBeDefined();
  await user.selectOptions(dialog.getByLabelText('Document format'), 'pdf');
  const rules = dialog.getByRole('button', { name: 'More about Upload a PDF' });
  expect(rules.parentElement?.previousElementSibling?.textContent).toBe('Upload a PDF');
  expect(rules.parentElement?.previousElementSibling?.tagName).toBe('LABEL');
});
it('shows the uploaded document pages and bytes with English grouping', async () => {
  const installed = Intl.NumberFormat;
  function GermanDefaultNumberFormat(locale?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
    return new installed(locale ?? 'de-DE', options);
  }
  Object.setPrototypeOf(GermanDefaultNumberFormat, installed);
  GermanDefaultNumberFormat.prototype = installed.prototype;
  Object.defineProperty(Intl, 'NumberFormat', { value: GermanDefaultNumberFormat, configurable: true, writable: true });
  try {
    const user = userEvent.setup();
    const client = { call: vi.fn(async () => ({ data: [], pagination: { limit: 20, offset: 0, total: 0 } })),
      uploadDocument: vi.fn(async () => ({ data: { key: 'gym/waiver.pdf', hash: 'a'.repeat(64), pages: 1234, bytes: 123456 } })) } as unknown as WaiversClient;
    mount(<Templates gymId="gym" manage client={client} />);
    await user.click(await screen.findByRole('button', { name: 'New template' }));
    await user.selectOptions(screen.getByLabelText('Document format'), 'pdf');
    await user.upload(screen.getByLabelText('Upload a PDF'), new File(['%PDF-1.7'], 'waiver.pdf', { type: 'application/pdf' }));
    expect((await screen.findByRole('status')).textContent).toContain('Pages: 1,234. Bytes: 123,456.');
  } finally {
    Object.defineProperty(Intl, 'NumberFormat', { value: installed, configurable: true, writable: true });
  }
});
it('shows a full PDF queue\'s 429 on a document upload', async () => {
  const client = createWaiversClient(async () => Response.json({ error: { code: 'rate_limited', message: 'PDF processing is busy; please retry shortly',
    details: { reason: ['busy'] } } }, { status: 429, headers: { 'Retry-After': '1' } }));
  await expect(client.uploadDocument(new File(['%PDF-1.7'], 'waiver.pdf', { type: 'application/pdf' })))
    .rejects.toThrow('PDF processing is busy; please retry shortly');
});
it('uploads the same PDF again after a refusal', async () => {
  const user = userEvent.setup(), pdf = new File(['%PDF-1.7'], 'waiver.pdf', { type: 'application/pdf' });
  const uploadDocument = vi.fn().mockRejectedValueOnce(new WaiverRequestError('The server is busy with other files.'))
    .mockResolvedValue({ data: { key: 'gym/waiver.pdf', hash: 'a'.repeat(64), pages: 2, bytes: 8 } });
  const client = { call: vi.fn(async () => ({ data: [], pagination: { limit: 20, offset: 0, total: 0 } })), uploadDocument } as unknown as WaiversClient;
  mount(<Templates gymId="gym" manage client={client} />);
  await user.click(await screen.findByRole('button', { name: 'New template' }));
  await user.selectOptions(screen.getByLabelText('Document format'), 'pdf');
  await user.upload(screen.getByLabelText('Upload a PDF'), pdf);
  expect((await screen.findByRole('alert')).textContent).toContain('The server is busy with other files.');
  await user.upload(screen.getByLabelText('Upload a PDF'), pdf);
  expect((await screen.findByRole('status')).textContent).toContain('Pages: 2.');
  expect(uploadDocument).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});
it.each([
  [403, 'Uploads are disabled in the demo', 'Uploads are disabled in the demo'],
  [409, 'Template changed; review the current version', 'Template changed; review the current version'],
  [500, 'Private server details', 'Could not sign.'],
])('handles signing status %s without losing the form', async (status, message, expected) => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn(), fillText: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,YQ==');
  const f = fixture(), user = userEvent.setup();
  f.fetcher.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      if (String(url).endsWith('signature-images') && status !== 403) return Response.json({ data: { signatureImageKey: 'gym/signature.png', signatureImageHash: 'a'.repeat(64) } });
      return Response.json({ error: { code: status === 409 ? 'conflict' : status === 403 ? 'forbidden' : 'internal', message } }, { status });
    }
    const data = String(url).includes('/templates') ? [template] : [];
    return Response.json({ data, pagination: { limit: 20, offset: 0, total: data.length } });
  });
  mount(<MemberWaivers gymId="gym" memberId={template.id} manage client={f.client} />);
  await user.click(await screen.findByRole('button', { name: 'Review and sign' }));
  await user.type(screen.getByLabelText('Signer’s full name'), 'Daniel Chen');
  await user.click(screen.getByLabelText('Use my typed name as my signature'));
  await user.click(screen.getByLabelText('I have read this text and agree to sign it electronically.'));
  await user.click(screen.getByRole('button', { name: 'Sign agreement' }));
  expect((await screen.findByRole('alert')).textContent).toContain(expected);
  expect((screen.getByLabelText('Signer’s full name') as HTMLInputElement).value).toBe('Daniel Chen');
  if (status === 500) expect(screen.queryByText(message)).toBeNull();
});
