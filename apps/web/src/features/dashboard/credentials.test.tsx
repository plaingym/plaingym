// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { DashboardWidget } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import { DashboardWidgets } from './widgets.js';
import { credentialsWidgetViews } from './credentials.widgets.js';

afterEach(cleanup);
const tile = (states: { expiring: number; expired: number; missing: number; pending: number }): DashboardWidget => ({
  id: 'credentials', titleKey: 'reports/credentials:tile.title', status: 'ready',
  count: states.expiring + states.expired + states.missing + states.pending, states });
const mount = (widget: DashboardWidget, roles: readonly StaffRole[] = ['owner']) =>
  render(<DashboardWidgets timezone="UTC" widgets={[widget]} roles={roles} views={credentialsWidgetViews} />);

describe.each([360, 1280])('credentials tile at %i px', width => {
  beforeEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }));
  afterEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }));
  it('counts what needs action, a line per state with any, each opening the filtered report', () => {
    mount(tile({ expiring: 3, expired: 1, missing: 1200, pending: 0 }));
    const card = screen.getByRole('region', { name: 'Credentials' });
    expect(within(card).getByText('1,204')).toBeDefined();
    expect(within(card).getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Expired1', '/admin/reports?report=credentials&state=expired'],
      ['Expiring3', '/admin/reports?report=credentials&state=expiring'],
      ['Missing1,200', '/admin/reports?report=credentials&state=missing'],
      ['Credentials report', '/admin/reports?report=credentials']]);
    expect(within(card).getByRole('button', { name: /Credentials/ })).toBeDefined();
  });
});

describe('credentials tile roles and empty state', () => {
  it.each(['owner', 'admin', 'coach'] as const)('shows for %s', role => {
    mount(tile({ expiring: 0, expired: 0, missing: 0, pending: 2 }), [role]);
    expect(screen.getByRole('link', { name: 'Waiting for review2' })).toBeDefined();
  });
  it('is hidden from front desk, who cannot open reports, and says when nothing needs action', () => {
    mount(tile({ expiring: 1, expired: 0, missing: 0, pending: 0 }), ['front_desk']);
    expect(screen.queryByRole('region', { name: 'Credentials' })).toBeNull();
    cleanup();
    mount(tile({ expiring: 0, expired: 0, missing: 0, pending: 0 }));
    expect(screen.getByText('Nothing needs action.')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Credentials report' })).toBeDefined();
  });
});
