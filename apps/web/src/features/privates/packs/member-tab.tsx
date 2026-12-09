// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useRef, useState, type FormEvent } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import { sellPrivatePackRequestSchema, type PrivateCreditLotView, type PrivatePack } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import type { ExtensionViewProps } from '../../../lib/registries.js';
import { formatCount } from '../../../lib/count.js';
import { displayLocale } from '../../../lib/i18n.js';
import { instantLabel } from '../../../lib/instant.js';
import { Alert, useRevealed } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Pager } from '../../../components/ui/pager.js';
import { Select } from '../../../components/ui/select.js';
import { LoadingState, ErrorState } from '../../../components/ui/states.js';
import { InvoiceDetails, type InvoiceAccess } from '../../billing/invoices/detail.js';
import { privatePacksClient, privatePacksKey, type PrivatePacksClient } from './api.js';
import { failure, text } from './messages.js';
import { lotSource, RemoveCreditsDialog } from './remove-dialog.js';

const pageSize = 25;

/** Sells one of the active packs to the member as a one-off invoice, due on the chosen date. */
export function PrivatePackSaleForm({ memberId, packs, today, client, close, sold }: {
  memberId: string; packs: PrivatePack[]; today: string; client: PrivatePacksClient; close(): void; sold(invoiceId: string): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const inFlight = useRef(false), packField = useId();
  const active = packs.filter(pack => pack.active);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const form = new FormData(event.currentTarget), packId = String(form.get('packId'));
    const input = sellPrivatePackRequestSchema.safeParse({ memberId, dueOn: form.get('dueOn') });
    if (!input.success || !active.some(pack => pack.id === packId)) { setError(text('invalidSale')); return; }
    inFlight.current = true; setBusy(true); setError('');
    try { const result = await client.call('sellPrivatePack', input.data, { packId }); sold(result.data.id); }
    catch (cause) { setError(failure(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text('sell')} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form className="min-w-0 space-y-4" onSubmit={event => void submit(event)}>
      <p>{text('saleHelp')}</p>{error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {!active.length ? <p>{text('noActivePacks')}</p> : <fieldset disabled={busy} className="min-w-0 space-y-4">
        <div className="min-w-0"><Label htmlFor={packField}>{text('pack')}</Label><Select id={packField} name="packId" required>{active.map(pack =>
          <option key={pack.id} value={pack.id}>{text('packOption', { name: pack.name, price: formatMinorUnits(pack.amountCents, pack.currency, displayLocale()),
            count: formatCount(pack.lessons), lessonType: pack.lessonTypeName })}</option>)}</Select></div>
        <Label className="block min-w-0">{text('dueOn')}<Input name="dueOn" type="date" required defaultValue={today}/></Label>
      </fieldset>}
      <DialogActions>
        <Button type="submit" disabled={busy || !active.length}>{text(busy ? 'working' : 'sell')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}

/** A member's private lesson credits per lesson type, the lots they come from, their history, and the sale of a pack. */
export function PrivateCreditsPanel({ gymId, memberId, timezone, access, enabled, client = privatePacksClient }: {
  gymId: string; memberId: string; timezone: string; access: InvoiceAccess; enabled: boolean; client?: PrivatePacksClient;
}) {
  const cache = useQueryClient(), key = ['privates', gymId, 'credits', memberId];
  const [offset, setOffset] = useState(0), [selling, setSelling] = useState(false), [invoiceId, setInvoiceId] = useState<string | null>(null);
  const [refreshUntil, setRefreshUntil] = useState(0), [removing, setRemoving] = useState<PrivateCreditLotView | null>(null);
  // Removing a lot's last credit takes its button away, so the focus moves to the result. A new object each time reveals it again.
  const [removed, setRemoved] = useState<object | null>(null), revealed = useRevealed<HTMLDivElement>(removed);
  // Keep the current page on screen while the next one loads, so the pager keeps its place and focus.
  const credits = useQuery({ queryKey: [...key, offset], queryFn: () => client.credits(memberId, offset), placeholderData: keepPreviousData,
    // A paid invoice's credits arrive with its paid effect, a moment later; follow it briefly after a sale or a payment.
    refetchInterval: () => Date.now() < refreshUntil ? 2000 : false });
  const packs = useQuery({ queryKey: privatePacksKey(gymId), queryFn: () => client.packs(), enabled: access.record && selling });
  const date = (value: string) => instantLabel(value, timezone);
  const names = new Map(credits.data?.data.balances.map(row => [row.lessonTypeId, row.lessonTypeName]));
  const invoice = (id: string | null, number: number | null) => id === null || number === null ? null
    : <Button variant="link" className="w-full sm:w-auto" onClick={() => setInvoiceId(id)}>{text('invoiceNumber', { number })}</Button>;
  return <section aria-label={text('tabTitle')} className="min-w-0 space-y-5">
    <h2 className="text-lg font-semibold">{text('tabTitle')}</h2>
    {!enabled && <Alert>{text('off')}</Alert>}
    {credits.isPending && <LoadingState/>}{credits.isError && <ErrorState onRetry={() => void credits.refetch()}/>}
    {credits.data && <>
      <div className="space-y-3">
        {!credits.data.data.balances.length ? <p className="text-muted-foreground">{text('noBalances')}</p>
          : <ul className="space-y-1">{credits.data.data.balances.map(row => <li key={row.lessonTypeId} className="text-lg font-semibold wrap-anywhere">
            {text('balance', { name: row.lessonTypeName, count: formatCount(row.balance) })}</li>)}</ul>}
        <p className="text-sm text-muted-foreground">{text('refreshHelp')}</p>
        <Button variant="outline" disabled={credits.isFetching} onClick={() => void credits.refetch()}>{text('refresh')}</Button>
      </div>
      <div className="space-y-3"><h3 className="font-semibold">{text('lots')}</h3>
        {removed && <Alert ref={revealed} tabIndex={-1}>{text('removed')}</Alert>}
        {!credits.data.data.lots.length && <p className="text-muted-foreground">{text('noLots')}</p>}
        <ul className="grid min-w-0 gap-3 lg:grid-cols-2">{credits.data.data.lots.map(lot => <li key={lot.id} className="min-w-0 space-y-2 rounded-lg border border-border p-4">
          <p className="font-medium wrap-anywhere">{text('remaining', { name: names.get(lot.lessonTypeId) ?? '', count: formatCount(lot.remaining) })}</p>
          <p>{lot.expiresAt ? text('expiresAt', { date: date(lot.expiresAt) }) : text('neverExpires')}</p>
          {lot.saleId === null && <p className="text-sm text-muted-foreground">{lotSource(lot)}</p>}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">{invoice(lot.invoiceId, lot.invoiceNumber)}
            {access.record && <Button variant="outline" className="w-full sm:w-auto" onClick={() => { setRemoved(null); setRemoving(lot); }}
              aria-label={text('removeNamed', { name: names.get(lot.lessonTypeId) ?? '', source: lotSource(lot) })}>{text('remove')}</Button>}</div>
        </li>)}</ul>
      </div>
      <div className="space-y-3"><h3 className="font-semibold">{text('ledger')}</h3>
        {!credits.data.data.entries.length && <p className="text-muted-foreground">{text('noEntries')}</p>}
        <ul className="space-y-3">{credits.data.data.entries.map(entry => <li key={entry.id} className="min-w-0 space-y-2 rounded-lg border border-border p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-between">
            <p className="font-medium wrap-anywhere">{text(entry.kind === 'grant' && !entry.saleId ? 'kind.cancelGrant' : 'kind.' + entry.kind)} · {text('entryCount', { name: names.get(entry.lessonTypeId) ?? '',
              count: formatCount(entry.credits) })}</p>
            <p className="text-sm text-muted-foreground">{date(entry.createdAt)}</p>
          </div>
          {entry.reason && <p className="whitespace-pre-wrap wrap-anywhere">{entry.reason}</p>}{invoice(entry.invoiceId, entry.invoiceNumber)}
        </li>)}</ul>
        <Pager offset={offset} total={credits.data.pagination.total} limit={pageSize} disabled={credits.isPlaceholderData} onChange={setOffset}
          previousLabel={text('previous')} nextLabel={text('next')}>
          <span>{text('page', { start: formatCount(Math.min(offset + 1, credits.data.pagination.total)),
            end: formatCount(Math.min(offset + pageSize, credits.data.pagination.total)), total: formatCount(credits.data.pagination.total) })}</span>
        </Pager>
      </div>
    </>}
    {access.record && enabled && <Button className="w-full sm:w-auto" onClick={() => setSelling(true)}>{text('sell')}</Button>}
    {selling && access.record && <>
      {packs.isPending && <LoadingState/>}{packs.isError && <ErrorState onRetry={() => void packs.refetch()}/>}
      {packs.data && <PrivatePackSaleForm memberId={memberId} packs={packs.data} today={localDate(new Date(), timezone)} client={client}
        close={() => setSelling(false)} sold={id => {
          setSelling(false); setOffset(0); setRefreshUntil(Date.now() + 60_000); setInvoiceId(id);
          void cache.invalidateQueries({ queryKey: key });
        }}/>}
    </>}
    {removing && access.record && <RemoveCreditsDialog memberId={memberId} lot={removing} lessonTypeName={names.get(removing.lessonTypeId) ?? ''} client={client}
      close={() => setRemoving(null)} failed={() => void cache.invalidateQueries({ queryKey: key })} removed={() => {
        setRemoving(null); setOffset(0); setRemoved({}); void cache.invalidateQueries({ queryKey: key });
      }}/>}
    {invoiceId && <Dialog size="wide" title={text('invoice')} closeLabel={text('close')} onClose={() => setInvoiceId(null)}>
      <InvoiceDetails key={invoiceId} gymId={gymId} invoiceId={invoiceId} access={access} onCreditChange={() => setRefreshUntil(Date.now() + 60_000)}/>
    </Dialog>}
  </section>;
}

/** The member profile's "Private lessons" tab. It stays while private lessons are off, so staff still see credits already sold. */
export function PrivateCreditsTab({ memberId }: ExtensionViewProps) {
  const bootstrap = useBootstrap(), roles = bootstrap.data?.session?.roles ?? [];
  if (bootstrap.isPending) return <LoadingState/>;
  if (bootstrap.isError && !bootstrap.data) return <ErrorState onRetry={() => void bootstrap.refetch()}/>;
  if (!memberId || !bootstrap.data || !canStaff(roles, 'billing.read')) return <Alert variant="error">{text('denied')}</Alert>;
  const gym = bootstrap.data.gym;
  return <PrivateCreditsPanel key={gym.id + memberId} gymId={gym.id} memberId={memberId} timezone={gym.timezone}
    enabled={gym.enabledModules.includes('privates')}
    access={{ record: canStaff(roles, 'payments.record'), refund: canStaff(roles, 'refunds.create'), links: canStaff(roles, 'links.send'),
      settleDebit: canStaff(roles, 'integrations.manage') }}/>;
}
