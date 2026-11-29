// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { MaskedPaymentMethod } from '@plaingym/shared/contracts';
import { Button } from '../../../components/ui/button.js';
import { Alert } from '../../../components/ui/alert.js';
import { Badge, StackedItem, StackedList } from '../../../components/ui/table.js';
import { Pager } from '../../../components/ui/pager.js';
import { LoadingState, ErrorState, EmptyState } from '../../../components/ui/states.js';
import { useDialogOperation } from '../../../components/ui/dialog.js';
import { paymentMethodLabel } from '../../../lib/card-brand.js';
import { invoiceClient, invoiceError, type InvoiceClient } from './api.js';
import { text } from './format.js';

/** A button the focus can go back to: still on the page and enabled. */
function usable(element: HTMLElement | null): element is HTMLElement {
  return !!element?.isConnected && !element.matches(':disabled');
}

/** Both the paginated list and charge eligibility belong to this household. */
export function invalidateHouseholdCards(cache: QueryClient, gymId: string, householdId: string) {
  return cache.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'billing' && queryKey[1] === gymId
    && (queryKey[2] === 'cards' || queryKey[2] === 'activeCards') && queryKey[3] === householdId });
}

export function CardList({ gymId, householdId, allowed, client = invoiceClient, onActionChange }: {
  gymId: string; householdId: string; allowed: boolean; client?: InvoiceClient; onActionChange?: (open: boolean) => void;
}) {
  const cache = useQueryClient(), [offset, setOffset] = useState(0);
  const [action, setAction] = useState<{ kind: 'revoke' | 'default'; card: MaskedPaymentMethod } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const title = useId(), heading = useRef<HTMLHeadingElement>(null), trigger = useRef<HTMLElement | null>(null);
  // The last action that succeeded, shown as a message, and a count bumped once the list is read again after it.
  const [done, setDone] = useState<'revoke' | 'default' | null>(null), [settled, setSettled] = useState(0);
  const message = useRef<HTMLDivElement>(null);
  useDialogOperation(busy);
  useEffect(() => { if (action) heading.current?.focus(); else if (usable(trigger.current)) trigger.current.focus(); }, [action]);
  // The list read again can drop the opener (Make default on the new default, a removal's buttons): the message takes the focus.
  useEffect(() => {
    if (!settled || usable(trigger.current)) return;
    if (!document.activeElement || document.activeElement === document.body) message.current?.focus();
  }, [settled]);
  const confirming = action !== null, report = useRef(onActionChange);
  report.current = onActionChange;
  useEffect(() => {
    report.current?.(confirming);
    return () => { if (confirming) report.current?.(false); };
  }, [confirming]);
  const cards = useQuery({ queryKey: ['billing', gymId, 'cards', householdId, offset], queryFn: () => client.cards(householdId, offset) });
  const selectedCard = action && (cards.data?.data.find(card => card.id === action.card.id) ?? action.card);
  // The clicked button, not `document.activeElement`, which Safari and Firefox on macOS leave on the page body.
  function open(kind: 'revoke' | 'default', card: MaskedPaymentMethod, event: MouseEvent<HTMLElement>) {
    trigger.current = event.currentTarget;
    setError(''); setDone(null); setAction({ kind, card });
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!action || !allowed || busy) return;
    setBusy(true); setError('');
    let succeeded = false;
    try {
      await client.call(action.kind === 'revoke' ? 'revokePaymentMethod' : 'setDefaultPaymentMethod', {},
        { householdId, paymentMethodId: action.card.id });
      succeeded = true; setDone(action.kind); setAction(null);
    } catch (error) { setError(invoiceError(error)); }
    finally {
      await invalidateHouseholdCards(cache, gymId, householdId); setBusy(false);
      if (succeeded) setSettled(count => count + 1);
    }
  }
  return <div className="min-w-0 space-y-4">
    {done && !action && <Alert ref={message} tabIndex={-1} className="focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {text(done === 'revoke' ? 'cardRemoved' : 'defaultChanged')}</Alert>}
    <div hidden={!!action}>
      {cards.isPending && <LoadingState/>}{cards.isError && <ErrorState onRetry={() => void cards.refetch()}/>}
      {cards.data?.data.length === 0 && <EmptyState title={text('noCards')}/>}
      <StackedList>{cards.data?.data.map(card => <StackedItem key={card.id}>
        <span>{paymentMethodLabel(card, text)}{card.type === 'card' && card.expiryMonth != null && card.expiryYear != null && <> · {String(card.expiryMonth).padStart(2, '0')}/{card.expiryYear}</>}</span>
        {card.isDefault && <Badge className="self-start">{text('default')}</Badge>}
        {card.revokedAt && <Badge className="self-start">{text(card.removal === 'finished' ? 'removedFromStripe' : card.removal === 'pending' ? 'removalPending' : 'removed')}</Badge>}
        {!card.revokedAt && !card.isDefault && card.canBeDefault === false && <p className="text-sm text-muted-foreground">{text('cannotBeDefault')}</p>}
        {!card.revokedAt && card.isDefault && card.canBeDefault === false && <p className="text-sm text-muted-foreground">{text('defaultCannotCharge')}</p>}
        {allowed && (!card.revokedAt || card.removal === 'pending') && <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {!card.revokedAt && !card.isDefault && card.canBeDefault !== false && <Button variant="outline" onClick={event => open('default', card, event)}>{text('makeDefault')}</Button>}
          <Button variant="outline" onClick={event => open('revoke', card, event)}>{text(card.revokedAt ? 'retryRemoval' : 'removeCard')}</Button>
        </div>}
      </StackedItem>)}</StackedList>
      {cards.data && <Pager offset={offset} total={cards.data.pagination.total} limit={25} onChange={setOffset}
        previousLabel={text('previous')} nextLabel={text('next')}/>}
    </div>
    {action && selectedCard && <section aria-labelledby={title} className="space-y-4">
      <Button variant="outline" disabled={busy} onClick={() => setAction(null)}>{text('backToCards')}</Button>
      <h3 id={title} ref={heading} tabIndex={-1} className="text-lg font-semibold">{text(action.kind)}</h3>
      <form onSubmit={event => void submit(event)} className="space-y-4">
        {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
        <p>{paymentMethodLabel(selectedCard, (key, values) => text(key === 'cardLabel' ? 'cardConfirmationLabel' : key, values))}
          {' · '}{text(action.kind === 'revoke' ? 'removeHelp' : 'defaultHelp')}</p>
        {action.kind === 'revoke' && selectedCard.isDefault && !selectedCard.revokedAt && <p>{text('removeDefaultHelp')}</p>}
        <Button type="submit" disabled={busy || !allowed} className="w-full sm:w-auto">{text(busy ? 'saving' : 'confirm')}</Button>
      </form>
    </section>}
  </div>;
}
