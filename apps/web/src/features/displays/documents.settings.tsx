// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  displayDocumentFileResponseSchema, displayDocumentLimit, displayDocumentListResponseSchema, displayPagePath,
  type CreateDisplayDocumentRequest, type DisplayDocument, type DisplayDocumentKind,
} from '@plaingym/shared/contracts';
import { api, readRefusal, reasonsIn } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { Label } from '../../components/ui/label.js';
import { Select, Textarea } from '../../components/ui/select.js';
import { useDemoDiscoveryStatus, useDemoMode } from '../demo/notice.js';
import { prepareImage } from '../website/images.js';
import { DisplayAlert, focusIfLost } from './message.js';
import type { DisplayMessage, DisplayPanelProps } from './panel.js';

const text = (key: string, values?: Record<string, string | number>) => t('displays/documents:' + key, values);
/** The server's limit for one PDF or image. */
export const documentFileBytes = 10 * 1024 * 1024;
type Sent = { response: { ok: boolean; status: number }; data?: unknown; error?: unknown };
type FileRef = { key: string; hash: string };
/** Refusals the server explains with one of this panel's own messages; retrying wouldn't help with any of them. */
const explained = ['limit', 'fileKind', 'fileMissing', 'fileUsed', 'kindChange'];
const refusalText = (error: unknown) => {
  const reason = reasonsIn(error).find((key) => explained.includes(key));
  return reason === undefined ? text('error') : text(reason, { limit: String(displayDocumentLimit) });
};
/** A document changed or deleted somewhere else: the list is reloaded. */
const stale = (status: number) => status === 409 || status === 404;

/** The line under a document's title: its kind, and a PDF's pages. */
function detail(document: DisplayDocument) {
  if (document.kind === 'pdf') return text('detailPdf', { count: document.file?.pages ?? 1 });
  return text(document.kind === 'image' ? 'detailImage' : 'detailText');
}
/** A PDF opens as its file, so the screen's own viewer shows it; text and images open their page. */
const documentUrl = (token: string, document: DisplayDocument) =>
  window.location.origin + displayPagePath(token, document.kind === 'pdf' ? 'documentFile' : 'document', document.id);

/** Turns the chosen file into what the server takes: a PDF as is (10 MiB at most), an image redrawn as a JPEG of at most 3840 px. */
async function prepareFile(kind: 'pdf' | 'image', file: File): Promise<Blob> {
  if (kind === 'pdf') {
    if (file.size > documentFileBytes) throw new RefusedFile(text('pdfTooLarge'));
    return file;
  }
  let image;
  try { image = await prepareImage(file, 'photo', { size: 3840, maxBytes: documentFileBytes }); }
  catch { throw new RefusedFile(text('imageInvalid')); }
  return new Blob([Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0))], { type: image.contentType });
}
class RefusedFile extends Error {}
async function uploadFile(kind: 'pdf' | 'image', file: File): Promise<FileRef> {
  const blob = await prepareFile(kind, file), form = new FormData();
  form.set('file', blob, kind === 'pdf' ? 'document.pdf' : 'document.jpg');
  const response = await fetch('/api/displays/document-files', { method: 'POST', body: form, credentials: 'same-origin', redirect: 'error' });
  if (!response.ok) {
    const refusal = await readRefusal(response, [{ status: 400, code: 'invalid_request' }]);
    // The app's body limit refuses a large file before the request's language is known, so its message may be English.
    const reason = refusal.reasons.find((key) => key === 'tooLarge' || key === 'busy');
    // Any other 429 is the limit on files a minute.
    throw new RefusedFile(reason ? text(reason) : response.status === 429 ? text('tooMany') : refusal.message ?? text('error'));
  }
  const { key, hash } = parseResponse(displayDocumentFileResponseSchema, await response.json()).data;
  return { key, hash };
}

