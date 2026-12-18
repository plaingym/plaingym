// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RowMenu, type RowMenuItem } from './row-menu.js';

beforeEach(() => {
  // jsdom has no ResizeObserver; the popover measures its button and content with one.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function mount(items: RowMenuItem[], disabled = false) {
  render(<div><RowMenu label="More actions for Ada" items={items} disabled={disabled} /><button type="button">Next row</button></div>);
  return screen.getByRole('button', { name: 'More actions for Ada' });
}
const menu = () => screen.queryByRole('menu', { name: 'More actions for Ada' });

it('is a 44 px menu button that opens on a tap with 44 px items', async () => {
  const archive = vi.fn(), button = mount([{ label: 'Archive', onSelect: archive }, { label: 'Delete', onSelect: vi.fn(), destructive: true }]);
  expect(button.className).toContain('min-h-11'); expect(button.className).toContain('min-w-11');
  expect(button.getAttribute('aria-haspopup')).toBe('menu');
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(menu()).toBeNull();
  await userEvent.click(button);
  const items = within(menu()!).getAllByRole('menuitem');
  expect(items.map(item => item.textContent)).toEqual(['Archive', 'Delete']);
  for (const item of items) { expect(item.className).toContain('min-h-11'); expect(item.getAttribute('tabindex')).toBe('-1'); }
  expect(items[1]!.className).toContain('text-destructive');
  await userEvent.click(items[0]!);
  expect(archive).toHaveBeenCalledOnce();
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(button);
});

it('names items for screen readers apart from their visible label', async () => {
  const button = mount([{ label: 'Archive', ariaLabel: 'Archive Ada', onSelect: vi.fn() }]);
  await userEvent.click(button);
  expect(within(menu()!).getByRole('menuitem', { name: 'Archive Ada' }).textContent).toBe('Archive');
});

it('skips disabled items with the arrows and wraps around', async () => {
  const button = mount([{ label: 'One', onSelect: vi.fn() }, { label: 'Two', onSelect: vi.fn(), disabled: true }, { label: 'Three', onSelect: vi.fn() }]);
  button.focus();
  await userEvent.keyboard('{ArrowDown}');
  const [one, , three] = within(await screen.findByRole('menu')).getAllByRole('menuitem');
  await waitFor(() => expect(document.activeElement).toBe(one));
  await userEvent.keyboard('{ArrowDown}'); expect(document.activeElement).toBe(three);
  await userEvent.keyboard('{ArrowDown}'); expect(document.activeElement).toBe(one);
  await userEvent.keyboard('{ArrowUp}'); expect(document.activeElement).toBe(three);
});

it('chooses with Space and runs the item once, after focus is back on the button', async () => {
  let focused: Element | null = null;
  const run = vi.fn(() => { focused = document.activeElement; });
  const button = mount([{ label: 'Archive', onSelect: run }]);
  button.focus();
  await userEvent.keyboard(' ');
  await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'));
  await userEvent.keyboard(' ');
  expect(run).toHaveBeenCalledOnce();
  expect(focused).toBe(button);
  expect(menu()).toBeNull();
});

it('closes when a tap lands outside it', async () => {
  const button = mount([{ label: 'Archive', onSelect: vi.fn() }]);
  await userEvent.click(button);
  expect(menu()).not.toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Next row' }));
  await waitFor(() => expect(menu()).toBeNull());
});

it.each(['the fieldset around it', 'its own prop'])('closes when %s disables its button, and stays closed once enabled again', async by => {
  const tree = (disabled: boolean) => <fieldset disabled={disabled && by !== 'its own prop'}>
    <RowMenu label="More actions for Ada" items={[{ label: 'Archive', onSelect: vi.fn() }]} disabled={disabled && by === 'its own prop'} />
  </fieldset>;
  const view = render(tree(false));
  await userEvent.click(screen.getByRole('button', { name: 'More actions for Ada' }));
  expect(menu()).not.toBeNull();
  view.rerender(tree(true));
  await waitFor(() => expect(menu()).toBeNull());
  view.rerender(tree(false));
  expect(menu()).toBeNull();
  expect(screen.getByRole('button', { name: 'More actions for Ada' }).getAttribute('aria-expanded')).toBe('false');
});

it.each(['the fieldset around it', 'its own prop'])('puts focus back on the button when %s enables it again after closing the menu', async by => {
  const tree = (disabled: boolean) => <fieldset disabled={disabled && by !== 'its own prop'}>
    <RowMenu label="More actions for Ada" items={[{ label: 'Archive', onSelect: vi.fn() }]} disabled={disabled && by === 'its own prop'} />
  </fieldset>;
  const view = render(tree(false));
  await userEvent.click(screen.getByRole('button', { name: 'More actions for Ada' }));
  view.rerender(tree(true));
  await waitFor(() => expect(menu()).toBeNull());
  view.rerender(tree(false));
  const button = screen.getByRole('button', { name: 'More actions for Ada' });
  await waitFor(() => expect(document.activeElement).toBe(button));
});

it('leaves focus alone when something else has it once the button is enabled again', async () => {
  const tree = (disabled: boolean) => <div><RowMenu label="More actions for Ada" items={[{ label: 'Archive', onSelect: vi.fn() }]} disabled={disabled} />
    <button type="button">Next row</button></div>;
  const view = render(tree(false));
  await userEvent.click(screen.getByRole('button', { name: 'More actions for Ada' }));
  view.rerender(tree(true));
  await waitFor(() => expect(menu()).toBeNull());
  screen.getByRole('button', { name: 'Next row' }).focus();
  view.rerender(tree(false));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next row' }));
});

it('cannot open while disabled, and renders nothing without items', () => {
  expect((mount([{ label: 'Archive', onSelect: vi.fn() }], true) as HTMLButtonElement).disabled).toBe(true);
  cleanup();
  render(<RowMenu label="More actions for Ada" items={[]} />);
  expect(screen.queryByRole('button')).toBeNull();
});
