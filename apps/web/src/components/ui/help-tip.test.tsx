// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dialog } from './dialog.js';
import { HelpTip } from './help-tip.js';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  // jsdom has no ResizeObserver; the popover measures its button and content with one.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const tip = <HelpTip label="Billing day">Members are charged on this day each month.</HelpTip>;
const button = () => screen.getByRole('button', { name: 'More about Billing day' });
const popover = () => screen.queryByRole('dialog', { name: 'Billing day' });

it('names its button after the label and keeps a 44 px target', () => {
  render(tip);
  expect(button().className).toContain('min-h-11');
  expect(button().className).toContain('min-w-11');
  expect(button()).toHaveProperty('type', 'button');
  expect(popover()).toBeNull();
});

it('opens on click and shows its text', async () => {
  const user = userEvent.setup();
  render(tip);
  await user.click(button());
  expect(popover()?.textContent).toBe('Members are charged on this day each month.');
  expect(button().getAttribute('aria-expanded')).toBe('true');
});

it.each(['{Enter}', ' '])('opens from the keyboard (%s)', async key => {
  const user = userEvent.setup();
  render(tip);
  button().focus();
  await user.keyboard(key);
  expect(popover()).not.toBeNull();
});

it('does not open on hover', async () => {
  const user = userEvent.setup();
  render(tip);
  await user.hover(button());
  expect(popover()).toBeNull();
});

it('closes on Escape with focus back on the button', async () => {
  const user = userEvent.setup();
  render(tip);
  await user.click(button());
  expect(popover()).not.toBeNull();
  await user.keyboard('{Escape}');
  expect(popover()).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(button()));
});

it('closes on a click outside with focus back on the button', async () => {
  const user = userEvent.setup();
  render(<div><p>Outside</p>{tip}</div>);
  await user.click(button());
  expect(popover()).not.toBeNull();
  await user.click(screen.getByText('Outside'));
  expect(popover()).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(button()));
});

it('leaves focus on another control a click outside moved it to', async () => {
  const user = userEvent.setup();
  render(<div><input aria-label="Name" />{tip}</div>);
  await user.click(button());
  await user.click(screen.getByRole('textbox', { name: 'Name' }));
  expect(popover()).toBeNull();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));
});

it('leaves focus off the button after a tap on another control that a browser doesn\'t focus', async () => {
  const user = userEvent.setup();
  render(<div><button type="button">Edit</button>{tip}</div>);
  await user.click(button());
  await new Promise(resolve => setTimeout(resolve, 10));
  // Safari and Firefox on macOS don't focus a button on click: the pointer events reach it, focus doesn't.
  const edit = screen.getByRole('button', { name: 'Edit' });
  fireEvent.pointerDown(edit);
  fireEvent.click(edit);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(popover()).toBeNull();
  expect(document.activeElement).not.toBe(button());
});

/**
 * jsdom has no close watcher: in a browser, an Escape keydown nobody cancelled asks an open modal dialog to close
 * (a `cancel` event). Emulate that so the test sees what a browser would do.
 */
function emulateCloseWatcher(dialog: HTMLElement) {
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
}

it('inside an open Dialog, closes without closing the dialog or leaving its focus containment', async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  render(<Dialog title="Editor" closeLabel="Close" onClose={onClose}><p>Body text</p>{tip}<input aria-label="Name" /></Dialog>);
  const dialog = screen.getByRole('dialog', { name: 'Editor' });
  emulateCloseWatcher(dialog);

  await user.click(button());
  expect(dialog.contains(popover())).toBe(true);
  expect(dialog.contains(document.activeElement)).toBe(true);
  await user.keyboard('{Escape}');
  expect(popover()).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(dialog.hasAttribute('open')).toBe(true);
  await waitFor(() => expect(document.activeElement).toBe(button()));

  await user.click(button());
  await user.click(screen.getByText('Body text'));
  expect(popover()).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(button()));

  // The dialog still closes on the next Escape, once no popover is open.
  await user.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps the surrounding row children unchanged when the popover opens', async () => {
  const user = userEvent.setup();
  render(<div data-testid="row" className="space-x-2"><span>Billing day</span>{tip}</div>);
  const row = screen.getByTestId('row');
  const before = Array.from(row.children);
  const wrapper = button().parentElement;
  expect(wrapper?.tagName).toBe('SPAN');
  expect(wrapper?.className).toContain('inline-flex');
  expect(before).toHaveLength(2);

  await user.click(button());
  expect(popover()).not.toBeNull();
  expect(Array.from(row.children)).toEqual(before);
  expect(wrapper?.contains(popover())).toBe(true);
});