/** Add or edit one document. A document's kind is chosen when it's added; a file document keeps its file unless a new one is chosen. */
function DocumentForm({ document, onSaved, onClose }: { document: DisplayDocument | null; onSaved: (conflict: boolean, message: string) => void; onClose: () => void }) {
  const [kind, setKind] = useState<DisplayDocumentKind>(document?.kind ?? 'text');
  const [title, setTitle] = useState(document?.title ?? ''), [body, setBody] = useState(document?.body ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const ids = { kind: useId(), title: useId(), body: useId(), file: useId() };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (kind !== 'text' && !file && !document) { setError(text('fileRequired')); return; }
    setBusy(true); setError('');
    try {
      const uploaded = kind !== 'text' && file ? await uploadFile(kind, file) : undefined;
      let result: Sent;
      if (document) {
        const { revision } = document, kept = uploaded ? { file: uploaded } : {};
        const change = kind === 'text' ? { kind, title, body, revision }
          : kind === 'pdf' ? { kind, title, ...kept, revision } : { kind, title, ...kept, revision };
        result = await api.PUT('/api/displays/documents/{id}', { params: { path: { id: document.id } }, body: change });
      } else {
        const created: CreateDisplayDocumentRequest = kind === 'text' ? { kind, title, body }
          : kind === 'pdf' ? { kind, title, file: uploaded! } : { kind, title, file: uploaded! };
        result = await api.POST('/api/displays/documents', { body: created });
      }
      if (stale(result.response.status)) { onSaved(true, text('conflict')); return; }
      if (!result.response.ok) throw new RefusedFile(refusalText(result.error));
      onSaved(false, text(document ? 'saved' : 'added'));
    } catch (caught) { setError(caught instanceof RefusedFile ? caught.message : text('error')); }
    finally { setBusy(false); }
  }
  return <Dialog title={document ? text('editTitle', { title: document.title }) : text('addTitle')} closeLabel={text('close')} onClose={onClose} unsavedChanges>
    <form className="grid min-w-0 gap-4" onSubmit={(event) => void submit(event)}>
      {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
      <div className="grid gap-2">
        <Label htmlFor={ids.kind}>{text('kind')}</Label>
        <Select id={ids.kind} value={kind} disabled={busy || !!document} onChange={(event) => { setKind(event.target.value as DisplayDocumentKind); setFile(null); }}>
          <option value="text">{text('kindText')}</option>
          <option value="pdf">{text('kindPdf')}</option>
          <option value="image">{text('kindImage')}</option>
        </Select>
      </div>
      <div className="grid gap-2">
        <Label htmlFor={ids.title}>{text('documentTitle')}</Label>
        <Input id={ids.title} required maxLength={200} value={title} disabled={busy} aria-describedby={ids.title + '-hint'} onChange={(event) => setTitle(event.target.value)}/>
        <p id={ids.title + '-hint'} className="text-sm text-muted-foreground">{text('titleHint')}</p>
      </div>
      {kind === 'text' ? <div className="grid gap-2">
        <Label htmlFor={ids.body}>{text('body')}</Label>
        <Textarea id={ids.body} required rows={10} maxLength={10_000} value={body} disabled={busy} aria-describedby={ids.body + '-hint'} onChange={(event) => setBody(event.target.value)}/>
        <p id={ids.body + '-hint'} className="text-sm text-muted-foreground">{text('bodyHint')}</p>
      </div> : <div className="grid gap-2">
        <Label htmlFor={ids.file}>{text('file')}</Label>
        <Input id={ids.file} key={kind} type="file" className="py-2" disabled={busy} aria-describedby={ids.file + '-limits' + (document ? ' ' + ids.file + '-hint' : '')}
          accept={kind === 'pdf' ? 'application/pdf,.pdf' : 'image/jpeg,image/png,image/webp'} onChange={(event) => setFile(event.target.files?.[0] ?? null)}/>
        <p id={ids.file + '-limits'} className="text-sm text-muted-foreground">{text(kind === 'pdf' ? 'pdfFileHint' : 'imageFileHint')}</p>
        {document && <p id={ids.file + '-hint'} className="text-sm text-muted-foreground">{text('replaceFile')}</p>}
        {document && <p className="text-sm">{text('currentFile', { detail: detail(document) })}</p>}
      </div>}
      {busy && file && <p role="status">{text('uploading')}</p>}
      <DialogActions>
        <Button type="submit" disabled={busy}>{text('save')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}

/**
 * The gym's display documents in Settings → Gym displays: text, PDF and image, in order, each with its address and QR
 * code (no code on the shared demo, nor before demo discovery has answered) while the display link is on. Staff add,
 * edit, reorder and delete them here. `onChanged` reports each saved change: a gym's first one creates its display
 * settings, which moves the revision the display link's actions send.
 */
export function DocumentsDisplaySettings({ token, onChanged }: DisplayPanelProps & { readonly onChanged: () => void }) {
  const mode = useDemoMode(), discovery = useDemoDiscoveryStatus();
  const codes = discovery === 'ready' && mode !== 'showcase';
  const [documents, setDocuments] = useState<DisplayDocument[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<DisplayMessage | null>(null);
  const [editing, setEditing] = useState<DisplayDocument | 'new' | null>(null);
  const [deleting, setDeleting] = useState<DisplayDocument | null>(null);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const load = useCallback(async () => {
    const result = await api.GET('/api/displays/documents');
    if (!result.response.ok) throw new Error();
    return parseResponse(displayDocumentListResponseSchema, result.data).data;
  }, []);
  /**
   * Reads the list again after a change. False when it couldn't: that failure then stays as the panel's message, with
   * Try again to repeat the read, never the change.
   */
  const reload = useCallback(async () => {
    try { setDocuments(await load()); return true; }
    catch { setMessage({ error: true, text: text('loadFailed'), retry: true }); return false; }
  }, [load]);
  useEffect(() => {
    let active = true;
    void load().then((next) => {
      if (!active) return;
      setDocuments(next);
      if (attempt > 0) focusIfLost(heading.current);
    }).catch(() => { if (active) setMessage({ error: true, text: text('loadFailed'), opening: attempt === 0, retry: true }); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load, attempt]);
  // The list's own buttons wait for this read, so it can't answer over a change made after it started.
  function retry() { setBusy(true); setMessage(null); setAttempt((count) => count + 1); }
  const qrs = useMemo(() => new Map((token ? documents ?? [] : []).map((document) => {
    try { return [document.id, qrDataUrl(documentUrl(token!, document))]; } catch { return [document.id, '']; }
  })), [documents, token]);
  async function run(send: () => Promise<Sent>, success: string) {
    setBusy(true); setMessage(null);
    try {
      const result = await send();
      if (stale(result.response.status)) {
        if (await reload()) setMessage({ error: true, text: text('conflict') });
        return;
      }
      if (!result.response.ok) throw new Error();
      onChanged();
      if (await reload()) setMessage({ error: false, text: text(success) });
    } catch { setMessage({ error: true, text: text('error') }); }
    finally { setBusy(false); }
  }
  function move(index: number, by: -1 | 1) {
    if (!documents) return;
    const ids = documents.map((document) => document.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    void run(() => api.PUT('/api/displays/document-order', { body: { ids } }), 'moved');
  }
  function remove(document: DisplayDocument) {
    setDeleting(null);
    void run(() => api.DELETE('/api/displays/documents/{id}', { params: { path: { id: document.id } }, body: { revision: document.revision } }), 'deleted');
  }
  async function saved(conflict: boolean, note: string) {
    setEditing(null); setMessage(null);
    if (!conflict) onChanged();
    if (await reload()) setMessage({ error: conflict, text: note });
  }
  const full = (documents?.length ?? 0) >= displayDocumentLimit;
  return <section className="min-w-0 space-y-3" aria-labelledby="display-documents-title">
    <div className="flex items-center gap-1">
      <h3 id="display-documents-title" ref={heading} tabIndex={-1} className="font-semibold">{text('title')}</h3>
      {/* The hint says to scan the PDF's code. */}
      {codes && <HelpTip label={text('title')}>{text('pdfHint')}</HelpTip>}
    </div>
    <p>{text('help')}</p>
    {!token && <p className="text-sm">{text('linkOff')}</p>}
    <DisplayAlert message={message} onRetry={retry}/>
    {!documents && !message && <p role="status">{text('loading')}</p>}
    {documents && <>
      <p className="text-sm text-muted-foreground">{text('count', { count: String(documents.length), limit: String(displayDocumentLimit) })}</p>
      {documents.length === 0 && <p>{text('empty')}</p>}
      <ul className="grid list-none gap-3 p-0">
        {documents.map((document, index) => <li key={document.id} className="grid min-w-0 gap-3 rounded-lg border border-border p-3 sm:grid-cols-[1fr_auto]">
          <div className="min-w-0 space-y-2">
            <p className="wrap-anywhere font-semibold">{document.title}</p>
            <p className="text-sm text-muted-foreground">{detail(document)}</p>
            {token && <code className="block break-all text-sm select-all">{documentUrl(token, document)}</code>}
            <div className="flex flex-wrap gap-2">
              {token && <Button variant="outline" asChild><a href={documentUrl(token, document)} target="_blank" rel="noreferrer">{text('open')}</a></Button>}
              <Button variant="outline" disabled={busy} onClick={() => setEditing(document)}>{text('edit')}</Button>
              <Button variant="outline" disabled={busy} onClick={() => setDeleting(document)}>{text('delete')}</Button>
              <Button variant="outline" disabled={busy || index === 0} aria-label={text('moveUp', { title: document.title })} onClick={() => move(index, -1)}>↑</Button>
              <Button variant="outline" disabled={busy || index === documents.length - 1} aria-label={text('moveDown', { title: document.title })} onClick={() => move(index, 1)}>↓</Button>
            </div>
          </div>
          {token && codes && qrs.get(document.id)
            ? <img src={qrs.get(document.id)} alt={text('qrAlt', { title: document.title })} className="h-auto w-full max-w-40 bg-white"/>
            : null}
        </li>)}
      </ul>
      <Button disabled={busy || full} onClick={() => setEditing('new')}>{text('add')}</Button>
      {full && <p className="text-sm text-muted-foreground">{text('limit', { limit: String(displayDocumentLimit) })}</p>}
    </>}
    {editing && <DocumentForm document={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(conflict, note) => void saved(conflict, note)}/>}
    {deleting && <Dialog title={text('deleteTitle', { title: deleting.title })} closeLabel={text('close')} onClose={() => setDeleting(null)}>
      <p>{text('deleteConfirm')}</p>
      <DialogActions>
        <Button variant="destructive" onClick={() => remove(deleting)}>{text('deleteButton')}</Button>
        <DialogCancel variant="outline">{text('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </section>;
}
