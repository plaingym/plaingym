// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ClassPack } from '@plaingym/shared/contracts';
import { catalogCard, money } from '../catalog/format.js';
import { CatalogHeader } from '../catalog/header.js';
import { Button } from '../../../components/ui/button.js';
import { Badge } from '../../../components/ui/table.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { LoadingState, ErrorState, EmptyState } from '../../../components/ui/states.js';
import { packCatalogKey, packClient, type PackClient } from './api.js';
import { PackEditor } from './editor.js';
import { text } from './messages.js';

export function PackCatalog({ gymId, client = packClient }: { gymId: string; client?: PackClient }) {
  // Under the catalog key, so the tax section's refreshes (an archive that detaches a rate, a new rate) reload packs too.
  const cache = useQueryClient(), key = ['billing', gymId, 'catalog', 'pack-settings'];
  const [archived, setArchived] = useState(false), [editor, setEditor] = useState<ClassPack | 'new' | null>(null);
  const data = useQuery({ queryKey: key, queryFn: async () => {
    const [taxes, settings] = await Promise.all([client.taxes(), client.settings()]);
    return { taxes, currency: settings.currency };
  } });
  const refresh = () => { setEditor(null); void cache.invalidateQueries({ queryKey: ['billing', gymId] }); };
  const packs = useQuery({ queryKey: packCatalogKey(gymId), queryFn: () => client.packs() });
  const rows = packs.data?.filter(pack => archived || pack.active);
  return <section aria-label={text('catalogTitle')} className="min-w-0 space-y-3 border-t pt-5">
    <CatalogHeader title={text('catalogTitle')}>{data.data && packs.data && <Button variant="outline" className="w-full sm:w-auto" onClick={() => setEditor('new')}>{text('createPack')}</Button>}</CatalogHeader>
    {(data.isPending || packs.isPending) && <LoadingState/>}{(data.isError || packs.isError) && <ErrorState onRetry={() => { void data.refetch(); void packs.refetch(); }}/> }
    {data.data && packs.data && <>
      <CheckboxField label={text('showArchived')} checked={archived} onChange={event => setArchived(event.target.checked)}/>
      {!rows?.length && <EmptyState title={text(packs.data.length ? 'noActiveShown' : 'noPacks')} description={text('noPacksHelp')}/>}
      <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{rows?.map(pack => <li key={pack.id} className={catalogCard}>
        <div className="flex min-w-0 items-start justify-between gap-2"><h3 className="font-semibold">{pack.name}</h3><Badge tone={pack.active ? 'success' : 'muted'}>{text(pack.active ? 'active' : 'archived')}</Badge></div>
        <p>{money(pack.amountCents, pack.currency)} · {text('creditCount', { count: formatCount(pack.credits) })}</p>
        <p className="text-sm text-muted-foreground">{pack.expiryDays === null ? text('neverExpires') : text('expiresDays', { days: formatCount(pack.expiryDays), count: pack.expiryDays })}</p>
        <Button variant="outline" className="w-full sm:w-auto" aria-label={text('editNamed', { name: pack.name })} onClick={() => setEditor(pack)}>{text('edit')}</Button>
      </li>)}</ul>
      {editor && <PackEditor {...(editor === 'new' ? {} : { record: editor })} currency={data.data.currency} taxes={data.data.taxes} client={client} close={refresh} saved={refresh}/>}
    </>}
  </section>;
}
