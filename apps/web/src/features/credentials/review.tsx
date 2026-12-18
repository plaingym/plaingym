// SPDX-License-Identifier: AGPL-3.0-only
// Staff review what holders send in: the list waiting, oldest first, and approving or rejecting each with a reason.
import { useRef, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { CredentialRecord, CredentialSubmission } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { ApiError } from '../../lib/api.js';
import { formatCount } from '../../lib/count.js';
import { calendarDateLabel, useGymTime } from '../../lib/instant.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { StackedItem, StackedList } from '../../components/ui/table.js';
import { credentialClient, credentialKeys, type CredentialClient } from './api.js';
import { ProofLink } from './record-dialog.js';
import { submissionClient, submissionsText as text, type SubmissionClient } from './submissions.js';
import { recordsText, revisionConflict } from './text.js';

export type ReviewAction = { kind: 'approve' | 'reject'; record: CredentialRecord; typeName: string; holderName: string };

/** Approves a submission (it counts from now, checked by the reviewer) or rejects it with the reason the holder is emailed. */
export function ReviewDialog({ action, client = submissionClient, close, saved }: {
  action: ReviewAction; client?: SubmissionClient; close(): void; saved(message: string): void;
}) {
  const { kind, record, typeName, holderName } = action;
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false), [reason, setReason] = useState('');
  const inFlight = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    if (kind === 'reject' && !reason.trim()) { setError(text('reasonRequired')); return; }
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (kind === 'approve') await client.approve(record); else await client.reject(record, reason);
      saved(text(kind === 'approve' ? 'approved' : 'rejected'));
    } catch (cause) {
      const conflict = revisionConflict(cause) || (cause instanceof ApiError && cause.reason.includes('not_pending'));
      // A submission whose expiry date no longer fits its type: staff correct the date on the holder's credentials first.
      const expiry = cause instanceof ApiError ? (['expiry_required', 'no_expiry'] as const).find(value => cause.reason.includes(value)) : undefined;
      if (conflict) { setStale(true); setError(text('stale')); }
      else if (expiry) setError(text(expiry === 'expiry_required' ? 'approveExpiryRequired' : 'approveNoExpiry', { holder: holderName }));
      else if (cause instanceof ApiError && cause.reason.includes('own_credential')) setError(recordsText('ownCredential'));
      else setError(text('reviewFailed'));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text(kind === 'approve' ? 'approveTitle' : 'rejectTitle', { name: typeName })} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4" noValidate>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {kind === 'approve' ? <p className="text-sm wrap-anywhere">{text('approveConfirm', { holder: holderName })}</p>
        : <div className="min-w-0 space-y-1"><Label className="block min-w-0">{text('rejectReason')}
          <Input name="reason" maxLength={500} required value={reason} disabled={busy} onChange={event => setReason(event.target.value)}/></Label>
          <p className="text-sm text-muted-foreground wrap-anywhere">{text('rejectHelp', { holder: holderName })}</p>
          {record.hasProof && <p className="text-sm text-muted-foreground wrap-anywhere">{text('rejectDeletesProof')}</p>}</div>}
      <DialogActions>
        <Button type="submit" variant={kind === 'reject' ? 'destructive' : 'default'} disabled={busy || stale}>{busy ? text('saving') : text(kind)}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}

