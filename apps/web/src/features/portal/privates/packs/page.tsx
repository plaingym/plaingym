// SPDX-License-Identifier: AGPL-3.0-only
import { useRef } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { privatesPortalPacksContracts as contracts, type PortalPrivatePack } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../../app/context.js';
import { ApiError } from '../../../../lib/api.js';
import { formatCount } from '../../../../lib/count.js';
import { displayLocale, t } from '../../../../lib/i18n.js';
import { dateLabel } from '../../../../lib/instant.js';
import { Alert } from '../../../../components/ui/alert.js';
import { Button } from '../../../../components/ui/button.js';
import { Page, PageHeader, PageSection } from '../../../../components/ui/page.js';
import { StackedItem, StackedList } from '../../../../components/ui/table.js';
import { EmptyState, ErrorState, LoadingState } from '../../../../components/ui/states.js';
import { formatMinorUnits } from '@plaingym/shared/money';
import { unavailable } from '../../household/api.js';
import { PortalRecovery } from '../../household/recovery.js';
import { portalClient, type PortalClient } from '../../schedule/client.js';
import { MemberPicker, usePortalMembers } from '../../schedule/members.js';

const text = (key: string, values?: Record<string, string | number>) => t('privates/portal-packs:' + key, values);
/** Leaves for Stripe-hosted Checkout; the page never collects card details itself. */
export function leave(url: string) { location.assign(url); }
const refused = (error: unknown, reason: string) => error instanceof ApiError && error.reason.includes(reason);
/** Refusals a retry can't fix: only the gym can sell the pack then. */
const askGym = ['billing_not_live', 'below_minimum', 'off_step', 'pack_inactive', 'lesson_type_inactive', 'currency_mismatch', 'tax_rate_inactive', 'invoice_held'];
function failureText(error: unknown) {
  if (refused(error, 'checkout_in_progress')) return text('checkoutInProgress');
  if (refused(error, 'payment_processing')) return text('processing');
  if (askGym.some(reason => refused(error, reason))) return text('askGym');
  return text(unavailable(error) ? 'unavailable' : 'failed');
}
function packTerms(pack: PortalPrivatePack) {
  const lessons = text('lessons', { count: pack.lessons, number: formatCount(pack.lessons), type: pack.lessonTypeName });
  const expiry = pack.expiryDays === null ? text('noExpiry')
    : text('expiryDays', { count: pack.expiryDays, number: formatCount(pack.expiryDays) });
  return { lessons, expiry };
}

/**
 * The portal's private lesson packs: the chosen member's private credits and the packs the gym sells online. The payer
 * buys one for a member of the household through Checkout; an adult member sees their own credits and the packs.
 */
export function PortalPrivatePacksPage({ client = portalClient, navigate = leave }: { client?: PortalClient; navigate?: (url: string) => void }) {
  const bootstrap = useBootstrap(), timezone = bootstrap.data?.gym.timezone ?? 'UTC';
  const { scope, context, members, memberId, member, choose } = usePortalMembers(client);
  const payer = context.data?.role === 'payer';
  // One request ID per pack and member until its Checkout starts, so a retried buy finds the same sale and invoice.
  const requests = useRef(new Map<string, string>());
  const packs = useQuery({ queryKey: [...scope.key, 'private-packs', memberId], enabled: scope.ready && !!memberId, staleTime: 0,
    queryFn: async () => scope.own(await scope.call(contracts.listPortalPrivatePacks, undefined, {}, { memberId })).data });
  const buy = useMutation({ mutationFn: async (packId: string) => {
    const key = packId + ':' + memberId, requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    // A Checkout started for another household than this page's is never followed.
    const started = scope.own(await scope.call(contracts.buyPortalPrivatePack, { requestId, memberId }, { packId }));
    requests.current.delete(key);
    navigate(started.data.checkoutUrl);
  } });
  if (!members.data) return members.isPending || scope.settling ? <LoadingState label={text('loading')} />
    : <ErrorState message={text('error')} onRetry={() => void members.refetch()} />;
  const data = packs.data?.memberId === memberId ? packs.data : undefined;
  // A read that failed over what is already held keeps it on screen, but nothing is bought from it until a read works.
  // A failed read of the login's role or members is told, with its retry, by `PortalRecovery`.
  const stale = packs.isError || members.isError || context.isError;
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('title')} description={text('description')} />
    <MemberPicker label={text('member')} members={members.data} value={memberId} onChange={id => { buy.reset(); choose(id); }} />
    {/* Cancelled members are left out of the list, so a household may have none to show. */}
    {!memberId ? <EmptyState title={text('noMembers')} /> : !data ? (packs.isError ? <ErrorState message={text('error')} onRetry={() => void packs.refetch()} /> : <LoadingState label={text('loading')} />) : <>
      {packs.isError && <ErrorState title={text('unread')} message={text('unreadHelp')} onRetry={() => void packs.refetch()} />}
      <PageSection title={text('credits')}>
        {!data.credits.length ? <EmptyState title={text('noCredits')} />
          : <StackedList>{data.credits.map(row => <StackedItem key={row.lessonTypeId} className="gap-1">
            <p className="min-w-0 font-semibold">{row.lessonTypeName}</p>
            <p>{text('lessonsLeft', { count: row.balance, number: formatCount(row.balance) })}</p>
            {/* A lot is usable until its exact expiry instant, so the last whole day shown is the one before it. */}
            {row.soonestExpiry && <p className="text-sm text-muted-foreground">
              {text('creditsExpiry', { date: dateLabel(new Date(Date.parse(row.soonestExpiry) - 1).toISOString(), timezone) })}</p>}
          </StackedItem>)}</StackedList>}
      </PageSection>
      <PageSection title={text('packs')} description={data.packs.length ? text('taxNote') : undefined}>
        {buy.error && <Alert variant="error" focusOnReveal role="alert">{failureText(buy.error)}</Alert>}
        {buy.isPending && <Alert role="status">{text('redirecting')}</Alert>}
        {!payer && !!data.packs.length && <p className="text-sm text-muted-foreground">{text('payerOnly')}</p>}
        {!data.packs.length ? <EmptyState title={text('noPacks')} description={text('noPacksHelp')} />
          : <StackedList>{data.packs.map(pack => {
            const terms = packTerms(pack);
            return <StackedItem key={pack.id} className="gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-1">
                <p className="font-semibold">{pack.name}</p>
                <p>{terms.lessons}</p>
                <p className="text-sm text-muted-foreground">{terms.expiry}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-semibold tabular-nums">{formatMinorUnits(pack.totalCents, pack.currency, displayLocale())}</span>
                {payer && !stale && <Button disabled={buy.isPending} aria-label={text('buyFor', { pack: pack.name, member: member?.name ?? '' })}
                  onClick={() => buy.mutate(pack.id)}>{text('buy')}</Button>}
              </div>
            </StackedItem>;
          })}</StackedList>}
      </PageSection>
    </>}
  </PortalRecovery></Page>;
}
/** The routed page and portal registration. */
export function PortalPrivatePacks() { return <PortalPrivatePacksPage />; }
