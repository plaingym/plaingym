// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { dateLabel } from '../../lib/instant.js';
import type { ReactNode } from 'react';
import { canStaff, type StaffPermission, type StaffRole } from '@plaingym/shared';
import type { DashboardWidget } from '@plaingym/shared/contracts';
import { Card } from '../../components/ui/card.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { t } from '../../lib/i18n.js';

export interface DashboardView {
  readonly id: string;
  readonly permission: StaffPermission;
  render(widget: DashboardWidget): ReactNode;
  /** What the tile counts, shown in a help popover beside its title. */
  help?(widget: DashboardWidget): ReactNode;
}
const label = (key: string) => t('dashboard/dashboard:' + key);
const knownPermissions: Partial<Record<DashboardWidget['id'], StaffPermission>> = {
  active_members: 'members.read', not_seen: 'members.read', promotion_ready: 'promotions.manage',
  mrr: 'billing.read', past_due: 'billing.read', upcoming_charges: 'billing.read', disputes: 'billing.read', lost_disputes: 'billing.read',
};
/** Shared count and shortlist presentation. */
export function CountWidget({ widget, footer }: { widget: DashboardWidget; footer?: ReactNode }) {
  if (!('count' in widget)) return null;
  const items = 'items' in widget ? widget.items : undefined;
  return <>
    <p className="mt-3 text-4xl font-semibold tabular-nums">{formatCount(widget.count)}</p>
    {items && items.length > 0 && <ul className="mt-3 divide-y divide-border">{items.map(item => <li key={item.href}>
      <a className="flex min-h-11 items-center py-2 font-medium underline underline-offset-4" href={item.href}>{item.label}</a>
    </li>)}</ul>}
    {items && widget.count > items.length && <p className="mt-4 text-sm text-muted-foreground">{t('dashboard/dashboard:showingItems', { shown: formatCount(items.length), total: formatCount(widget.count) })}</p>}
    {footer && <div className="mt-3">{footer}</div>}
  </>;
}
/** Whether a tile's figure is zero. One that says it isn't set up or is unavailable shows no figure. */
export function isZeroTile(widget: DashboardWidget): boolean {
  if (widget.status !== 'ready') return false;
  if ('money' in widget) return widget.money.amountCents === 0;
  return 'count' in widget && widget.count === 0;
}
/** Data and renderer extensions are independent of the page framework. */
export function DashboardWidgets({ widgets, roles, views = [], timezone, hideZeros = false }: {
  timezone: string; widgets: readonly DashboardWidget[]; roles: readonly StaffRole[]; views?: readonly DashboardView[];
  /** Leaves out the tiles whose figure is zero, as a new gym's page does. */
  hideZeros?: boolean;
}) {
  return <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">{widgets.map((widget) => {
    const view = views.find((entry) => entry.id === widget.id);
    if (!canStaff(roles, view?.permission ?? knownPermissions[widget.id] ?? 'members.read')) return null;
    if (hideZeros && isZeroTile(widget)) return null;
    // A widget that lists items (a to-do shortlist) is shown only while something is waiting.
    if (widget.status === 'ready' && 'items' in widget && widget.count === 0) return null;
    const help = widget.status !== 'ready' ? undefined : view ? view.help?.(widget) : 'members' in widget ? label('description.' + widget.id) : undefined;
    return <Card key={widget.id} aria-labelledby={'dashboard-' + widget.id} className="min-w-0 p-4 sm:p-6">
      <div className="flex items-start justify-between gap-2">
        <h2 id={'dashboard-' + widget.id} className="text-lg font-semibold">{t(widget.titleKey)}</h2>
        {help && <HelpTip label={t(widget.titleKey)} className="-mt-2 -mr-2">{help}</HelpTip>}
      </div>
      {widget.status !== 'ready' ? <p className="mt-3 text-muted-foreground">{label('status.' + widget.status)}</p>
        : view ? view.render(widget) : <>
          <CountWidget widget={widget} />
          {'members' in widget && <>
            {widget.members.length === 0 ? <p className="mt-4 rounded-lg border border-dashed border-border p-4 text-sm">{label('empty.' + widget.id)}</p>
              : <ul className="mt-3 divide-y divide-border">{widget.members.map((member) => <li key={member.memberId} className="py-2">
                <a className="flex min-h-11 items-center font-medium underline underline-offset-4" href={'/admin/members/' + encodeURIComponent(member.memberId)}>{member.firstName} {member.lastName}</a>
                {'lastSeenAt' in member && <p className="text-sm text-muted-foreground">{label('lastSeen')}: {member.lastSeenAt
                  ? <time dateTime={member.lastSeenAt}>{dateLabel(member.lastSeenAt, timezone)}</time> : label('neverSeen')}</p>}
              </li>)}</ul>}
            {widget.count > widget.members.length && <p className="mt-4 text-sm text-muted-foreground">{t('dashboard/dashboard:showing', { shown: formatCount(widget.members.length), total: formatCount(widget.count) })}</p>}
          </>}
        </>}
    </Card>;
  })}</div>;
}