function SubmissionItem({ submission, keptExpiry = false, manage, act }: {
  submission: CredentialSubmission; keptExpiry?: boolean; manage: boolean; act(action: ReviewAction): void;
}) {
  const { record, typeName, holder } = submission, { dateLabel } = useGymTime();
  const named = { name: typeName, holder: holder.name };
  const action = (kind: ReviewAction['kind']) => act({ kind, record, typeName, holderName: holder.name });
  return <StackedItem className="min-w-0 gap-3">
    <div className="min-w-0 space-y-1">
      <h2 className="font-semibold wrap-anywhere">{typeName}</h2>
      <p className="text-sm wrap-anywhere">{holder.kind === 'member'
        ? <Link to="/admin/members/$memberId" params={{ memberId: holder.id }} className="font-medium underline underline-offset-4">{holder.name}</Link>
        : holder.name}</p>
      <p className="text-sm text-muted-foreground">{text('sentOn', { date: dateLabel(record.createdAt) })}</p>
    </div>
    <dl className="grid min-w-0 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
      {record.number && <div className="min-w-0"><dt className="text-muted-foreground">{recordsText('number')}</dt><dd className="wrap-anywhere">{record.number}</dd></div>}
      {record.issuedOn && <div><dt className="text-muted-foreground">{recordsText('issuedOn')}</dt><dd>{calendarDateLabel(record.issuedOn)}</dd></div>}
      {record.expiresOn && <div><dt className="text-muted-foreground">{recordsText('expiresOn')}</dt><dd>{calendarDateLabel(record.expiresOn)}</dd></div>}
    </dl>
    {keptExpiry && <p className="text-sm text-muted-foreground wrap-anywhere">{text('keptExpiryNote')}</p>}
    {record.hasProof && <ProofLink recordId={record.id}/>}
    {manage && <div className="grid grid-cols-2 gap-2 sm:flex">
      <Button aria-label={text('approveNamed', named)} onClick={() => action('approve')}>{text('approve')}</Button>
      <Button variant="outline" aria-label={text('rejectNamed', named)} onClick={() => action('reject')}>{text('reject')}</Button>
    </div>}
  </StackedItem>;
}

const reviewKey = (gymId: string) => [...credentialKeys.all(gymId), 'submissions'] as const;

/**
 * The submissions waiting that the signed-in user may read, from the review list's own read (so a restricted type's
 * count only for staff who see restricted types); null while it loads or for a user who can't read credentials.
 */
export function useWaitingSubmissions(client: SubmissionClient = submissionClient) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const list = useQuery({ queryKey: reviewKey(gym?.id ?? ''), enabled: Boolean(gym) && canStaff(roles, 'credentials.read'),
    queryFn: ({ signal }) => client.list(signal) });
  return list.data ? { count: list.data.data.length, more: list.data.more } : null;
}

/** "Credentials to review (n)", linking to the review list while any submission the user may read waits; nothing otherwise. */
export function CredentialsToReviewLink({ client }: { client?: SubmissionClient }) {
  const waiting = useWaitingSubmissions(client);
  if (!waiting?.count) return null;
  return <Link to="/admin/credentials/review" className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4">
    {text(waiting.more ? 'reviewWaitingMore' : 'reviewWaiting', { number: formatCount(waiting.count) })}</Link>;
}

/** Every submission waiting for review, oldest first; staff who manage credentials approve or reject each one. */
export function CredentialReviewPage({ client = submissionClient, types = credentialClient }: {
  client?: SubmissionClient; types?: Pick<CredentialClient, 'types'>;
}) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const cache = useQueryClient(), key = reviewKey(gym?.id ?? '');
  const list = useQuery({ queryKey: key, enabled: Boolean(gym), queryFn: ({ signal }) => client.list(signal) });
  const typeList = useQuery({ queryKey: credentialKeys.types(gym?.id ?? '', true), enabled: Boolean(gym),
    queryFn: ({ signal }) => types.types(true, signal) });
  const typeById = new Map((typeList.data ?? []).map(type => [type.id, type]));
  const [action, setAction] = useState<ReviewAction | null>(null), [notice, setNotice] = useState('');
  const manage = canStaff(roles, 'credentials.manage');
  return <Page className="max-w-4xl">
    <PageHeader title={text('reviewTitle')} description={text('reviewDescription')}/>
    {notice && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{notice}</p>}
    {list.isPending ? <LoadingState label={text('loading')}/>
      : !list.data ? <ErrorState message={text('error')} onRetry={() => void list.refetch()}/>
        : !list.data.data.length ? <EmptyState title={text('reviewEmpty')} description={text('reviewEmptyHelp')}/>
          : <>
            <StackedList>{list.data.data.map(submission => <SubmissionItem key={submission.record.id} submission={submission}
              keptExpiry={Boolean(submission.record.expiresOn && typeById.get(submission.record.typeId)?.expires === false)}
              manage={manage} act={next => { setNotice(''); setAction(next); }}/>)}</StackedList>
            {list.data.more && <p className="text-sm text-muted-foreground">{text('reviewMore')}</p>}
          </>}
    {action && <ReviewDialog action={action} client={client} close={() => setAction(null)}
      saved={message => { setAction(null); setNotice(message); if (gym) void cache.invalidateQueries({ queryKey: credentialKeys.all(gym.id) }); }}/>}
  </Page>;
}
