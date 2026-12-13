// SPDX-License-Identifier: AGPL-3.0-only
// A staff user's own credentials on their account page: restricted ones as status and dates only, and a form to send
// one in where the type takes it. Nothing shows while the gym keeps no credential this user holds or could.
import { useEffect, useRef, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { OwnCredential } from '@plaingym/shared/contracts';
import { PageSection } from '../../components/ui/page.js';
import { OwnCredentialList } from './own-credentials.js';
import { SubmitDialog } from './submit-dialog.js';
import { clearLinkedQuery, linkedCredential, linkedSubmission, submissionClient, submissionsText as text, type SubmissionClient } from './submissions.js';

/** Keyed under the signed-in user's account, so it needs nothing from the shell and refreshes with the account. */
export function OwnCredentialsPanel({ userId, client = submissionClient, className }: { userId: string; client?: SubmissionClient; className?: string | undefined }) {
  const cache = useQueryClient(), key = ['account', userId, 'credentials'] as const;
  const own = useQuery({ queryKey: key, retry: false, queryFn: ({ signal }) => client.own(signal) });
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const [open, setOpen] = useState<OwnCredential | null>(null), [notice, setNotice] = useState('');
  const [linked, setLinked] = useState(() => linkedCredential(router?.state.location.searchStr || window.location.search));
  const hadLinked = useRef(linked !== null);
  // Cleared once the link is used, not on arrival: a reload after a failed read still opens the form.
  useEffect(() => { if (hadLinked.current && !linked) clearLinkedQuery(['type'], router); }, [linked, router]);
  // A reminder's link opens the renewal form for its type once the credentials are read, and only once.
  if (linked && own.data) {
    setLinked(null);
    const hit = own.data.holder ? linkedSubmission(own.data.credentials, linked) : null;
    if (hit) setOpen(hit);
  }
  if (!own.data?.holder || !own.data.credentials.length) return null;
  return <PageSection className={className ?? ''} title={text('ownTitle')} description={text('ownDescription')}>
    {notice && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{notice}</p>}
    <OwnCredentialList credentials={own.data.credentials} today={own.data.today} submit={credential => { setNotice(''); setOpen(credential); }}/>
    {open && <SubmitDialog type={open.type} send={input => client.submitOwn(input)} close={() => setOpen(null)}
      sent={message => { setOpen(null); setNotice(message); void cache.invalidateQueries({ queryKey: key }); }}/>}
  </PageSection>;
}
