// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { CredentialType } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { formatCount } from '../../lib/count.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { CheckboxField } from '../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { Badge } from '../../components/ui/table.js';
import { credentialClient, credentialKeys, type CredentialClient } from './api.js';
import { gymOptionPanels } from './options.js';
import { useWaitingSubmissions } from './review.js';
import { submissionsText, type SubmissionClient } from './submissions.js';
import { revisionConflict, settingsText as text, typeFailure } from './text.js';
import { CredentialTypeEditor } from './type-editor.js';

function summary(type: CredentialType) {
  const parts = [text('holders.' + type.holders)];
  if (type.hasNumber) parts.push(text('numberLine'));
  parts.push(!type.expires ? text('noExpiryLine') : type.validityMonths
    ? text('expiresMonths', { count: type.validityMonths, months: formatCount(type.validityMonths) }) : text('expiresLine'));
  return parts.join(' · ');
}

function DeleteDialog({ type, client, close, done }: { type: CredentialType; client: CredentialClient; close(): void; done(message: string): void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function remove() {
    if (busy) return;
    setBusy(true); setError('');
    try { await client.deleteType(type); done(text('deletedDone', { name: type.name })); }
    catch (cause) { setError(revisionConflict(cause) ? text('stale') : typeFailure(cause)); }
    finally { setBusy(false); }
  }
  return <Dialog title={text('deleteTitle')} description={type.name} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <div className="space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <p className="text-sm wrap-anywhere">{text('deleteConfirm', { name: type.name })}</p>
      <DialogActions>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>{text(busy ? 'saving' : 'delete')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </div>
  </Dialog>;
}

/** The settings section's entry, with the app's own client. */
export function CredentialsSettingsSection() { return <CredentialsSettings/>; }

/**
 * Settings → Credentials: the gym's credential types with their core fields, archived ones on request, and the gym's
 * own credential options from `options/*.gym.tsx` once a later option adds one. The review list's link shows while a
 * type takes submissions or any still waits, so turning the last type off doesn't hide those sent in before.
 */
export function CredentialsSettings({ client = credentialClient, submissions }: { client?: CredentialClient; submissions?: SubmissionClient }) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const waiting = useWaitingSubmissions(submissions);
  const cache = useQueryClient(), key = credentialKeys.types(gym?.id ?? '', true);
  const types = useQuery({ queryKey: key, enabled: Boolean(gym), queryFn: ({ signal }) => client.types(true, signal) });
  const gymPanels = gymOptionPanels();
  const settings = useQuery({ queryKey: credentialKeys.settings(gym?.id ?? ''), enabled: Boolean(gym) && gymPanels.length > 0,
    queryFn: ({ signal }) => client.settings(signal) });
  const [showArchived, setShowArchived] = useState(false), [editor, setEditor] = useState<string | 'new' | null>(null);
  const [deleting, setDeleting] = useState<CredentialType | null>(null), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const refresh = () => gym && cache.invalidateQueries({ queryKey: credentialKeys.all(gym.id) });
  function done(message: string) { setEditor(null); setDeleting(null); setNotice({ kind: 'status', text: message }); void refresh(); }
  async function change(work: () => Promise<unknown>, message: string) {
    if (busy) return;
    setBusy(true); setNotice(null);
    try { await work(); done(message); }
    catch (cause) { setNotice({ kind: 'alert', text: revisionConflict(cause) ? text('stale') : typeFailure(cause) }); void refresh(); }
    finally { setBusy(false); }
  }
  const rows = types.data?.filter(type => showArchived ? type.archivedAt : !type.archivedAt);
  const editing = editor && editor !== 'new' ? types.data?.find(type => type.id === editor) : undefined;
  return <div className="min-w-0 space-y-4">
    <div className="flex items-center gap-1"><h2 className="text-lg font-semibold">{text('title')}</h2>
      <HelpTip label={text('title')}>{text('introMore')}</HelpTip></div>
    <p className="text-sm text-muted-foreground">{text('intro')}</p>
    {(types.data?.some(type => type.allowsSelfSubmission) || !!waiting?.count) && <Link to="/admin/credentials/review"
      className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4">{submissionsText('reviewLink')}</Link>}
    {(bootstrap.isPending || types.isPending) && <LoadingState label={text('loading')}/>}
    {types.isError && <ErrorState message={text('error')} onRetry={() => void types.refetch()}/>}
    {gym && types.data && <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <CheckboxField label={text('showArchived')} checked={showArchived} onChange={event => setShowArchived(event.target.checked)}/>
        <Button disabled={busy} onClick={() => { setNotice(null); setEditor('new'); }}>{text('add')}</Button>
      </div>
      {notice && <p role={notice.kind} className="rounded-md border border-border bg-muted p-3 text-sm">{notice.text}</p>}
      {!rows?.length && <EmptyState title={text(showArchived ? 'emptyArchived' : 'empty')} {...(showArchived ? {} : { description: text('emptyHelp') })}/>}
      <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{rows?.map(type => <li key={type.id} className="min-w-0 space-y-2 rounded-lg border border-border p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="min-w-0 font-semibold wrap-anywhere">{type.name}</h3>
          {type.restricted && <Badge tone="warning">{text('restricted')}</Badge>}
          {type.archivedAt && <Badge tone="muted">{text('archived')}</Badge>}
        </div>
        <p className="text-sm text-muted-foreground">{summary(type)}</p>
        {type.archivedAt && <p className="text-sm text-muted-foreground">{text('archiveHelp')}</p>}
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          {!type.archivedAt && <Button variant="outline" disabled={busy} aria-label={text('editNamed', { name: type.name })}
            onClick={() => { setNotice(null); setEditor(type.id); }}>{text('edit')}</Button>}
          {type.archivedAt
            ? <Button variant="outline" disabled={busy} aria-label={text('restoreNamed', { name: type.name })}
              onClick={() => void change(() => client.restoreType(type), text('restoredDone', { name: type.name }))}>{text('restore')}</Button>
            : <Button variant="outline" disabled={busy} aria-label={text('archiveNamed', { name: type.name })}
              onClick={() => void change(() => client.archiveType(type), text('archivedDone', { name: type.name }))}>{text('archive')}</Button>}
          {!type.inUse && <Button variant="outline" disabled={busy} aria-label={text('deleteNamed', { name: type.name })}
            onClick={() => { setNotice(null); setDeleting(type); }}>{text('delete')}</Button>}
        </div>
        {type.inUse && !type.archivedAt && <p className="text-sm text-muted-foreground">{text('inUseHelp')}</p>}
      </li>)}</ul>
      {gymPanels.length > 0 && settings.data && <section aria-label={text('gymOptions')} className="min-w-0 space-y-4">
        {gymPanels.map(({ id, Panel }) => <Panel key={id} settings={settings.data} types={types.data} client={client} saved={() => void refresh()}/>)}
      </section>}
      {(editor === 'new' || editing) && <CredentialTypeEditor {...(editing ? { record: editing } : {})} canRestrict={canStaff(roles, 'credentials.restricted')}
        client={client} close={() => setEditor(null)} saved={done} changed={() => void refresh()}/>}
      {deleting && <DeleteDialog type={deleting} client={client} close={() => setDeleting(null)} done={done}/>}
    </>}
  </div>;
}
