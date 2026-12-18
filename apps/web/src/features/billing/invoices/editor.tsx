// SPDX-License-Identifier: AGPL-3.0-only
import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import { t } from '../../../lib/i18n.js';
import { invoiceError, type InvoiceClient } from './api.js';
import { amountInputPattern, text, money, parseMinorUnits } from './format.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { Autocomplete } from '../../../components/ui/autocomplete.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Select, CheckboxField } from '../../../components/ui/select.js';
import { Alert } from '../../../components/ui/alert.js';
import { LoadingState, ErrorState } from '../../../components/ui/states.js';

/** `custom` is the right to bill any amount (payments.custom); `catalog` the right to add a charge type (plans.manage). */
export function OneOffEditor({ gymId, householdId, custom, catalog, client, close, created }: {
  gymId: string; householdId?: string; custom: boolean; catalog: boolean; client: InvoiceClient; close: () => void; created: (invoiceId: string) => void;
}) {
  const bootstrap = useBootstrap();
  const gym = bootstrap.data?.gym;
  const [search, setSearch] = useState(''), [chosen, setChosen] = useState(householdId ?? '');
  const [chosenSource, setSource] = useState<string | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const setup = useQuery({ queryKey: ['billing', gymId, 'invoice-editor'], queryFn: async () => {
    const [charges, taxes] = await Promise.all([client.charges(), client.taxes()]); return { charges, taxes };
  } });
  // The form starts on a custom amount when the user may bill one and the gym has no active charge type, else on a charge
  // type. The choice is made once, from charge types read for this editor or still fresh (a stale cached copy waits for its
  // refetch, so a charge type added since doesn't open on the wrong source), and a later background read never switches it.
  const current = setup.data && (setup.isFetchedAfterMount || !setup.isStale) ? setup.data : undefined;
  if (chosenSource === null && current) setSource(custom && !current.charges.some(c => c.active) ? 'custom' : 'charge_type');
  // Without payments.custom the editor offers (and posts) only catalog charge types, even if the role changes mid-edit.
  const source = custom ? chosenSource ?? 'charge_type' : 'charge_type';
  const homes = useQuery({ queryKey: ['billing', gymId, 'household-search', search], queryFn: () => client.households(search), enabled: !householdId });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!setup.data || !gym || !chosen || busy) return;
    const form = new FormData(event.currentTarget); setBusy(true); setError('');
    try {
      const body = source === 'charge_type' ? { source, householdId: chosen, dueOn: form.get('dueOn'), chargeTypeId: form.get('chargeTypeId') }
        : { source, householdId: chosen, dueOn: form.get('dueOn'), description: form.get('description'),
          amountCents: parseMinorUnits(String(form.get('amount')), gym.currency), currency: gym.currency, taxRateIds: form.getAll('taxRateIds') };
      const result = await client.call('createOneOffInvoice', body); created(result.data.id);
    } catch (error) { setError(invoiceError(error)); } finally { setBusy(false); }
  }
  return <Dialog title={text('create')} closeLabel={text('close')} dismissible={!busy} onClose={close}>
    {(setup.isPending || bootstrap.isPending || (setup.data && chosenSource === null)) && <LoadingState/>}{setup.isError && !setup.data && <ErrorState onRetry={() => void setup.refetch()}/>}
    {bootstrap.isError && !bootstrap.data && <ErrorState onRetry={() => void bootstrap.refetch()}/>}
    {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
    {setup.data && gym && chosenSource !== null && <form className="space-y-4" onSubmit={event => void submit(event)}>
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        {!householdId && <>
          <Autocomplete label={text('searchHousehold')} query={search} value={chosen} onQueryChange={setSearch} onChange={setChosen}
            options={(homes.data?.data ?? []).map(home => ({ id: home.id, label: home.name }))} loading={homes.isPending} required selectMessage={t('shell/shell:selectHousehold')} />
          {homes.isPending && <LoadingState/>}{homes.isError && !homes.data && <ErrorState onRetry={() => void homes.refetch()}/>}
          {/* Only when the search may have more matches than it shows. */}
          {(homes.data?.data.length ?? 0) >= 25 && <p className="text-sm text-muted-foreground">{text('householdSearchHelp')}</p>}
        </>}
        {custom && <Label className="block">{text('source')}<Select value={source} onChange={event => setSource(event.target.value)}><option value="charge_type">{text('sourceChargeType')}</option><option value="custom">{text('custom')}</option></Select></Label>}
        {source === 'charge_type' ? <Label className="block">{text('chargeType')}<Select name="chargeTypeId" required><option value="">{text('chooseCharge')}</option>
          {setup.data.charges.filter(c => c.active).map(c => <option key={c.id} value={c.id}>{c.name} · {money(c.amountCents, c.currency)}</option>)}</Select></Label>
          : <>
            <Label className="block">{text('description')}<Input name="description" required/></Label>
            <Label className="block">{text('amount')} ({gym.currency})<Input name="amount" inputMode="decimal" required pattern={amountInputPattern(gym.currency)}/></Label>
            <fieldset><legend className="text-sm font-medium">{text('taxes')}</legend>{setup.data.taxes.filter(t => t.active).map(t => <CheckboxField key={t.id} name="taxRateIds" value={t.id} label={t.name}/>)}</fieldset>
          </>}
        <Label className="block">{text('dueOn')}<Input name="dueOn" type="date" required defaultValue={localDate(new Date(), gym.timezone)}/></Label>
        {/* With no active charge type: why none is listed, and on a custom amount where the people who may add one do so. */}
        {(source === 'charge_type' || catalog) && !setup.data.charges.some(c => c.active) && <Alert role="status">{text(catalog
          ? (source === 'charge_type' && custom ? 'noChargeTypesManager' : 'noChargeTypesCatalog')
          : (custom ? 'noChargeTypesCustom' : 'noChargeTypes'))}</Alert>}
        <p className="text-sm text-muted-foreground">{text('createHelp')}</p>
        <DialogActions><Button type="submit">{text(busy ? 'saving' : 'create')}</Button><DialogCancel variant="outline">{text('cancel')}</DialogCancel></DialogActions>
      </fieldset>
    </form>}
  </Dialog>;
}
