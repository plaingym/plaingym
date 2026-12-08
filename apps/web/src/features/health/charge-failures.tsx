// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { chargeFailuresResponseSchema, dismissChargeFailuresResponseSchema, healthContracts, maxDismissedChargeRuns } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import { healthReadSignal } from './read-limit.js';
import { focusTargetClass, useNoticeFocus } from './notice-focus.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog } from '../../components/ui/dialog.js';
import { ErrorState } from '../../components/ui/states.js';

const label = (key: string, values?: Record<string, string | number>) => t('health/status:failures.' + key, values);
/**
 * The invoices a stopped charge run couldn't settle, with the staff actions that clear them from the charge-run tile.
 * `reporting` is whether the tile is an error: only then is the list read (and polled), and **Dismiss all** names the
 * runs on screen when its dialog opened, so a report written since stays open.
 */
export function ChargeFailures({ gymId, reporting }: { gymId: string; reporting: boolean }) {
  const cache = useQueryClient(), [confirming, setConfirming] = useState<readonly string[] | null>(null);
  const { notice, target } = useNoticeFocus<HTMLHeadingElement>();
  // The same for the dialog's copy of the notice: its focus goes to Cancel, or, while that is off, to what held it.
  const { notice: dialogNotice, target: cancel } = useNoticeFocus<HTMLButtonElement>();
  // Under the health query's key, so one invalidation refreshes the tiles and this list together.
  const query = useQuery({ queryKey: ['health', gymId, 'charge-failures'], queryFn: async ({ signal }) => {
    const result = await api.GET(healthContracts.listChargeFailures.path, { signal: healthReadSignal(signal), cache: 'no-store' });
    if (!result.response.ok) throw new Error('Charge failures failed');
    return parseResponse(chargeFailuresResponseSchema, result.data).data;
  }, refetchInterval: 60_000, enabled: reporting });
  const dismiss = useMutation({
    mutationFn: async (named: string | readonly string[]) => {
      const post = async (body: { runId: string } | { runIds: string[] }) => {
        const result = await api.POST(healthContracts.dismissChargeFailures.path, { body });
        if (!result.response.ok) throw new Error('Dismiss failed');
        return parseResponse(dismissChargeFailuresResponseSchema, result.data).data;
      };
      if (typeof named === 'string') return post({ runId: named });
      const current = await query.refetch();
      if (current.isError) throw new Error('Charge failures failed');
      const available = new Set(current.data?.map(report => report.runId));
      const ids = named.filter(id => available.has(id));
      // One request takes at most maxDismissedChargeRuns runs, so a longer list goes in order, one batch at a time.
      // A batch that fails stops the rest; the ones already sent stay dismissed, and the refetch below shows what is left.
      for (let start = 0; start < ids.length; start += maxDismissedChargeRuns)
        await post({ runIds: ids.slice(start, start + maxDismissedChargeRuns) });
    },
    // A report that is already gone (dismissed elsewhere) is also settled by reading the list again.
    onSettled: () => cache.invalidateQueries({ queryKey: ['health', gymId] }),
    onSuccess: () => setConfirming(null),
  });
  const reports = query.data ?? [];
  // Close the confirmation and forget a failed attempt, so its error doesn't outlive the dialog it came from.
  const closeConfirm = () => { dismiss.reset(); setConfirming(null); };
  // A quiet tile hides the list, and with it any open dialog or failed attempt: neither comes back with a later report.
  const { reset } = dismiss;
  useEffect(() => { if (!reporting) { reset(); setConfirming(null); } }, [reporting, reset]);
  if (!reporting) return null;
  // A list that failed keeps its notice while it reads again: taking it down would drop the focus, and put it up anew to
  // be announced again after every poll. A failure left from an earlier visit isn't up here, so that list is loading.
  if (query.isPending && !query.isFetchedAfterMount) return <p role="status" data-loading className="mt-4 text-sm">{label('loading')}</p>;
  if (!query.data) return <div ref={notice}><ErrorState title={label('loadFailed')} retryBusy={query.isFetching} onRetry={() => void query.refetch()} className="mt-4 sm:flex-col sm:items-stretch" /></div>;
  // A read that failed over a list already held keeps the list, but nothing is dismissed from it until a read works.
  const stale = query.isError;
  if (!reports.length && !stale) return null;
  // Stacked at every width: a tile's column is too narrow for the notice and its retry side by side.
  const unread = stale && <ErrorState title={label('unread')} message={label('unreadHelp')} retryBusy={query.isFetching} onRetry={() => void query.refetch()} className="sm:flex-col sm:items-stretch" />;
  // A dismissal already being sent keeps its button, so its progress stays on screen.
  const actions = !stale || dismiss.isPending;
  return <section aria-label={label('title')} className="mt-4 space-y-3 border-t border-border pt-4">
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <h3 ref={target} tabIndex={-1} className={'font-medium ' + focusTargetClass}>{label('title')}</h3>
      {actions && <Button variant="outline" className="w-full sm:w-auto" disabled={dismiss.isPending} onClick={() => { dismiss.reset(); setConfirming(reports.map((report) => report.runId)); }}>{label('dismissAll')}</Button>}
    </div>
    {!confirming && unread && <div ref={notice}>{unread}</div>}
    {dismiss.isError && !confirming && <Alert variant="error" focusOnReveal>{label('dismissFailed')}</Alert>}
    <ul className="space-y-3">{reports.map((report) => <li key={report.runId} className="space-y-2 rounded-md border border-border p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm font-medium">{label('run', { day: calendarDateLabel(report.day) })}</p>
        {actions && <Button variant="outline" size="sm" className="w-full sm:w-auto" aria-label={label('dismissReport', { day: calendarDateLabel(report.day) })}
          disabled={dismiss.isPending} onClick={() => dismiss.mutate(report.runId)}>{label('dismiss')}</Button>}
      </div>
      <ul className="space-y-1 text-sm">{report.failures.map((failure) => <li key={failure.invoiceId} className="flex flex-wrap justify-between gap-x-3 gap-y-1">
        <span>{failure.number === null ? label('invoiceUnnumbered') : label('invoice', { number: failure.number })}</span>
        <span className="text-muted-foreground">{label('cause.' + failure.cause)}</span>
      </li>)}</ul>
    </li>)}</ul>
    {confirming && <Dialog title={label('confirmTitle')} closeLabel={label('close')} onClose={closeConfirm} dismissible={!dismiss.isPending}>
      <div className="space-y-4"><p>{label('confirmHelp')}</p>
        {dismiss.isError && <Alert variant="error" focusOnReveal>{label('dismissFailed')}</Alert>}
        {/* The dialog covers the list's own retry. */}
        {unread && <div ref={dialogNotice}>{unread}</div>}
        <div className="flex flex-col gap-3 sm:flex-row">
          {actions && <Button disabled={dismiss.isPending} onClick={() => dismiss.mutate(confirming)}>{label(dismiss.isPending ? 'working' : 'confirm')}</Button>}
          <Button ref={dismiss.isPending ? null : cancel} variant="outline" disabled={dismiss.isPending} onClick={closeConfirm}>{label('cancel')}</Button></div></div>
    </Dialog>}
  </section>;
}
