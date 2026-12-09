// SPDX-License-Identifier: AGPL-3.0-only
import type { DashboardWidget } from '@plaingym/shared/contracts';
import { t } from '../../lib/i18n.js';
import { CountWidget, type DashboardView } from './widgets.js';

/** The cover tile: how many upcoming classes need cover, the soonest (up to 20) linking to them, and the schedule. */
function CoverRequests({ widget }: { widget: DashboardWidget }) {
  return <CountWidget widget={widget} footer={
    <a className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4" href="/admin/schedule">{t('schedule/schedule:title')}</a>
  } />;
}
export const scheduleWidgetViews: readonly DashboardView[] = [
  { id: 'schedule.cover-requests', permission: 'schedule.manage', render: widget => <CoverRequests widget={widget} />, help: () => t('schedule/schedule:coverTile.help') },
];
