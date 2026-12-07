// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  portalPrivatesListContracts, privateCancelDecision, type HouseholdPrivateBooking as PrivateBooking, type PortalPrivateCancelOutcome,
} from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import { ApiError } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { instantLabel, instantRangeLabels } from '../../../lib/instant.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel, useDialogOperation } from '../../../components/ui/dialog.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { Badge } from '../../../components/ui/table.js';
import { usePortalScope, type PortalScope } from '../../portal/household/api.js';
import { focusLost, PortalRecovery, PortalUnread } from '../../portal/household/recovery.js';
import { creditExpiredAt, listCap } from './api.js';
import { text } from './text.js';

type ListAnswer = ReturnType<typeof portalPrivatesListContracts.list.response.parse>;
type CancelAnswer = ReturnType<typeof portalPrivatesListContracts.cancel.response.parse>;
/** The portal's calls, each checked to answer for the open household. */
export interface PortalPrivatesClient {
  /** The household's bookings up to `listCap`; `more` when the tenth page was full and the server has more. */
  list(scope: PortalScope): Promise<{ rows: PrivateBooking[]; more: boolean }>;
  cancel(scope: PortalScope, bookingId: string): Promise<CancelAnswer['data']>;
}
export const portalPrivatesClient: PortalPrivatesClient = {
  async list(scope) {
    const rows: PrivateBooking[] = [];
    let total = 0;
    for (let offset = 0; offset < listCap; offset += 100) {
      const page: ListAnswer = scope.own(await scope.call(portalPrivatesListContracts.list, undefined, undefined, { limit: 100, offset }));
      rows.push(...page.data);
      total = page.pagination.total;
      if (offset + page.data.length >= total || !page.data.length) return { rows, more: false };
    }
    return { rows, more: total > rows.length };
  },
  async cancel(scope, bookingId) {
    return scope.own(await scope.call(portalPrivatesListContracts.cancel, undefined, { bookingId })).data;
  },
};

/** Whether the booker may cancel now: only a booked lesson, only before its cutoff. The server decides. */
export const mayCancel = (booking: PrivateBooking, now: Date) => privateCancelDecision({ status: booking.status, startsAt: new Date(booking.startsAt),
  endsAt: new Date(booking.endsAt), cutoffAt: new Date(booking.cutoffAt), lateCancelKeeps: true }, 'booker', now).refused === null;
/**
 * What a cancellation did, as the household is told it: the invoice's state isn't theirs to read, so a payment reads as
 * one sentence. A lesson another household paid for shows no payment, no `cancelReturned`, and its cancel answers only
 * `cancelled`, so nothing is said beyond that it is cancelled (null). A credit kept reads expired only when the server
 * says its lot had expired where the cancellation would have given it back; any other credit kept may have come from a
 * pack that was refunded, not a late cancellation, so it doesn't name the cutoff. A payment coming back never says how:
 * one paid at the gym is handed back there.
 */
function outcomeText(outcome: PortalPrivateCancelOutcome | 'recorded', booking: PrivateBooking) {
  const recorded = outcome === 'recorded' || outcome === 'cancelled';
  const kept = outcome === 'kept' || outcome === 'expired' || (recorded && booking.cancelReturned === false);
  if (booking.payment === null) return null;
  if (outcome === 'expired' || (recorded && kept && booking.payment === 'credit' && booking.creditExpired)) return text('portalOutcome.expired');
  if (kept) return text(booking.payment === 'credit' ? 'portalOutcome.keptCredit' : 'portalOutcome.kept');
  if (outcome === 'returned') return text('portalOutcome.returned');
  if (outcome === 'refunded') return text('portalOutcome.refunded');
  return text(booking.payment === 'credit' ? 'portalOutcome.returned' : 'portalOutcome.returnedPayment');
}
/**
 * The dialog only opens before the cutoff, when the credit or payment comes back, unless the credit's pack stands
 * refunded (checked first, as the server does) or its lot has expired at `now`.
 */
const previewKey = (booking: PrivateBooking, now: Date) => booking.payment === null ? 'portalPreview.unknown'
  : booking.payment !== 'credit' ? 'portalPreview.payment' : booking.creditWithheld ? 'portalPreview.withheld'
    : creditExpiredAt(booking.creditExpiresAt, now) ? 'portalPreview.expired' : 'portalPreview.credit';
const upcomingStatuses = new Set(['held', 'confirmed']);

