// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { CredentialRecord, CredentialType, HolderCredential } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { calendarDateLabel, useGymTime } from '../../lib/instant.js';
import { Button } from '../../components/ui/button.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { Badge, StackedItem, StackedList } from '../../components/ui/table.js';
import { credentialClient, credentialKeys, type CredentialClient, type CredentialHolderRef } from './api.js';
import { proofsText, type ProofClient } from './proofs.js';
import { ProofLink, RecordDialog, RevokeDialog, type RecordAction } from './record-dialog.js';
import { ReviewDialog, type ReviewAction } from './review.js';
import { RecordBadge, StateBadge } from './state-badge.js';
import { submissionsText, type SubmissionClient } from './submissions.js';
import { recordsText as text } from './text.js';

function Detail({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="wrap-anywhere">{value}</dd></div>;
}

/**
 * A record's number, dates, provider, reference and who checked it. A restricted record never has a number. A number or
 * expiry date kept from before the type stopped taking it stays stored but isn't shown.
 */
function RecordDetails({ type, record, today }: { type: CredentialType; record: CredentialRecord; today: string }) {
  const { dateLabel } = useGymTime();
  const checked = record.verifiedAt && dateLabel(record.verifiedAt);
  const expiry = !type.expires ? <Detail label={text('expiresOn')} value={text('noExpiry')}/>
    : record.expiresOn && <Detail label={text(record.expiresOn < today ? 'expiredOn' : 'expiresOn')} value={calendarDateLabel(record.expiresOn)}/>;
  return <dl className="grid min-w-0 gap-x-4 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
    {type.hasNumber && record.number && <Detail label={text('number')} value={record.number}/>}
    {record.issuedOn && <Detail label={text('issuedOn')} value={calendarDateLabel(record.issuedOn)}/>}
    {expiry}
    {record.provider && <Detail label={text('provider')} value={record.provider}/>}
    {record.reference && <Detail label={text('reference')} value={record.reference}/>}
    {checked && <Detail label={text('checked')}
      value={record.verifiedByName ? text('checkedBy', { date: checked, name: record.verifiedByName }) : checked}/>}
    {record.hasProof && <div className="min-w-0"><dt className="text-muted-foreground">{proofsText('label')}</dt>
      <dd><ProofLink recordId={record.id}/></dd></div>}
  </dl>;
}

function CredentialItem({ credential, today, manage, act, review, holderName, headingLevel }: {
  credential: HolderCredential; today: string; manage: boolean; act(action: RecordAction): void; holderName: string;
  review(kind: ReviewAction['kind'], record: CredentialRecord): void; headingLevel: 3 | 4;
}) {
  const { type, state, record } = credential, open = !type.archivedAt, Heading = `h${headingLevel}` as const;
  const older = credential.history.filter(row => row.id !== record?.id);
  const editable = record && (record.status === 'current' || record.status === 'pending');
  // A submission waiting for review is approved or rejected, never renewed: a renewal names the checked record before it.
  const renewable = record?.status === 'pending' ? credential.history.find(row => row.status === 'current') ?? null : record;
  // A submission the holder sent waits for review, whether or not it decides the standing yet.
  const waiting = credential.history.find(row => row.status === 'pending' && row.submittedBy !== null);
  return <StackedItem className="min-w-0 gap-3">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Heading className="min-w-0 font-semibold wrap-anywhere">{type.name}</Heading>
      <StateBadge state={state}/>
      {type.restricted && <Badge tone="muted" title={text('restrictedHelp')}>{text('restricted')}</Badge>}
      {type.archivedAt && <Badge tone="muted" title={text('archivedHelp')}>{text('archived')}</Badge>}
    </div>
    {record ? <RecordDetails type={type} record={record} today={today}/> : <p className="text-sm text-muted-foreground">{text('missing')}</p>}
    {manage && (open || editable) && <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
      {open && !renewable && <Button variant="outline" aria-label={text('addNamed', { name: type.name })}
        onClick={() => act({ kind: 'add', type, record: null })}>{text('add')}</Button>}
      {open && renewable && <Button variant="outline" aria-label={text('renewNamed', { name: type.name })}
        onClick={() => act({ kind: 'renew', type, record: renewable })}>{text('renew')}</Button>}
      {editable && <Button variant="outline" aria-label={text('editNamed', { name: type.name })}
        onClick={() => act({ kind: 'edit', type, record })}>{text('edit')}</Button>}
      {editable && <Button variant="outline" aria-label={text('revokeNamed', { name: type.name })}
        onClick={() => act({ kind: 'revoke', type, record })}>{text('revoke')}</Button>}
    </div>}
    {manage && waiting && <div className="min-w-0 space-y-2 rounded-md border border-border p-3">
      <p className="text-sm">{submissionsText('waiting')}</p>
      {waiting.id !== record?.id && <RecordDetails type={type} record={waiting} today={today}/>}
      <div className="grid grid-cols-2 gap-2 sm:flex">
        <Button aria-label={submissionsText('approveNamed', { name: type.name, holder: holderName })} onClick={() => review('approve', waiting)}>{submissionsText('approve')}</Button>
        <Button variant="outline" aria-label={submissionsText('rejectNamed', { name: type.name, holder: holderName })} onClick={() => review('reject', waiting)}>{submissionsText('reject')}</Button>
        {/* Staff correct what was sent (an expiry date the type no longer fits, say) before approving it. */}
        {waiting.id !== record?.id && <Button variant="outline" aria-label={submissionsText('editNamed', { name: type.name, holder: holderName })}
          onClick={() => act({ kind: 'edit', type, record: waiting })}>{text('edit')}</Button>}
      </div>
    </div>}
    {older.length > 0 && <Disclosure summary={text('history')}>
      <ul className="space-y-3">{older.map(row => <li key={row.id} className="min-w-0 space-y-2 rounded-md border border-border p-3">
        <RecordBadge record={row}/>
        <RecordDetails type={type} record={row} today={today}/>
      </li>)}</ul>
    </Disclosure>}
  </StackedItem>;
}

/**
 * A member's or staff profile's credentials: each type that applies with its best record's state today, the actions
 * `credentials.manage` allows, and earlier records as history. A staff profile linked to a member shows the member's records.
 */
export function HolderCredentials({ holder, client = credentialClient, proofs, submissions, headingLevel = 3 }: {
  holder: CredentialHolderRef; client?: CredentialClient; proofs?: ProofClient; submissions?: SubmissionClient;
  /** Each credential's heading level, to sit under the caller's own heading. */
  headingLevel?: 3 | 4;
}) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const cache = useQueryClient(), key = credentialKeys.holder(gym?.id ?? '', holder);
  const data = useQuery({ queryKey: key, enabled: Boolean(gym), queryFn: ({ signal }) => client.holder(holder, signal) });
  const [action, setAction] = useState<RecordAction | null>(null), [notice, setNotice] = useState('');
  const [reviewing, setReviewing] = useState<ReviewAction | null>(null);
  const manage = canStaff(roles, 'credentials.manage');
  function done(message: string) {
    setAction(null); setReviewing(null); setNotice(message);
    if (gym) void cache.invalidateQueries({ queryKey: credentialKeys.all(gym.id) });
  }
  if (bootstrap.isPending || data.isPending) return <LoadingState label={text('loading')}/>;
  if (data.isError) return <ErrorState message={text('error')} onRetry={() => void data.refetch()}/>;
  const view = data.data;
  return <div className="min-w-0 space-y-3">
    {view.holder.kind === 'staff' && view.holder.memberId && <p className="text-sm text-muted-foreground">{text('staffLinked')}</p>}
    {notice && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{notice}</p>}
    {view.credentials.length === 0
      ? <EmptyState title={text('empty')} description={text('emptyHelp')}/>
      : <StackedList>{view.credentials.map(credential => <CredentialItem key={credential.type.id} credential={credential} today={view.today}
        manage={manage} act={next => { setNotice(''); setAction(next); }} holderName={view.holder.name} headingLevel={headingLevel}
        review={(kind, record) => { setNotice(''); setReviewing({ kind, record, typeName: credential.type.name, holderName: view.holder.name }); }}/>)}</StackedList>}
    {reviewing && <ReviewDialog action={reviewing} {...(submissions ? { client: submissions } : {})} close={() => setReviewing(null)} saved={done}/>}
    {action && action.kind !== 'revoke' && <RecordDialog action={{ ...action, kind: action.kind }} holder={holder} client={client}
      {...(proofs ? { proofs } : {})} close={() => setAction(null)} saved={done}/>}
    {action?.kind === 'revoke' && action.record && <RevokeDialog type={action.type} record={action.record} client={client}
      close={() => setAction(null)} saved={done}/>}
  </div>;
}
