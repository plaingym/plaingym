// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Discount } from '@plaingym/shared/contracts';
import { calendarDateLabel } from '../../../lib/instant.js';
import { Button } from '../../../components/ui/button.js';
import { Badge } from '../../../components/ui/table.js';
import { catalogCard } from '../catalog/format.js';
import { CatalogHeader } from '../catalog/header.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { LoadingState, ErrorState, EmptyState } from '../../../components/ui/states.js';
import { billingClient, loadCatalog, type BillingClient } from '../catalog/api.js';
import { discountClient, type DiscountClient } from './api.js';
import { DiscountEditor } from './editor.js';
import { benefit, text } from './messages.js';

export function DiscountCatalog({ gymId, client = discountClient, billing = billingClient }: { gymId: string; client?: DiscountClient; billing?: BillingClient }) {
  const cache = useQueryClient(), [inactive, setInactive] = useState(false), [editor, setEditor] = useState<Discount | 'new' | null>(null);
  const data = useQuery({ queryKey: ['billing', gymId, 'discounts'], queryFn: () => client.list() });
  const options = useQuery({ queryKey: ['billing', gymId, 'catalog'], queryFn: () => loadCatalog(billing) });
  const choices = options.data && { plans: options.data.plans, currency: options.data.settings.currency };
  const close = (reload = false) => { setEditor(null); if (reload) void cache.invalidateQueries({ queryKey: ['billing', gymId, 'discounts'] }); };
  const rows = data.data?.filter(row => inactive || row.active);
  return <section aria-label={text('title')} className="min-w-0 space-y-3 border-t pt-5">
    <CatalogHeader title={text('title')}>{data.data && choices && <Button variant="outline" className="w-full sm:w-auto" onClick={() => setEditor('new')}>{text('create')}</Button>}</CatalogHeader>
    {(data.isPending || options.isPending) && <LoadingState/>}
    {(data.isError || options.isError) && <ErrorState onRetry={() => { void data.refetch(); void options.refetch(); }}/>}
    {data.data && choices && <>
      <CheckboxField label={text('showInactive')} checked={inactive} onChange={event => setInactive(event.target.checked)}/>
      {!rows?.length && <EmptyState title={text(data.data.length ? 'emptyActive' : 'empty')} description={text('emptyHelp')}/>}
      <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{rows?.map(row => <li key={row.id} className={catalogCard}>
        <div className="flex min-w-0 items-start justify-between gap-2"><h3 className="font-semibold">{row.name}</h3><Badge tone={row.active ? 'success' : 'muted'}>{text(row.active ? 'active' : 'inactive')}</Badge></div>
        <p>{benefit(row)}</p><p className="text-sm text-muted-foreground">{row.duration === 'cycles' ? text('forCycles', { cycles: formatCount(row.cycles!), count: row.cycles! }) : row.duration ? text(row.duration) : text('feeOnly')}</p>
        <p className="text-sm text-muted-foreground">{text('uses', { count: formatCount(row.uses), max: row.maxUses === null ? text('unlimited') : formatCount(row.maxUses) })}</p>
        {row.termsLocked && <p className="text-sm text-muted-foreground">{text('lockedShort')}</p>}
        {row.code && <p className="text-sm">{text('code')}: {row.code}</p>}{row.endsOn && <p className="text-sm">{text('endsOnDate', { date: calendarDateLabel(row.endsOn) })}</p>}
        <p className="text-sm">{row.planIds.length ? text('selectedPlans', { names: row.planIds.map(id => choices.plans.find(plan => plan.id === id)?.name ?? text('unavailablePlan')).join(', ') }) : text('allPlans')}</p>
        <Button variant="outline" className="w-full sm:w-auto" aria-label={text('editNamed', { name: row.name })} onClick={() => setEditor(row)}>{text('editButton')}</Button>
      </li>)}</ul>
      {editor && <DiscountEditor {...(editor === 'new' ? {} : { record: editor })} currency={choices.currency} plans={choices.plans} client={client} close={close} saved={() => close(true)}/>}
    </>}
  </section>;
}
