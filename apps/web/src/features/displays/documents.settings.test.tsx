// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { displayDocumentListResponseSchema } from '@plaingym/shared/contracts';
import { loadLanguage } from '../../lib/i18n.js';
import { DocumentsDisplaySettings } from './documents.settings.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
const images = vi.hoisted(() => ({ prepareImage: vi.fn() }));
vi.mock('../website/images.js', () => images);

const token = 'A'.repeat(43);
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const text = { id: '01936f3e-0000-7000-8000-000000000001', title: 'Our creed', kind: 'text', body: 'Show up.', file: null, position: 0, revision: 1, createdAt: '2026-12-02T18:00:00.000Z' };
const pdf = { id: '01936f3e-0000-7000-8000-000000000002', title: 'House rules', kind: 'pdf', body: '', file: { contentType: 'application/pdf', bytes: 2048, pages: 3 },
  position: 1, revision: 2, createdAt: '2026-12-02T18:00:00.000Z' };
const list = (...documents: unknown[]) => reply(200, { data: documents });
const fileReply = { key: 'gym/displays/documents/01936f3e-0000-7000-8000-000000000009.pdf', hash: 'a'.repeat(64) };
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  for (const method of Object.values(client)) method.mockReset();
  images.prepareImage.mockReset();
  fetcher = vi.fn(async () => new Response(JSON.stringify({ data: { ...fileReply, contentType: 'application/pdf', bytes: 9, pages: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const panel = (link: string | null = token) => render(<DocumentsDisplaySettings token={link} revision={1} onRevision={() => {}} onChanged={() => {}}/>);

describe('the documents panel', () => {
  it('lists the documents in order, each with its address, open link and QR code, and the TV hint', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    panel();
    expect(await screen.findByText('Our creed')).toBeDefined();
    expect(screen.getByText('PDF · 3 pages')).toBeDefined();
    // The TV hint sits behind the heading's help button.
    expect(screen.queryByText(/Some TV browsers can't show PDFs/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More about Documents' }));
    expect(await screen.findByText(/Some TV browsers can't show PDFs/)).toBeDefined();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText(window.location.origin + '/display/' + token + '/documents/' + text.id)).toBeDefined();
    // A PDF's address opens its file, so the screen's own viewer shows it.
    const links = screen.getAllByRole('link', { name: 'Open' }).map((link) => link.getAttribute('href'));
    expect(links).toEqual([window.location.origin + '/display/' + token + '/documents/' + text.id,
      window.location.origin + '/display/' + token + '/documents/' + pdf.id + '/file']);
    expect((screen.getByAltText('QR code of House rules') as HTMLImageElement).src.startsWith('data:image/svg+xml')).toBe(true);
    expect(screen.getByText('2 of 50 documents')).toBeDefined();
    expect((screen.getByRole('button', { name: 'Move Our creed up' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('shows a PDF\'s page count in the page\'s formats', async () => {
    // More pages than the contract lets a document have, so the count needs a separator.
    vi.spyOn(displayDocumentListResponseSchema, 'safeParse').mockImplementation((value) => ({ success: true, data: value as never }));
    client.GET.mockResolvedValue(list({ ...pdf, file: { ...pdf.file, pages: 1234 } }));
    await loadLanguage('pt-BR', 'BR');
    try {
      panel();
      expect(await screen.findByText('PDF · 1.234 páginas')).toBeDefined();
    } finally { await loadLanguage('en'); }
  });
  it('shows no addresses or QR codes while the link is off', async () => {
    client.GET.mockResolvedValue(list(text));
    panel(null);
    expect(await screen.findByText('Our creed')).toBeDefined();
    expect(screen.getByText(/Turn on the display link above/)).toBeDefined();
    expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
    expect(screen.queryByAltText('QR code of Our creed')).toBeNull();
  });
  it('adds a text document', async () => {
    client.GET.mockResolvedValueOnce(list()).mockResolvedValue(list(text));
    client.POST.mockResolvedValue(reply(201, { data: text }));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Title'), 'Our creed');
    await user.type(within(dialog).getByLabelText('Text'), 'Show up.');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledWith('/api/displays/documents', { body: { kind: 'text', title: 'Our creed', body: 'Show up.' } });
    expect(await screen.findByText('Document added.')).toBeDefined();
  });
  it('uploads a PDF, then adds the document naming it', async () => {
    client.GET.mockResolvedValueOnce(list()).mockResolvedValue(list(pdf));
    client.POST.mockResolvedValue(reply(201, { data: pdf }));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = screen.getByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Kind'), 'pdf');
    await user.type(within(dialog).getByLabelText('Title'), 'House rules');
    await user.upload(within(dialog).getByLabelText('File'), new File(['%PDF-1.7'], 'rules.pdf', { type: 'application/pdf' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(fetcher).toHaveBeenCalledWith('/api/displays/document-files', expect.objectContaining({ method: 'POST' }));
    expect(client.POST).toHaveBeenCalledWith('/api/displays/documents', { body: { kind: 'pdf', title: 'House rules', file: fileReply } });
    expect(await screen.findByText('Document added.')).toBeDefined();
  });
  it('refuses a PDF over 10 MiB before uploading it, and shows the server\'s reason for a refused file', async () => {
    client.GET.mockResolvedValue(list());
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = screen.getByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Kind'), 'pdf');
    await user.type(within(dialog).getByLabelText('Title'), 'Rules');
    const big = new File(['x'], 'big.pdf', { type: 'application/pdf' });
    Object.defineProperty(big, 'size', { value: 11 * 1024 * 1024 });
    await user.upload(within(dialog).getByLabelText('File'), big);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('The PDF must be no larger than 10 MiB.')).toBeDefined();
    expect(fetcher).not.toHaveBeenCalled();

    fetcher.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'invalid_request', message: 'The PDF must contain between 1 and 20 pages' } }),
      { status: 400, headers: { 'content-type': 'application/json' } }));
    await user.upload(within(dialog).getByLabelText('File'), new File(['%PDF-1.7'], 'long.pdf', { type: 'application/pdf' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('The PDF must contain between 1 and 20 pages')).toBeDefined();
    expect(client.POST).not.toHaveBeenCalled();
  });
  it.each([
    [400, 'invalid_request', 'tooLarge', 'O arquivo deve ter no máximo 10 MiB.'],
    [429, 'rate_limited', 'busy', 'O servidor está ocupado com outros arquivos. Espere um momento e tente de novo.'],
    [429, 'rate_limited', undefined, 'Muitos arquivos foram enviados no último minuto. Espere um minuto e tente de novo.'],
  ])('words the upload\'s %s %s refusal (%s) in the page\'s language', async (status, code, reason, message) => {
    client.GET.mockResolvedValue(list());
    await loadLanguage('pt-BR');
    try {
      const user = userEvent.setup(); panel();
      await user.click(await screen.findByRole('button', { name: 'Adicionar documento' }));
      const dialog = screen.getByRole('dialog');
      await user.selectOptions(within(dialog).getByLabelText('Formato'), 'pdf');
      await user.type(within(dialog).getByLabelText('Título'), 'Regras');
      fetcher.mockResolvedValue(new Response(JSON.stringify({ error: { code, message: 'An English message', ...(reason ? { details: { reason: [reason] } } : {}) } }),
        { status, headers: { 'content-type': 'application/json' } }));
      await user.upload(within(dialog).getByLabelText('Arquivo'), new File(['%PDF-1.7'], 'rules.pdf', { type: 'application/pdf' }));
      await user.click(within(dialog).getByRole('button', { name: 'Salvar' }));
      expect(await within(dialog).findByText(message)).toBeDefined();
      expect(client.POST).not.toHaveBeenCalled();
    } finally { await loadLanguage('en'); }
  });
  it('redraws an image at up to 3840 px before uploading it', async () => {
    client.GET.mockResolvedValueOnce(list()).mockResolvedValue(list());
    client.POST.mockResolvedValue(reply(201, { data: text }));
    images.prepareImage.mockResolvedValue({ base64: 'Ynl0ZXM=', contentType: 'image/jpeg' });
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = screen.getByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Kind'), 'image');
    await user.type(within(dialog).getByLabelText('Title'), 'Poster');
    const photo = new File(['png'], 'poster.png', { type: 'image/png' });
    await user.upload(within(dialog).getByLabelText('File'), photo);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(images.prepareImage).toHaveBeenCalledWith(photo, 'photo', { size: 3840, maxBytes: 10 * 1024 * 1024 });
    const form = (fetcher.mock.calls[0] as unknown as [string, { body: FormData }])[1].body;
    expect((form.get('file') as File).type).toBe('image/jpeg');
    expect(client.POST).toHaveBeenCalledWith('/api/displays/documents', { body: { kind: 'image', title: 'Poster', file: fileReply } });
  });
  it('edits a document with its revision, keeping a file document\'s file unless a new one is chosen', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.PUT.mockResolvedValue(reply(200, { data: pdf }));
    const user = userEvent.setup(); panel();
    await user.click((await screen.findAllByRole('button', { name: 'Edit' }))[1]!);
    const dialog = screen.getByRole('dialog');
    expect((within(dialog).getByLabelText('Kind') as HTMLSelectElement).disabled).toBe(true);
    await user.clear(within(dialog).getByLabelText('Title'));
    await user.type(within(dialog).getByLabelText('Title'), 'Gym rules');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(fetcher).not.toHaveBeenCalled();
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/documents/{id}', { params: { path: { id: pdf.id } }, body: { kind: 'pdf', title: 'Gym rules', revision: 2 } });
    expect(await screen.findByText('Document saved.')).toBeDefined();
  });
  it('reorders, and deletes only after the confirm', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.PUT.mockResolvedValue(list(pdf, text));
    client.DELETE.mockResolvedValue(reply(200, { data: { id: pdf.id } }));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Move Our creed down' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/document-order', { body: { ids: [pdf.id, text.id] } });
    expect(await screen.findByText('Order saved.')).toBeDefined();
    await user.click(screen.getAllByRole('button', { name: 'Delete' })[1]!);
    expect(client.DELETE).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete the document' }));
    expect(client.DELETE).toHaveBeenCalledWith('/api/displays/documents/{id}', { params: { path: { id: pdf.id } }, body: { revision: 2 } });
    expect(await screen.findByText('Document deleted.')).toBeDefined();
  });
  it('reloads after a conflict and says so', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.PUT.mockResolvedValue(reply(409));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Move Our creed down' }));
    expect(await screen.findByText('The documents were changed somewhere else. They have been reloaded.')).toBeDefined();
    expect(client.GET).toHaveBeenCalledTimes(2);
  });
  it('shows why the server refused a document', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.POST.mockResolvedValue({ ...reply(400), error: { error: { code: 'invalid_request', message: 'x', details: { reason: ['limit'] } } } });
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Title'), 'Rules');
    await user.type(within(dialog).getByLabelText('Text'), 'Be kind.');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('A gym can keep at most 50 documents. Delete one before adding another.')).toBeDefined();
  });
  it('reloads after deleting a document already gone', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.DELETE.mockResolvedValue(reply(404));
    const user = userEvent.setup(); panel();
    await user.click((await screen.findAllByRole('button', { name: 'Delete' }))[1]!);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete the document' }));
    expect(await screen.findByText('The documents were changed somewhere else. They have been reloaded.')).toBeDefined();
    expect(client.GET).toHaveBeenCalledTimes(2);
  });
  it('announces a list that cannot load and leaves focus where it is', async () => {
    client.GET.mockResolvedValue(reply(500));
    panel();
    expect((await screen.findByRole('alert')).textContent).toBe('The documents could not be loaded.Try again');
    expect(document.activeElement).toBe(document.body);
  });
  it('offers Try again for a list that cannot load, by keyboard, and moves focus to a failure of that', async () => {
    client.GET.mockResolvedValueOnce(reply(500)).mockResolvedValueOnce(reply(500)).mockResolvedValue(list(text));
    const user = userEvent.setup(); panel();
    const first = await screen.findByRole('button', { name: 'Try again' });
    expect(document.activeElement).toBe(document.body);
    // The heading's help button comes first in the tab order.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More about Documents' }));
    await user.tab();
    expect(document.activeElement).toBe(first);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(client.GET).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Our creed')).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Documents' }));
  });
  it.each([
    ['a delete', 200, 'Document deleted.'],
    ['a delete of a document already gone', 404, 'The documents were changed somewhere else. They have been reloaded.'],
    ['a delete of a document changed elsewhere', 409, 'The documents were changed somewhere else. They have been reloaded.'],
  ])('keeps the load error after %s whose reread fails', async (_name, status, claim) => {
    client.GET.mockResolvedValueOnce(list(text, pdf)).mockResolvedValue(reply(500));
    client.DELETE.mockResolvedValue(reply(status, { data: { id: pdf.id } }));
    const user = userEvent.setup(); panel();
    await user.click((await screen.findAllByRole('button', { name: 'Delete' }))[1]!);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete the document' }));
    await waitFor(() => expect(client.GET).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((screen.getAllByRole('button', { name: 'Edit' })[0] as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole('alert').textContent).toBe('The documents could not be loaded.Try again');
    expect(screen.queryByText(claim)).toBeNull();
  });
  it('offers Try again after a change whose reread fails, which reads the list and sends nothing again', async () => {
    let answer!: (value: unknown) => void;
    client.GET.mockResolvedValueOnce(list(text, pdf)).mockResolvedValueOnce(reply(500))
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    client.DELETE.mockResolvedValue(reply(200, { data: { id: pdf.id } }));
    const user = userEvent.setup(); panel();
    await user.click((await screen.findAllByRole('button', { name: 'Delete' }))[1]!);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete the document' }));
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    const edit = screen.getAllByRole('button', { name: 'Edit' })[0] as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    await act(async () => { answer(list(text)); });
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1);
    expect(edit.disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(client.DELETE).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['saved', 200, 'Document saved.'],
    ['refused as changed elsewhere', 409, 'The documents were changed somewhere else. They have been reloaded.'],
  ])('keeps the load error after an edit %s whose reread fails', async (_name, status, claim) => {
    client.GET.mockResolvedValueOnce(list(text)).mockResolvedValue(reply(500));
    client.PUT.mockResolvedValue(reply(status, { data: text }));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The documents could not be loaded.Try again');
    expect(client.GET).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(claim)).toBeNull();
  });
  it('moves focus to the error of a move the person made', async () => {
    client.GET.mockResolvedValue(list(text, pdf));
    client.PUT.mockResolvedValue(reply(500));
    const user = userEvent.setup(); panel();
    await user.click(await screen.findByRole('button', { name: 'Move Our creed down' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
  it('offers no Add at 50 documents', async () => {
    client.GET.mockResolvedValue(list(...Array.from({ length: 50 }, (_, index) => ({ ...text, id: text.id.slice(0, -2) + String(index).padStart(2, '0'), position: index }))));
    panel();
    expect(((await screen.findByRole('button', { name: 'Add a document' })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/at most 50 documents/)).toBeDefined();
  });
});