export function PortalPrivatesPage({ client = portalPrivatesClient, now = () => new Date() }: { client?: PortalPrivatesClient; now?: () => Date }) {
  const bootstrap = useBootstrap(), timezone = bootstrap.data?.gym.timezone ?? 'UTC', scope = usePortalScope(), cache = useQueryClient();
  const key = [...scope.key, 'privates'] as const;
  const list = useQuery({ queryKey: key, enabled: scope.ready, staleTime: 0, queryFn: () => client.list(scope) });
  const [cancelling, setCancelling] = useState<PrivateBooking | null>(null), [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (notice) noticeRef.current?.focus(); }, [notice]);
  const upcomingTitle = useRef<HTMLSpanElement>(null), asked = useRef(false), rereading = useRef(false);
  // A dialog closed over a list that couldn't be read again has no Cancel button left to give the focus back to. One closed
  // during the read after a failed cancellation gives it back to a button which that read may then remove.
  useEffect(() => {
    if (!cancelling && (asked.current || rereading.current) && focusLost()) upcomingTitle.current?.focus({ preventScroll: !asked.current });
    asked.current = !!cancelling;
    if (list.fetchStatus === 'idle') rereading.current = false;
  }, [cancelling, list.fetchStatus, list.data, list.isError]);
  // A read that failed over a held list keeps it on screen, but nothing is cancelled from it until a read works.
  const unread = list.isError;
  const unreadNotice = unread && <PortalUnread title={text('listUnread')} message={text('listUnreadHelp')} retryLabel={text('retry')} onRetry={() => void list.refetch()}
    after={() => document.querySelector<HTMLElement>('dialog button[type="submit"]') ?? upcomingTitle.current} />;
  if (!list.data) return list.isPending || scope.settling ? <LoadingState />
    : <ErrorState message={text('loadError')} retryLabel={text('retry')} onRetry={() => void list.refetch()} />;
  const at = now(), { rows, more } = list.data, members = new Set(rows.map(row => row.memberId)).size;
  const upcoming = rows.filter(row => upcomingStatuses.has(row.status) && Date.parse(row.endsAt) > at.getTime())
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const past = rows.filter(row => !upcoming.includes(row));
  const card = (booking: PrivateBooking) => <li key={booking.id} className="space-y-2 rounded-xl border border-border p-4">
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 space-y-1">
        <p className="font-semibold">{text('when', instantRangeLabels(booking.startsAt, booking.endsAt, timezone))}</p>
        <p>{text('with', { lessonType: booking.lessonTypeName, instructor: booking.instructorDisplayName })}</p>
        {members > 1 && <p className="text-sm">{text('memberNamed', { name: booking.memberFirstName })}</p>}
      </div>
      <Badge tone={booking.status === 'cancelled' ? 'destructive' : booking.status === 'attended' ? 'success' : 'default'}>{text('status.' + booking.status)}</Badge>
    </div>
    {booking.status === 'cancelled' && booking.cancelReturned !== null && <p className="text-sm text-muted-foreground">{outcomeText('recorded', booking)}</p>}
    {booking.status === 'confirmed' && Date.parse(booking.startsAt) > at.getTime() && (mayCancel(booking, at)
      ? <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        {!unread && <Button variant="outline" aria-label={text('cancelNamed', { name: booking.memberFirstName })} onClick={() => { setNotice(''); setCancelling(booking); }}>{text('cancel')}</Button>}
        <span className="text-sm text-muted-foreground">{text('cutoff', { when: instantLabel(booking.cutoffAt, timezone) })}</span></div>
      : <p className="text-sm text-muted-foreground">{text('portalCutoffPassed')}</p>)}
  </li>;
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('portalTitle')} description={text('portalHelp')} actions={(bootstrap.data?.gym.enabledModules ?? []).includes('privates')
      && <Button asChild className="w-full sm:w-auto"><a href="/portal/privates/book">{t('privates/portal:bookLink')}</a></Button>} />
    {notice && <p ref={noticeRef} tabIndex={-1} role="status" className="text-sm">{notice}</p>}
    {!cancelling && unreadNotice}
    <PageSection title={<span ref={upcomingTitle} tabIndex={-1}>{text('upcoming')}</span>}>
      {upcoming.length ? <ul className="space-y-3">{upcoming.map(card)}</ul> : <EmptyState title={text('noUpcoming')} />}
    </PageSection>
    <PageSection title={text('past')}>
      {past.length ? <ul className="space-y-3">{past.map(card)}</ul> : <EmptyState title={text('noPast')} />}
      {more && <Alert variant="warning">{text('portalMoreNotShown')}</Alert>}
    </PageSection>
    {cancelling && <PortalCancelDialog booking={cancelling} timezone={timezone} now={now} onClose={() => setCancelling(null)}
      unreadNotice={unreadNotice} cancel={() => client.cancel(scope, cancelling.id)}
      // The lesson may be gone already, or cancelled by a request whose answer was lost, so the list is read again.
      onFailed={() => { rereading.current = true; void cache.invalidateQueries({ queryKey: key }); }}
      onDone={result => {
        const outcome = outcomeText(result.outcome, result.booking);
        setCancelling(null); setNotice(outcome === null ? text('portalCancelledOnly') : text('portalCancelled', { outcome }));
        void cache.invalidateQueries({ queryKey: key });
      }} />}
  </PortalRecovery></Page>;
}

function KeepOpen({ busy }: { busy: boolean }) { useDialogOperation(busy); return null; }
function PortalCancelDialog({ booking, timezone, now, unreadNotice, cancel, onClose, onFailed, onDone }: {
  booking: PrivateBooking; timezone: string; now(): Date; unreadNotice: ReactNode; cancel(): Promise<CancelAnswer['data']>; onClose(): void;
  onFailed(): void; onDone(result: CancelAnswer['data']): void;
}) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  // A cancellation already sent keeps its button and status; the notice waits for its answer.
  const held = !!unreadNotice && !saving;
  async function submit() {
    if (saving || held) return;
    setSaving(true); setError('');
    try { onDone(await cancel()); }
    catch (failure) {
      const code = failure instanceof ApiError ? failure.reason[0] : undefined;
      setError(text(code === 'past_cutoff' ? 'portalCutoffPassed' : code === 'not_cancellable' ? 'cancelNotCancellable' : 'cancelFailed'));
      setSaving(false);
      onFailed();
    }
  }
  return <Dialog title={text('portalCancelTitle', { lessonType: booking.lessonTypeName, when: instantLabel(booking.startsAt, timezone) })}
    closeLabel={text('close')} onClose={onClose} dismissible={!saving}>
    <KeepOpen busy={saving} />
    <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {held && unreadNotice}
      <p className="text-sm">{text(previewKey(booking, now()))}</p>
      <DialogActions>
        {!held && <Button type="submit" variant="destructive" disabled={saving}>{saving ? text('cancelling') : text('confirmCancel')}</Button>}
        <DialogCancel variant="outline" disabled={saving}>{text('keep')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
/** The registered portal page, with the production client. */
export function PortalPrivatesView() { return <PortalPrivatesPage />; }
