// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const route = vi.hoisted(() => ({ search: {} as { refundOwed?: 'cash' }, navigate: vi.fn(),
  page: vi.fn((_props: { refundOwed?: boolean; onRefundOwedChange?: (owed: boolean) => void }) => null) }));
vi.mock('@tanstack/react-router', () => ({ createFileRoute: () => (options: object) => ({ options, useSearch: () => route.search, useNavigate: () => route.navigate }) }));
vi.mock('../../../../features/billing/invoices/page.js', () => ({ InvoicePage: route.page }));

import { Route } from './index.js';

const InvoicesRoute = Route.options.component!;
const validate = Route.options.validateSearch as (search: Record<string, unknown>) => { refundOwed?: 'cash' };
const lastProps = () => route.page.mock.calls.at(-1)![0];
afterEach(() => { cleanup(); route.search = {}; vi.clearAllMocks(); });

it('keeps the cash owed back search only when it asks for cash', () => {
  expect(validate({ refundOwed: 'cash' })).toEqual({ refundOwed: 'cash' });
  expect(validate({ refundOwed: 'card' })).toEqual({});
  expect(validate({ refundOwed: ['cash'] })).toEqual({});
  expect(validate({})).toEqual({});
});
it('filters the page by the URL and replaces the search there, without scrolling, when the box changes', () => {
  route.search = { refundOwed: 'cash' };
  render(<InvoicesRoute/>);
  expect(lastProps().refundOwed).toBe(true);
  lastProps().onRefundOwedChange!(false);
  expect(route.navigate).toHaveBeenLastCalledWith({ search: {}, replace: true, resetScroll: false });
  lastProps().onRefundOwedChange!(true);
  expect(route.navigate).toHaveBeenLastCalledWith({ search: { refundOwed: 'cash' }, replace: true, resetScroll: false });
});
it('shows every invoice when the URL has no filter', () => {
  render(<InvoicesRoute/>);
  expect(lastProps().refundOwed).toBe(false);
});
