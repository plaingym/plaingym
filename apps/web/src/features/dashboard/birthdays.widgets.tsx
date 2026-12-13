// SPDX-License-Identifier: AGPL-3.0-only
import type { DashboardWidget } from '@plaingym/shared/contracts';
import { formatCount } from '../../lib/count.js';
import { t } from '../../lib/i18n.js';
import type { DashboardView } from './widgets.js';

const label = (key: string, values?: Parameters<typeof t>[1]) => t('dashboard/dashboard:' + key, values);

/** Today's birthdays: each member links to their profile, with the age the birthday marks. */
function BirthdaysTile({ widget }: { widget: DashboardWidget }) {
  if (widget.id !== 'birthdays_today' || !('members' in widget)) return null;
  return <>
    <p className="mt-3 text-4xl font-semibold tabular-nums">{formatCount(widget.count)}</p>
    <ul className="mt-3 divide-y divide-border">{widget.members.map(member => <li key={member.memberId} className="py-2">
      <a className="flex min-h-11 items-center font-medium underline underline-offset-4" href={'/admin/members/' + encodeURIComponent(member.memberId)}>{member.firstName} {member.lastName}</a>
      {'age' in member && <p className="text-sm text-muted-foreground">{label('turns', { count: member.age, age: formatCount(member.age) })}</p>}
    </li>)}</ul>
    {widget.count > widget.members.length && <p className="mt-4 text-sm text-muted-foreground">{label('showing', { shown: formatCount(widget.members.length), total: formatCount(widget.count) })}</p>}
  </>;
}
export const birthdaysWidgetViews: readonly DashboardView[] = [
  { id: 'birthdays_today', permission: 'members.read', render: widget => <BirthdaysTile widget={widget} />, help: () => label('description.birthdays_today') },
];
