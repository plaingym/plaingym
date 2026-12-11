// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Pager } from './pager.js';

afterEach(cleanup);
it.each([0, 1, 20])('hides controls for a one-page list of %s rows', total => {
  render(<Pager offset={0} total={total} onChange={vi.fn()}/>);
  expect(screen.queryByRole('button')).toBeNull();
});
it('clamps Previous and allows recovery after the total shrinks', () => {
  const change = vi.fn();
  render(<Pager offset={5} total={0} limit={20} onChange={change}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  expect(change).toHaveBeenCalledWith(0);
  expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
});
it('moves focus to the other button when paging disables the pressed one, and announces the range politely', () => {
  function Paged() {
    const [offset, setOffset] = useState(0);
    return <Pager offset={offset} total={40} limit={20} onChange={setOffset}><span>Rows {offset + 1}</span></Pager>;
  }
  render(<Paged/>);
  const next = screen.getByRole('button', { name: 'Next' });
  next.focus();
  fireEvent.click(next);
  expect((next as HTMLButtonElement).disabled).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Previous' }));
  expect(screen.getByText('Rows 21').closest('[aria-live]')!.getAttribute('aria-live')).toBe('polite');
  fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next' }));
});
it('keeps the focus move waiting while an operation blocks both buttons, then settles it', () => {
  const change = vi.fn();
  const { rerender } = render(<Pager offset={0} total={40} limit={20} onChange={change}/>);
  const next = screen.getByRole('button', { name: 'Next' });
  next.focus();
  fireEvent.click(next);
  rerender(<Pager offset={0} total={40} limit={20} onChange={change} disabled/>);
  rerender(<Pager offset={20} total={40} limit={20} onChange={change}/>);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Previous' }));
});
it('leaves focus alone when it is on another control, was never on the button, or the press moved nothing', () => {
  const change = vi.fn();
  const { rerender } = render(<><input aria-label="Search"/><Pager offset={0} total={40} limit={20} onChange={change}/></>);
  const search = screen.getByLabelText('Search');
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  search.focus();
  rerender(<><input aria-label="Search"/><Pager offset={20} total={40} limit={20} onChange={change}/></>);
  expect(document.activeElement).toBe(search);
  rerender(<><input aria-label="Search"/><Pager offset={0} total={40} limit={20} onChange={change}/></>);
  const next = screen.getByRole('button', { name: 'Next' });
  next.focus();
  fireEvent.click(next);
  rerender(<><input aria-label="Search"/><Pager offset={0} total={20} limit={20} onChange={change}/></>);
  rerender(<><input aria-label="Search"/><Pager offset={20} total={40} limit={20} onChange={change}/></>);
  expect(document.activeElement).toBe(document.body);
});
it('uses the supplied page size and blocks both controls during an operation', () => {
  const change = vi.fn();
  const { rerender } = render(<Pager offset={0} total={51} limit={50} onChange={change}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(change).toHaveBeenCalledWith(50);
  rerender(<Pager offset={50} total={51} limit={50} onChange={change} disabled/>);
  for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(true);
});
