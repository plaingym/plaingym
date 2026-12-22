// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { confirmErasedCustomerResponseSchema, healthContracts, type CustomerRedactionsHealthDetails } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import type { ShownHealthTile } from './failed-jobs.js';

const label = (key: string, values?: Record<string, string>) => t('health/status:erasedCustomers.' + key, values);
type Customer = NonNullable<CustomerRedactionsHealthDetails['customers']>[number];
/** The server's answer when the tile no longer lists the customer: a retry or another admin settled it. */
class CustomerGone extends Error {}

/**
 * The customers the Erased customers in Stripe tile names, each with a confirmation that staff cleaned it in Stripe: an
 * erased household's customer was deleted, or a household's customer no longer has the erased member's details. One whose
 * cleanup only waits for Stripe to be connected says so.
 */
export function ErasedCustomers({ gymId, tile }: { gymId: string; tile: ShownHealthTile | undefined }) {
  const cache = useQueryClient();
  // The customer the dialog opened on; a refresh behind it doesn't change what is confirmed.
  const [confirming, setConfirming] = useState<Customer | null>(null);
  const refresh = () => cache.invalidateQueries({ queryKey: ['health', gymId] });
  const mutation = useMutation({ mutationFn: async ({ customerId }: Customer) => {
    const result = await api.POST(healthContracts.confirmErasedCustomer.path, { body: { customerId } });
    if (result.response.status === 404) throw new CustomerGone('Customer already settled');
    if (!result.response.ok) throw new Error('Confirming an erased customer failed');
    return parseResponse(confirmErasedCustomerResponseSchema, result.data).data;
  }, onSuccess: async () => { setConfirming(null); await refresh(); },
  onError: async error => { if (error instanceof CustomerGone) await refresh(); } });
  const close = () => { mutation.reset(); setConfirming(null); };
  const customers = tile?.id === 'customer_redactions' ? tile.details?.customers ?? [] : [];
  if (!customers.length && !confirming) return null;
  const gone = mutation.error instanceof CustomerGone, action = confirming?.household ? 'cleaned' : 'deleted';
  return <div className="mt-4 space-y-3 border-t border-border pt-4">
    {customers.length > 0 && <h3 className="font-medium">{label('title')}</h3>}
    <ul className="space-y-3">{customers.map(customer => {
      const { customerId, household } = customer, done = household ? 'cleaned' : 'deleted';
      return <li key={customerId + (household?.id ?? '')} className="min-w-0 space-y-2 rounded-md border border-border p-3 text-sm">
        <p className="break-all font-medium">{customerId}</p>
        {household && (household.memberId
          ? <a className="inline-flex min-h-11 items-center wrap-anywhere underline" href={'/admin/members/' + household.memberId}>{label('household', { name: household.name })}</a>
          : <p className="wrap-anywhere">{label('household', { name: household.name })}</p>)}
        {customer.waiting && <p className="text-muted-foreground">{label('waiting')}</p>}
        <Button variant="outline" className="w-full sm:w-auto" aria-label={label(done + 'Named', { customer: customerId })}
          onClick={() => { mutation.reset(); setConfirming(customer); }}>{label(done)}</Button>
      </li>;
    })}</ul>
    {confirming && <Dialog title={label(action + 'Title')} closeLabel={label('close')} onClose={close} dismissible={!mutation.isPending}>
      <div className="space-y-4">
        <p className="wrap-anywhere">{label(action + 'Help', { customer: confirming.customerId })}</p>
        {mutation.isError && <Alert variant="error" focusOnReveal>{label(gone ? 'gone' : 'failed')}</Alert>}
        <div className="flex flex-col gap-3 sm:flex-row">
          {!gone && <Button disabled={mutation.isPending} onClick={() => mutation.mutate(confirming)}>{label(mutation.isPending ? 'confirming' : 'confirm')}</Button>}
          <Button variant="outline" disabled={mutation.isPending} onClick={close}>{label(gone ? 'close' : 'cancel')}</Button>
        </div>
      </div>
    </Dialog>}
  </div>;
}
