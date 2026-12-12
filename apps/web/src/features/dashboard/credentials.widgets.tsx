// SPDX-License-Identifier: AGPL-3.0-only
import type { DashboardWidget } from '@plaingym/shared/contracts';
import { formatCount } from '../../lib/count.js';
import { t } from '../../lib/i18n.js';
import type { DashboardView } from './widgets.js';

const label = (key: string, values?: Parameters<typeof t>[1]) => t('reports/credentials:' + key, values);
const states = ['expired', 'expiring', 'missing', 'pending'] as const;
/** The Credentials report filtered to one state; the report reads these when it opens. */
export const credentialReportHref = (state?: (typeof states)[number]) =>
  '/admin/reports?report=credentials' + (state ? '&state=' + state : '');

/** The credentials tile: how many need action, a line per state with any, each opening the report filtered to it. */
function CredentialsTile({ widget }: { widget: DashboardWidget }) {
  if (widget.id !== 'credentials' || !('states' in widget)) return null;
  const shown = states.filter(state => widget.states[state] > 0);
  return <>
    <p className="mt-3 text-4xl font-semibold tabular-nums">{formatCount(widget.count)}</p>
    {shown.length === 0 ? <p className="mt-3 text-sm text-muted-foreground">{label('tile.none')}</p>
      : <ul className="mt-3 divide-y divide-border">{shown.map(state => <li key={state}>
        <a className="flex min-h-11 items-center justify-between gap-3 py-2 font-medium underline underline-offset-4" href={credentialReportHref(state)}>
          <span>{label('state.' + state)}</span><span className="tabular-nums">{formatCount(widget.states[state])}</span>
        </a>
      </li>)}</ul>}
    <a className="mt-3 inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4" href={credentialReportHref()}>{label('tile.report')}</a>
  </>;
}
export const credentialsWidgetViews: readonly DashboardView[] = [
  { id: 'credentials', permission: 'credentials.read', render: widget => <CredentialsTile widget={widget} />, help: () => label('tile.help') },
];
