// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { ChargeType, Plan, PlanPriceChangePreview, PlanPriceChangeResult, TaxRate, TaxRateUsage } from '@plaingym/shared/contracts';
import { addDays, localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { EmptyState } from '../../../components/ui/states.js';
import { userNames } from '../../../components/ui/page.js';
import { CatalogHeader } from './header.js';
import { Badge } from '../../../components/ui/table.js';
import { ApiError } from '../../../lib/api.js';
import { cn } from '../../../lib/utils.js';
import { billingClient, loadCatalog, previewPriceChange, type BillingClient } from './api.js';
import { planTermsChanged, PriceChange, priceRefusalText, type PriceChangeState } from './price-change.js';
import { ArchiveConfirmation, CatalogEditor, type CatalogKind, type CatalogRecord } from './editor.js';
import { catalogCard, money, revisionConflict, saveError, say, text } from './format.js';
import { PackCatalog } from '../packs/catalog.js';
import { text as packText } from '../packs/messages.js';
import { DiscountCatalog } from '../discounts/catalog.js';
import { text as discountText } from '../discounts/messages.js';
import { scrollCurrentTab, Tab, tabListClass } from '../../../components/ui/tabs.js';

type Archive = { rate: TaxRate; input: Record<string, unknown>; usage: TaxRateUsage };
const carries = (record: Plan | ChargeType, rate: string) => record.taxRateIds.includes(rate);
const isPlan = (record: CatalogRecord): record is Plan => 'interval' in record;

/** A section of the page with a screen of its own, listed after the plans in the switcher. */
export interface CatalogSection { id: string; label: string; content: ReactNode }

export function CatalogWorkspace({ gymId, client = billingClient, sections = [] }: {
  gymId: string; client?: BillingClient; sections?: readonly CatalogSection[];
}) {
  const cache = useQueryClient(), key = ['billing', gymId, 'catalog'];
  const [kind, setKind] = useState<CatalogKind>('plans'), [editor, setEditor] = useState<CatalogRecord | 'new' | null>(null);
  // The other section being shown, in place of the plans, tax rates or charge types.
  const [otherId, setOtherId] = useState<string | null>(null);
  const other = sections.find(section => section.id === otherId);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [archive, setArchive] = useState<Archive | null>(null);
  const [stale, setStale] = useState(false);
  const [priceChange, setPriceChange] = useState<(PriceChangeState & { result?: PlanPriceChangeResult }) | null>(null);
  const dialogBody = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controls = dialogBody.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
    [...controls ?? []].find(control => !control.closest('[hidden]'))?.focus();
  }, [priceChange]);
  const data = useQuery({ queryKey: key, queryFn: () => loadCatalog(client) });
  /** The private lesson type and pack settings list the rates they can carry, so a rate change refreshes them too. */
  const taxesChanged = () => Promise.all([['privates', gymId, 'catalog'], ['privates', gymId, 'packs']]
    .map(queryKey => cache.invalidateQueries({ queryKey })));
  async function run(work: () => Promise<void>) {
    setBusy(true); setMessage('');
    try { await work(); } catch (error) { setMessage(saveError(error, editor === 'new')); } finally { setBusy(false); }
  }
  /** Archiving a rate that charge types, class packs, private lesson types or packs, or plans carry first shows them and asks to remove it from all of them. */
  async function needsDetach(rate: TaxRate, input: Record<string, unknown>) {
    const { data: usage } = await client.call('getTaxRateUsage', undefined, { taxRateId: rate.id });
    if (!usage.chargeTypes.length && !usage.plans.length && !usage.packs.length
      && !usage.privateLessonTypes.length && !usage.privateLessonPacks.length) return false;
    setArchive({ rate, input, usage }); return true;
  }
  const save = (input: Record<string, unknown>) => run(async () => {
    if (stale) return;
    const record = editor === 'new' ? undefined : editor;
    if (kind === 'plans' && record && isPlan(record) && input.amountCents !== record.amountCents && data.data) {
      if (planTermsChanged(record, input)) { setPriceChange({ kind: 'terms', plan: record, input }); return; }
      const effectiveOn = addDays(localDate(new Date(), data.data.settings.timezone), 30);
      let initial: PlanPriceChangePreview;
      try { initial = await previewPriceChange(client, record.id, Number(input.amountCents), effectiveOn); }
      catch (error) {
        const refused = priceRefusalText(error, record.currency);
        if (refused) { setMessage(refused); return; }
        if (error instanceof ApiError && error.status === 409) { setStale(revisionConflict(error)); await cache.invalidateQueries({ queryKey: key }); }
        throw error;
      }
      if (initial.plan.revision !== record.revision) {
        setStale(true); setMessage(text('pcConflict')); await cache.invalidateQueries({ queryKey: key }); return;
      }
      if (initial.total > 0) { setPriceChange({ kind: 'price', plan: record, input, initial }); return; }
    }
    // Only archiving an active rate needs the detach; a rate archived before that rule stays editable as it is.
    const archiving = kind === 'taxes' && record && 'rateMillionths' in record && record.active && input.active === false ? record : undefined;
    if (archiving && await needsDetach(archiving, input)) return;
    const operation = kind === 'plans' ? record ? 'updatePlan' : 'createPlan' : kind === 'taxes' ? record ? 'updateTaxRate' : 'createTaxRate' : record ? 'updateChargeType' : 'createChargeType';
    const params = record ? { [kind === 'plans' ? 'planId' : kind === 'taxes' ? 'taxRateId' : 'chargeTypeId']: record.id } : {};
    try { await client.call(operation, input, params); } catch (error) {
      // Something attached the rate since the check: show what carries it now.
      if (archiving && error instanceof ApiError && error.status === 409 && error.reason.includes('tax_rate_attached') && await needsDetach(archiving, input)) return;
      if (error instanceof ApiError && error.status === 409) { setStale(Boolean(record) && revisionConflict(error)); await cache.invalidateQueries({ queryKey: key }); }
      throw error;
    }
    setEditor(null); await cache.invalidateQueries({ queryKey: key });
    if (kind === 'taxes') await taxesChanged();
  });
  const confirmArchive = () => run(async () => {
    if (!archive) return;
    try { await client.call('updateTaxRate', { ...archive.input, active: false, detach: true }, { taxRateId: archive.rate.id }); } catch (error) {
      // The rate changed since the panel opened: close it and reload, so a retry starts from what is there now.
      if (error instanceof ApiError && error.status === 409) { setArchive(null); setStale(Boolean(editor) && editor !== 'new' && revisionConflict(error)); await cache.invalidateQueries({ queryKey: key }); }
      throw error;
    }
    setArchive(null); setEditor(null); await cache.invalidateQueries({ queryKey: key });
    await taxesChanged();
  });
  const reloadEditor = () => run(async () => {
    if (!editor || editor === 'new') return;
    const result = await data.refetch({ throwOnError: true });
    const fresh = result.data?.[kind].find(record => record.id === editor.id);
    if (!fresh) { setMessage(text('missingRecord')); return; }
    setEditor(fresh); setStale(false); setMessage(text('reloaded'));
  });
  const removeEverywhere = (rate: TaxRate) => run(async () => {
    setEditor(null); setStale(false);
    if (!await needsDetach(rate, { revision: rate.revision, active: false })) await cache.invalidateQueries({ queryKey: key });
  });
  const removeArchived = (record: Plan | ChargeType, archived: readonly TaxRate[]) => run(async () => {
    const input = { revision: record.revision, taxRateIds: record.taxRateIds.filter(id => !archived.some(rate => rate.id === id)) };
    try { await client.call('interval' in record ? 'updatePlan' : 'updateChargeType', input, 'interval' in record ? { planId: record.id } : { chargeTypeId: record.id }); } catch (error) {
      // A retry reads the revision from the list, so the list has to catch up.
      if (error instanceof ApiError && error.status === 409) await cache.invalidateQueries({ queryKey: key });
      throw error;
    }
    await cache.invalidateQueries({ queryKey: key });
  });
  const reset = () => { setEditor(null); setArchive(null); setMessage(''); setStale(false); };
  const switchTo = (value: CatalogKind) => { setKind(value); setOtherId(null); reset(); };
  const catalogTab = (value: CatalogKind) => ({ id: value as string, label: text(value), current: !other && value === kind, open: () => switchTo(value) });
  const tabs = [catalogTab('plans'),
    ...sections.map(({ id, label }) => ({ id, label, current: other?.id === id, open: () => { setOtherId(id); reset(); } })),
    catalogTab('taxes'), catalogTab('charges')];
  const strip = useRef<HTMLElement>(null), activeTab = tabs.find(tab => tab.current)?.id;
  useLayoutEffect(() => { scrollCurrentTab(strip.current); }, [activeTab, sections.length]);
  const closeEditor = () => { setEditor(null); setArchive(null); setMessage(''); setStale(false); };
  const notice = (message || stale) && <Alert variant={!stale && message === text('reloaded') ? 'info' : 'error'} focusOnReveal className="space-y-3"><p>{message || text('conflict')}</p>{stale && <Button className="w-full sm:w-auto" variant="outline" disabled={busy} onClick={() => void reloadEditor()}>{text('reloadRecord')}</Button>}</Alert>;
  return <div className={cn('min-w-0 space-y-5', userNames)}>
    <div><h1 className="text-2xl font-semibold">{text('title')}</h1><p className="mt-1 text-muted-foreground">{text('help')}</p></div>
    <nav ref={strip} className={tabListClass} aria-label={text('sections')}>{tabs.map(tab => <Tab key={tab.id} current={tab.current} aria-pressed={tab.current} disabled={busy} onClick={tab.open}>{tab.label}</Tab>)}</nav>
    {other?.content}
    {!other && data.isPending && <p role="status" data-loading>{text('loading')}</p>}
    {!other && data.isError && <Alert variant="error" role="alert">{text('error')} <Button variant="outline" onClick={() => void data.refetch()}>{text('retry')}</Button></Alert>}
    {!other && data.data && <>
      {!editor && !archive && notice}
      {(editor || archive) && <Dialog title={!editor && archive ? say(archive.rate.active ? 'archiveTitle' : 'detachTitle', { name: archive.rate.name }) : text(priceChange ? priceChange.result ? 'pcResult' : 'pcTitle' : (editor === 'new' ? 'create.' : 'edit.') + kind)} size={priceChange ? 'wide' : 'default'} closeLabel={text('closeEditor')} dismissible={!busy && !priceChange} onClose={closeEditor}>
      <div ref={dialogBody}>
      {priceChange && <PriceChange {...priceChange} client={client} cancel={() => setPriceChange(null)}
        onResult={result => setPriceChange(current => current && { ...current, result })}
        done={async () => { await cache.invalidateQueries({ queryKey: key }); setPriceChange(null); setEditor(null); }}
        reload={async () => {
          const refreshed = await data.refetch({ throwOnError: true });
          const plan = refreshed.data?.plans.find(plan => plan.id === priceChange.plan.id);
          if (!plan) throw new Error('Plan missing');
          setEditor(plan); setPriceChange(null); setStale(false); setMessage(text('reloaded'));
        }}/>}
      <div hidden={!!priceChange} className="space-y-4">
      {notice}
      {archive && <ArchiveConfirmation rate={archive.rate} usage={archive.usage} busy={busy} confirm={confirmArchive} cancel={() => { setArchive(null); setMessage(''); }}/>}
      {editor && <CatalogEditor key={kind + (editor === 'new' ? 'new' : editor.id)} kind={kind} {...(editor === 'new' ? {} : { record: editor })} currency={data.data.settings.currency} taxes={data.data.taxes} busy={busy} locked={archive !== null} stale={stale} save={save}/>}
      </div></div></Dialog>}
      <section aria-label={text(kind)} className="min-w-0 space-y-3">
      <CatalogHeader title={text(kind)}>{!editor && !archive && <Button className="w-full sm:w-auto" onClick={() => { setEditor('new'); setStale(false); }}>{text('create.' + kind)}</Button>}</CatalogHeader>
      {!data.data[kind].length && <EmptyState title={text('empty.' + kind)} description={text('emptyHelp.' + kind)}/>}
      <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{data.data[kind].map(record => {
        const priced = 'taxRateIds' in record ? record : undefined;
        const archived = priced ? data.data.taxes.filter(rate => !rate.active && carries(priced, rate.id)) : [];
        const carriers = 'rateMillionths' in record && !record.active ? [...data.data.plans, ...data.data.charges].filter(item => carries(item, record.id)).length : 0;
        return <li key={record.id} className={catalogCard}>
          <div className="flex min-w-0 items-start justify-between gap-2"><h3 className="font-semibold">{record.name}</h3><Badge tone={record.active ? 'success' : 'muted'}>{text(record.active ? 'active' : 'inactive')}</Badge></div>
          {'amountCents' in record ? <p>{'interval' in record ? say(record.interval === 'annual' ? 'perYear' : 'perMonth', { amount: money(record.amountCents, record.currency) }) : money(record.amountCents, record.currency)}</p> : <p>{record.rateMillionths / 10_000}% · {text(record.inclusive ? 'inclusive' : 'exclusive')}</p>}
          {'signupFeeCents' in record && record.signupFeeCents > 0 && <p className="text-sm text-muted-foreground">{say('signupFeeAmount', { amount: money(record.signupFeeCents, record.currency) })}</p>}
          {'trialDays' in record && record.trialDays > 0 && <p className="text-sm text-muted-foreground">{say('trialDaysCount', { count: record.trialDays, days: formatCount(record.trialDays) })}</p>}
          {priced && archived.length > 0 && <Alert role="note" className="mt-3 space-y-2">
            <p>{say('interval' in priced ? 'archivedOnPlan' : 'archivedOnCharge', { names: archived.map(rate => rate.name).join(', ') })}</p>
            <Button wrap variant="outline" className="w-full sm:w-auto" disabled={busy} onClick={() => void removeArchived(priced, archived)}>{say('removeArchived', { name: record.name })}</Button>
          </Alert>}
          {carriers > 0 && 'rateMillionths' in record && <Alert role="note" className="mt-3 space-y-2">
            <p>{say('archivedRate', { count: formatCount(carriers) })}</p>
            <Button wrap variant="outline" className="w-full sm:w-auto" disabled={busy} onClick={() => void removeEverywhere(record)}>{say('removeEverywhere', { name: record.name })}</Button>
          </Alert>}
          <Button className="w-full sm:w-auto" variant="outline" aria-label={say('editNamed', { name: record.name })} onClick={() => { setEditor(record); setArchive(null); setMessage(''); setStale(false); }} disabled={busy || (editor !== 'new' && editor?.id === record.id)}>{text('edit')}</Button>
        </li>;
      })}</ul>
      </section>
    </>}
  </div>;
}
export function CatalogPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <p role="status" data-loading>{text('loading')}</p>;
  if (!bootstrap.data?.session || !canStaff(bootstrap.data.session.roles, 'plans.manage')) return <Alert variant="error">{text('noAccess')}</Alert>;
  const gymId = bootstrap.data.gym.id;
  return <div className={cn('space-y-5', userNames)} key={gymId}><CatalogWorkspace gymId={gymId} sections={[
    { id: 'packs', label: packText('catalogTitle'), content: <PackCatalog gymId={gymId}/> },
    { id: 'discounts', label: discountText('title'), content: <DiscountCatalog gymId={gymId}/> },
  ]}/></div>;
}
