// SPDX-License-Identifier: AGPL-3.0-only
// A holder's own credentials as they read them: each type's standing, the record deciding it, earlier records, and a
// button to send one in where the type takes it. Shared by the portal page and a staff user's account.
import type { OwnCredential, OwnCredentialRecord } from '@plaingym/shared/contracts';
import { calendarDateLabel } from '../../lib/instant.js';
import { Button } from '../../components/ui/button.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { Badge, StackedItem, StackedList } from '../../components/ui/table.js';
import { proofsText } from './proofs.js';
import { StateBadge } from './state-badge.js';
import { recordsText } from './text.js';
import { submissionsText as text } from './submissions.js';

function OwnBadge({ record }: { record: OwnCredentialRecord }) {
  if (record.state) return <StateBadge state={record.state}/>;
  return <Badge tone="muted">{recordsText(record.status === 'rejected' ? 'status.rejected' : 'status.revoked')}</Badge>;
}
function Detail({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="wrap-anywhere">{value}</dd></div>;
}
/**
 * A record's number and dates; a restricted one has dates only. Never the provider, the reference or the file itself,
 * nor a number or expiry date kept from before the type stopped taking it.
 */
function OwnRecordDetails({ record, type, today }: { record: OwnCredentialRecord; type: OwnCredential['type']; today: string }) {
  return <div className="min-w-0 space-y-2">
    <dl className="grid min-w-0 gap-x-4 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
      {type.hasNumber && record.number && <Detail label={text('number')} value={record.number}/>}
      {record.issuedOn && <Detail label={text('issuedOn')} value={calendarDateLabel(record.issuedOn)}/>}
      {!type.expires ? <Detail label={text('expiresOn')} value={text('noExpiry')}/>
        : record.expiresOn && <Detail label={text(record.expiresOn < today ? 'expiredOn' : 'expiresOn')} value={calendarDateLabel(record.expiresOn)}/>}
      {record.hasProof && <Detail label={proofsText('label')} value={text('proofKept')}/>}
    </dl>
    {record.status === 'pending' && <p className="text-sm text-muted-foreground">{text('waiting')}</p>}
    {record.status === 'rejected' && record.rejectionReason && <p className="text-sm wrap-anywhere">{text('rejectedBecause', { reason: record.rejectionReason })}</p>}
  </div>;
}

/** One holder's credentials; `submit` opens the form for a type, and is offered only where the server says one may be sent. */
export function OwnCredentialList({ credentials, today, holderName, submit }: {
  credentials: readonly OwnCredential[]; today: string; holderName?: string | undefined; submit(credential: OwnCredential): void;
}) {
  if (!credentials.length) return <p className="text-sm text-muted-foreground">{text('noneMember')}</p>;
  return <StackedList>{credentials.map(credential => {
    const { type, state, record } = credential, older = credential.history.filter(row => row.id !== record?.id);
    // A waiting submission shows once: inside OwnRecordDetails when `record` is pending, else below it (or instead of "None on file.").
    const waiting = credential.waiting && record?.status !== 'pending';
    // The gym holding the type on a linked staff profile shows in place of "None on file.", and beside the holder's own
    // record when it is why no renewal is offered.
    const held = credential.heldOnProfile && (!record || (type.allowsSelfSubmission && !credential.canSubmit && !credential.waiting));
    const name = holderName ? `${type.name} (${holderName})` : type.name;
    return <StackedItem key={type.id} className="min-w-0 gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 font-semibold wrap-anywhere">{type.name}</h3>
        <StateBadge state={state}/>
        {type.restricted && <Badge tone="muted">{text('restricted')}</Badge>}
      </div>
      {record ? <OwnRecordDetails record={record} type={type} today={today}/>
        : !held && !waiting && <p className="text-sm text-muted-foreground">{text('missing')}</p>}
      {held && <p className="text-sm text-muted-foreground">{text('heldOnProfile')}</p>}
      {waiting && <p className="text-sm text-muted-foreground">{text('waiting')}</p>}
      {credential.canSubmit && <div><Button variant="outline" className="w-full sm:w-auto"
        aria-label={text(record ? 'renewNamed' : 'submitNamed', { name })} onClick={() => submit(credential)}>{text(record ? 'renew' : 'submit')}</Button></div>}
      {older.length > 0 && <Disclosure summary={text('history')}>
        <ul className="space-y-3">{older.map(row => <li key={row.id} className="min-w-0 space-y-2 rounded-md border border-border p-3">
          <OwnBadge record={row}/>
          <OwnRecordDetails record={row} type={type} today={today}/>
        </li>)}</ul>
      </Disclosure>}
    </StackedItem>;
  })}</StackedList>;
}
