// SPDX-License-Identifier: AGPL-3.0-only
// The portal's Credentials page: each household member the login reads, with their credentials, states and history; an
// adult sends their own in, the payer a child's.
import { useEffect, useRef, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { portalCredentialContracts, type OwnCredential, type PortalCredentialMember } from '@plaingym/shared/contracts';
import { refusalError } from '../../lib/api.js';
import { parseResponse } from '../../lib/response.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { Page, PageHeader, PageSection } from '../../components/ui/page.js';
import { PortalRecovery } from '../portal/household/recovery.js';
import { householdTransport, usePortalScope, type PortalScope } from '../portal/household/api.js';
import { OwnCredentialList } from './own-credentials.js';
import { SubmitDialog } from './submit-dialog.js';
import { clearLinkedQuery, linkedCredential, linkedSubmission, submissionForm, submissionsText as text, type SubmissionInput } from './submissions.js';

/** The portal's two calls; the submission goes as a form through the open household's transport. */
export function createPortalCredentialClient(scope: PortalScope, fetcher: typeof fetch = fetch) {
  return {
    list: async () => scope.own(await scope.call(portalCredentialContracts.credentials)).data,
    submit: (memberId: string, input: SubmissionInput) => scope.run(async () => {
      const response = await householdTransport(scope.key[4] ?? '', fetcher)(portalCredentialContracts.submit.path, { method: 'POST',
        body: submissionForm(input, { memberId }), credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!response.ok) throw await refusalError(response, response.status === 409 ? 'conflict' : 'request_failed');
      return scope.own(parseResponse(portalCredentialContracts.submit.response, await response.json())).data;
    }),
  };
}

export function PortalCredentialsPage({ fetcher }: { fetcher?: typeof fetch }) {
  const scope = usePortalScope(), cache = useQueryClient(), client = createPortalCredentialClient(scope, fetcher);
  const key = [...scope.key, 'credentials'] as const;
  const data = useQuery({ queryKey: key, enabled: scope.ready, staleTime: 0, queryFn: () => client.list() });
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const [open, setOpen] = useState<{ member: PortalCredentialMember; credential: OwnCredential } | null>(null), [notice, setNotice] = useState('');
  const [linked, setLinked] = useState(() => linkedCredential(router?.state.location.searchStr || window.location.search));
  const hadLinked = useRef(linked !== null);
  // Cleared once the link is used, not on arrival: a reload after a failed read still opens the form.
  useEffect(() => { if (hadLinked.current && !linked) clearLinkedQuery(['member', 'type'], router); }, [linked, router]);
  const view = data.data;
  // A reminder's link opens the renewal form for its member and type once the page has them, and only once.
  if (linked && view) {
    setLinked(null);
    const hit = view.members.flatMap(member => linked.memberId && member.id !== linked.memberId ? [] : [member])
      .map(member => ({ member, credential: linkedSubmission(member.credentials, linked) })).find(entry => entry.credential);
    if (hit?.credential) setOpen({ member: hit.member, credential: hit.credential });
  }
  // Only members something applies to: a household with none sees the empty state, not a list of names.
  const shown = view?.members.filter(member => member.credentials.length > 0) ?? [];
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('portalTitle')} description={text('portalDescription')}/>
    {notice && <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm">{notice}</p>}
    {data.isPending || (!view && scope.settling) ? <LoadingState label={text('loading')}/>
      : !view ? <ErrorState message={text('error')} onRetry={() => void data.refetch()}/>
        : !shown.length ? <EmptyState title={text('noneMember')} description={text('portalDescription')}/>
          : shown.map(member => <PageSection key={member.id} title={member.name}>
            <OwnCredentialList credentials={member.credentials} today={view.today} holderName={view.members.length > 1 ? member.name : undefined}
              submit={credential => { setNotice(''); setOpen({ member, credential }); }}/>
          </PageSection>)}
    {open && <SubmitDialog type={open.credential.type} holderName={open.member.name}
      send={input => client.submit(open.member.id, input)} close={() => setOpen(null)}
      sent={message => { setOpen(null); setNotice(message); void cache.invalidateQueries({ queryKey: key }); }}/>}
  </PortalRecovery></Page>;
}
/** The registered portal page. */
export function PortalCredentialsView() { return <PortalCredentialsPage/>; }
