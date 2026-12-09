// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PrivatePack } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { useBootstrap } from '../../../app/context.js';
import { formatCount } from '../../../lib/count.js';
import { displayLocale } from '../../../lib/i18n.js';
import { Button } from '../../../components/ui/button.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { privatePacksClient, privatePacksKey, type PrivatePacksClient } from './api.js';
import { PrivatePackEditor } from './editor.js';
import { text } from './messages.js';

/** The settings section's entry, with the app's own client. */
export function PrivatePacksSection() { return <PrivatePacksSettings/>; }
/** The "Private lesson packs" settings section: the pack catalog, apart from class packs. */
export function PrivatePacksSettings({ client = privatePacksClient }: { client?: PrivatePacksClient }) {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym;
  const cache = useQueryClient(), key = privatePacksKey(gym?.id ?? '');
  const [archived, setArchived] = useState(false), [editor, setEditor] = useState<PrivatePack | 'new' | null>(null);
  const packs = useQuery({ queryKey: key, enabled: Boolean(gym), queryFn: () => client.packs() });
  const taxes = useQuery({ queryKey: [...key, 'taxes'], enabled: Boolean(gym), queryFn: () => client.taxes() });
  // Read when the editor opens; the lesson type list isn't there while private lessons are off.
  const types = useQuery({ queryKey: [...key, 'lesson-types'], enabled: Boolean(gym) && editor !== null, queryFn: () => client.lessonTypes() });
  const refresh = () => { setEditor(null); void cache.invalidateQueries({ queryKey: key }); };
  const rows = packs.data?.filter(pack => archived || pack.active);
  return <section aria-label={text('catalogTitle')} className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{text('catalogTitle')}</h2>
    {(bootstrap.isPending || packs.isPending || taxes.isPending) && <LoadingState/>}
    {(packs.isError || taxes.isError) && <ErrorState onRetry={() => { void packs.refetch(); void taxes.refetch(); }}/>}
    {gym && packs.data && taxes.data && <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <CheckboxField label={text('showArchived')} checked={archived} onChange={event => setArchived(event.target.checked)}/>
        <Button onClick={() => setEditor('new')}>{text('createPack')}</Button>
      </div>
      {!rows?.length && <EmptyState title={text('noPacks')} description={text('noPacksHelp')}/>}
      <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{rows?.map(pack => <li key={pack.id} className="min-w-0 space-y-2 rounded-lg border border-border p-4">
        <h3 className="font-semibold wrap-anywhere">{pack.name}</h3>
        <p className="text-sm text-muted-foreground wrap-anywhere">{text(pack.active ? 'active' : 'archived')} · {pack.lessonTypeName}</p>
        <p>{formatMinorUnits(pack.amountCents, pack.currency, displayLocale())} · {text('lessonCount', { count: formatCount(pack.lessons) })}</p>
        <p>{pack.expiryDays === null ? text('neverExpires') : text('expiresDays', { count: pack.expiryDays, number: formatCount(pack.expiryDays) })}</p>
        <Button wrap variant="outline" className="w-full sm:w-auto" onClick={() => setEditor(pack)}>{text('editNamed', { name: pack.name })}</Button>
      </li>)}</ul>
      {editor && (types.isPending ? <LoadingState/> : <PrivatePackEditor {...(editor === 'new' ? {} : { record: editor })} currency={gym.currency}
        taxes={taxes.data} lessonTypes={types.data ?? null} client={client} close={() => setEditor(null)} saved={refresh}/>)}
    </>}
  </section>;
}
