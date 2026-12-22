// SPDX-License-Identifier: AGPL-3.0-only
// Clearing or changing a staff profile's linked member: which of the member's shared credentials move to the profile.
import { useEffect, useState } from 'react';
import type { SharedCredential, SharedCredentials, StaffProfile, UpdateStaffProfileRequest } from '@plaingym/shared/contracts';
import { Alert } from '../../components/ui/alert.js';
import { CheckboxField } from '../../components/ui/select.js';
import { ErrorState } from '../../components/ui/states.js';
import { t } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import { RecordBadge } from '../credentials/state-badge.js';
import { recordsText } from '../credentials/text.js';
import type { StaffClient } from './client.js';

const text = (key: string) => t('staff/profiles:' + key);

export interface CredentialMoves {
  /** False while the records are being read or couldn't be: the form waits to save. */
  readonly ready: boolean;
  readonly failed: boolean;
  /** The records to pick from; empty when there are none, or none this user may see. */
  readonly records: readonly SharedCredential[];
  /** How many saves were refused because these records had changed since they were read. */
  readonly refused: number;
  /** What the save sends; undefined when there is nothing to choose, as when the link stays. */
  readonly choice: UpdateStaffProfileRequest['credentials'];
  checked(id: string): boolean;
  pick(id: string, move: boolean): void;
  retry(): void;
  /** After such a refusal: reads the records again, keeping the picks made for those still there. */
  refuse(): void;
}

/** The records the open form asks about once `memberId`, the link it would save, is no longer the profile's. */
export function useCredentialMoves(services: StaffClient, profile: StaffProfile | null, memberId: string | null): CredentialMoves {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ key: string; is: SharedCredentials | 'none' | 'failed' } | null>(null);
  const [picks, setPicks] = useState<ReadonlyMap<string, boolean>>(new Map()), [refused, setRefused] = useState(0);
  const id = profile?.memberId && profile.memberId !== memberId ? profile.id : null;
  const key = id && `${id}:${attempt}`;
  useEffect(() => {
    // The link is back, or the form closed: the next change starts from what moves by default.
    if (!id) { setRead(null); setPicks(new Map()); setRefused(0); }
  }, [id]);
  useEffect(() => {
    if (!id || !key) return;
    let active = true;
    const settle = (is: SharedCredentials | 'none' | 'failed') => { if (active) setRead({ key, is }); };
    void services.sharedCredentials(id).then((shared) => settle(shared ?? 'none'), () => settle('failed'));
    return () => { active = false; };
  }, [id, key, services]);
  const is = key ? read?.key === key ? read.is : 'checking' : 'none';
  const shared = typeof is === 'object' ? is : null, records = shared?.records ?? [];
  const checked = (record: string) => picks.get(record) ?? shared?.movesByDefault ?? false;
  const named = (move: boolean) => records.filter((record) => checked(record.id) === move).map((record) => record.id);
  const retry = () => setAttempt((current) => current + 1);
  return {
    ready: is !== 'checking' && is !== 'failed', failed: is === 'failed', records, refused, checked, retry,
    choice: shared ? { move: named(true), keep: named(false) } : undefined,
    pick: (record, move) => setPicks((current) => new Map(current).set(record, move)),
    refuse: () => { setRefused((count) => count + 1); retry(); },
  };
}

function dates({ issuedOn, expiresOn, expires, state }: SharedCredential) {
  const dated = (key: string, date: string) => `${recordsText(key)}: ${calendarDateLabel(date)}`;
  return [issuedOn && dated('issuedOn', issuedOn),
    !expires ? recordsText('noExpiry') : expiresOn && dated(state === 'expired' ? 'expiredOn' : 'expiresOn', expiresOn)].filter(Boolean).join(' · ');
}

/** Shown only when there is something to pick or to say; the save button sits right below. */
export function CredentialMovePicker({ moves, disabled }: { moves: CredentialMoves; disabled: boolean }) {
  return <>
    {/* A new alert for each refusal, so a second one in a row is announced and focused too. */}
    {moves.refused > 0 && <Alert key={moves.refused} variant="error" focusOnReveal>{text('moveRefused')}</Alert>}
    {moves.failed && <ErrorState message={text('moveError')} onRetry={moves.retry}/>}
    {moves.records.length > 0 && <fieldset disabled={disabled} className="min-w-0 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm font-medium">{text('moveTitle')}</legend>
      <p className="text-sm text-muted-foreground">{text('moveHelp')}</p>
      <ul className="divide-y divide-border">{moves.records.map((record) => <li key={record.id}>
        <CheckboxField className="py-2" checked={moves.checked(record.id)} onChange={(event) => moves.pick(record.id, event.target.checked)}
          label={<span className="grid gap-1"><span className="flex flex-wrap items-center gap-2"><span className="font-medium wrap-anywhere">{record.typeName}</span>{' '}<RecordBadge record={record}/></span>{' '}
            <span className="text-muted-foreground">{dates(record)}</span></span>}/>
      </li>)}</ul>
    </fieldset>}
  </>;
}
