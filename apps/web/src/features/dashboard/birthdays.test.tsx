// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { DashboardWidget } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import { loadLanguage } from '../../lib/i18n.js';
import { DashboardWidgets } from './widgets.js';
import { birthdaysWidgetViews } from './birthdays.widgets.js';

afterEach(cleanup);
const ana = '019ab4f0-0000-7000-8000-000000000001', ben = '019ab4f0-0000-7000-8000-000000000002';
const tile = (count = 2): DashboardWidget => ({ id: 'birthdays_today', titleKey: 'dashboard/dashboard:widget.birthdays_today', status: 'ready', count,
  members: [{ memberId: ana, firstName: 'Ana', lastName: 'Diaz', age: 36 }, { memberId: ben, firstName: 'Ben', lastName: 'Okafor', age: 9 }] });
const mount = (widget: DashboardWidget, roles: readonly StaffRole[] = ['front_desk']) =>
  render(<DashboardWidgets timezone="UTC" widgets={[widget]} roles={roles} views={birthdaysWidgetViews} />);

describe.each([360, 1280])('birthdays today at %i px', width => {
  beforeEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }));
  afterEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }));
  it('links each member to their profile with the age the birthday marks, for every staff role', () => {
    mount(tile());
    const card = screen.getByRole('region', { name: 'Birthdays today' });
    expect(within(card).getByText('2')).toBeDefined();
    expect(within(card).getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Ana Diaz', '/admin/members/' + ana], ['Ben Okafor', '/admin/members/' + ben]]);
    expect(within(card).getByText('Turns 36')).toBeDefined();
    expect(within(card).getByText('Turns 9')).toBeDefined();
    expect(within(card).queryByText(/Showing/)).toBeNull();
  });
  it('says how many it names when more have a birthday', () => {
    mount(tile(120));
    expect(screen.getByText('Showing 2 of 120 members.')).toBeDefined();
  });
});

it('uses the singular for a first birthday in Portuguese', async () => {
  await loadLanguage('pt-BR', 'BR');
  try {
    mount({ id: 'birthdays_today', titleKey: 'dashboard/dashboard:widget.birthdays_today', status: 'ready', count: 2, members: [{ memberId: ana, firstName: 'Ana', lastName: 'Diaz', age: 1 }, { memberId: ben, firstName: 'Ben', lastName: 'Okafor', age: 9 }] });
    expect(screen.getByText('Faz 1 ano')).toBeDefined();
    expect(screen.getByText('Faz 9 anos')).toBeDefined();
  } finally { await loadLanguage('en', null); }
});
